import type { CardData, CardMeta } from "../api/cards.ts";
import type { ygopro } from "../api/ocgcore/protocol.ts";
import i18next from "../infra/i18n.ts";
import type { CardType } from "./cardStore.ts";
import type { History } from "./historyStore.ts";
import type {
  HandResult,
  HintState,
  InitInfo,
  MatState,
} from "./matStore/types.ts";
import type { SparsePlaceSlot } from "./placeStore.ts";

// 与 protocol.ts 对齐的只读数值常量，避免在 Node strip-only 模式下值导入 TS namespace/enum。
const ZONE_DECK = 0;
const ZONE_HAND = 1;
const ZONE_MZONE = 2;
const ZONE_EXTRA = 6;
const HINT_ZONE = 11;
// 与决斗盘的区域高亮时长一致；到期后界面停止绘制，但区域列表可能仍保留。
const ZONE_HINT_DURATION_MS = 1600;
const PLAYER_FIRST = 1;
const PLAYER_SECOND = 2;
const PLAYER_OBSERVER = 3;

/** 默认每 64 帧录制一份纯数据快照（同时在 start / new_turn 处录制） */
export const CHECKPOINT_STRIDE = 64;

/** 单个录像会话 Checkpoint 缓存硬性内存预算（600 KiB） */
export const MAX_CHECKPOINT_CACHE_BYTES = 600 * 1024;

export interface PlainCardLocation {
  controller: number;
  zone: ygopro.CardZone;
  sequence: number;
  position: ygopro.CardPosition;
  is_overlay: boolean;
  overlay_sequence: number;
  revealed?: boolean;
}

export interface PlainCardSnapshot {
  uuid: string;
  code: number;
  metaId: number;
  /** 仅在非空时保存实时属性数据；未知卡或空对象时省略以压缩内存。 */
  metaData?: CardData;
  /** 与 metaData 完全一致时标记为 true，免去重复存储。 */
  originalSameAsMeta?: boolean;
  originalData?: CardData;
  location: PlainCardLocation;
  counters?: Record<number, number>;
  isToken: boolean;
  targeted: boolean;
  status: number;
  equipTarget?: string;
  effectTargets?: string[];
  hint?: { type: number; value: number };
  descriptionHints?: Record<number, number>;
  handCode?: number;
  shuffleGeneration?: number;
  sleeveOwner?: number;
  sleeveType?: "main" | "extra";
}

export interface PlainChainCardSnapshot {
  code: number;
  controller: number;
  solved: boolean;
  building?: boolean;
  resolving?: boolean;
  cardUuid?: string;
  targets?: string[];
  targetLocations?: PlainCardLocation[];
  negated?: "activation" | "effect";
}

export interface PlainPlayerSnapshot {
  name: string;
  isMe?: boolean;
  state: ygopro.StocHsPlayerChange.State;
}

export interface RawHint {
  rawHintType: number;
  rawHintData: number;
  rawHintPlayer: number;
}

export interface DuelHint extends HintState {
  rawHint?: RawHint;
  /** 未加我方或对方前缀的原文，供判断提示是否已被其他消息覆盖。 */
  rawHintText?: string;
  /** 区域高亮可与后来的文字提示同时存在。 */
  zoneHint?: RawHint;
  detailCardCode?: number;
}

export interface HintHistory extends History {
  rawHint?: RawHint;
}

const playerSide = (mine: boolean) =>
  i18next.t(mine ? "Menu:HistoryOwn" : "Menu:HistoryOther");

export function formatPlayerHint(mine: boolean, text: string) {
  return i18next.t("Hint:ByPlayer", { side: playerSide(mine), text });
}

/** 额外怪兽区的两个协议位置对应同一格，优先显示当前视角一侧的编号。 */
export function formatZoneHint(
  locations: NonNullable<HintState["zones"]>,
  isMe: MatState["isMe"],
) {
  const zones = locations.filter(
    (location) =>
      location.zone !== ZONE_MZONE ||
      location.sequence < 5 ||
      isMe(location.controller) ||
      !locations.some(
        (other) =>
          other.zone === location.zone &&
          other.controller !== location.controller &&
          other.sequence === 11 - location.sequence,
      ),
  );
  const names = zones.map(({ controller, zone, sequence }) => {
    const side = playerSide(isMe(controller));
    const name =
      zone === ZONE_MZONE
        ? sequence < 5
          ? i18next.t("Hint:Monster") + " " + (sequence + 1)
          : i18next.t("Menu:HistoryExtraZone") + " " + (sequence - 4)
        : sequence < 5
        ? i18next.t("Hint:Spell") + " " + (sequence + 1)
        : sequence === 5
        ? i18next.t("Menu:HistoryFieldZone")
        : i18next.t("Menu:HistoryPendulumZone") + " " + (sequence - 5);
    return i18next.t("Menu:HistoryZone", { side, zone: name });
  });
  return { zones, text: i18next.t("Hint:Zone") + names.join("、") };
}

export interface PlainMatSnapshot {
  game: number;
  swapped: boolean;
  selfType: number;
  observerSide: number;
  currentPlayer: number;
  turnCount: number;
  deckReserved: boolean;
  chainSetting?: MatState["chainSetting"];
  duelEnd: boolean;
  unimplemented: number;
  tossResult?: string;
  initInfo: {
    me: InitInfo;
    op: InitInfo;
  };
  handResults: {
    me: HandResult;
    op: HandResult;
  };
  phase: {
    currentPhase: ygopro.StocGameMessage.MsgNewPhase.PhaseType;
    enableBp: boolean;
    enableM2: boolean;
    enableEp: boolean;
  };
  chains: PlainCardLocation[];
  chainCards: PlainChainCardSnapshot[];
  attackMessage: ygopro.StocGameMessage.MsgAttack | null;
  attackDeclaration: {
    attackerUuid: string;
    targetUuid?: string;
    directAttack: boolean;
  } | null;
  playerHints: Record<number, Record<number, number>>;
  hint: DuelHint;
  zoneHintActive: boolean;
  matchKill?: number;
  players: (PlainPlayerSnapshot | undefined)[];
}

export interface PlainHistoryEntry {
  card: number;
  rawHint?: RawHint;
  /** 以 swapped === false 为统一基准记录的是否属于对手，切换视角时直接取反。 */
  baseOpponent: boolean;
  currentLocation?: PlainCardLocation;
  operation: History["operation"];
  target?: PlainCardLocation;
  text?: string;
  player?: number;
  chainIndex?: number;
}

export interface DuelCheckpoint {
  index: number;
  gameMsg?: string;
  pinned: boolean;
  estimatedBytes: number;
  cards: PlainCardSnapshot[];
  mat: PlainMatSnapshot;
  placeSlots: SparsePlaceSlot[];
  historyLength: number;
}

export interface ReconcileResult {
  reusedUuids: number;
  remappedUuids: number;
  createdCards: number;
  removedCards: number;
}

export interface DuelStoreAdapter {
  cardStore: {
    inner: CardType[];
    invalidateIndex?: () => void;
  };
  matStore: Pick<
    MatState,
    | "selfType"
    | "initInfo"
    | "chains"
    | "attackMessage"
    | "attackDeclaration"
    | "chainCards"
    | "playerHints"
    | "deckReserved"
    | "waitingForPlayer"
    | "currentPlayer"
    | "phase"
    | "unimplemented"
    | "tossResult"
    | "handResults"
    | "duelEnd"
    | "turnCount"
    | "isMe"
  > & {
    chainSetting?: MatState["chainSetting"];
    hint: DuelHint;
    matchKill?: number;
    observerSide: number;
    clearAttackPresentation?: () => void;
    clearPhaseCommands?: () => void;
  };
  placeStore: {
    inner: {
      [zone: number]: {
        me: {
          disabled: boolean;
          chainIndex: number[];
          interactivity?: unknown;
        }[];
        op: {
          disabled: boolean;
          chainIndex: number[];
          interactivity?: unknown;
        }[];
      };
    };
    reset: () => void;
    snapshotNonDefaultSlots: () => SparsePlaceSlot[];
  };
  historyStore: {
    historys: HintHistory[];
  };
  roomStore: {
    players: (PlainPlayerSnapshot | undefined)[];
  };
  getGame: () => number;
  setGame: (game: number) => void;
  getSwapped: () => boolean;
  hintZones: typeof import("../api/duelHints.ts").hintZones;
  fetchCard: (code: number) => CardMeta;
  wrapMeta: (meta: CardMeta) => CardMeta;
  createCard: (card: CardType) => CardType;
  createLocation?: (loc: PlainCardLocation) => ygopro.CardLocation;
}

function makeLocation(
  loc: PlainCardLocation,
  factory?: (loc: PlainCardLocation) => ygopro.CardLocation,
): ygopro.CardLocation {
  if (factory) return factory(loc);
  return {
    controller: loc.controller,
    zone: loc.zone,
    sequence: loc.sequence,
    position: loc.position,
    is_overlay: loc.is_overlay,
    overlay_sequence: loc.overlay_sequence,
    ...(loc.revealed && { revealed: true }),
  };
}

export function mirrorReplayHistoryItem(
  item: HintHistory,
  hintZones: DuelStoreAdapter["hintZones"],
  isMe: MatState["isMe"],
): HintHistory {
  const raw = item.rawHint;
  return {
    card: item.card,
    rawHint: raw,
    opponent: !item.opponent,
    currentLocation: item.currentLocation,
    operation: item.operation,
    target: item.target,
    text:
      raw?.rawHintType === HINT_ZONE
        ? formatZoneHint(hintZones(raw.rawHintData, raw.rawHintPlayer), isMe)
            .text
        : item.text,
    player: item.player,
    chainIndex: item.chainIndex,
  };
}

/** Only viewpoint-dependent fields move. Controllers, cards and relation IDs stay in wire order. */
export function flipReplayViewInPlace(
  adapter: DuelStoreAdapter,
  history: HintHistory[],
): boolean {
  const { matStore: mat, placeStore, historyStore, roomStore } = adapter;
  const previousHint = mat.hint;
  const hintedAt = previousHint.zoneHintAt;
  const expiredHint =
    hintedAt !== undefined && Date.now() - hintedAt >= ZONE_HINT_DURATION_MS;
  if (
    (mat.selfType !== PLAYER_FIRST &&
      mat.selfType !== PLAYER_SECOND &&
      mat.selfType !== PLAYER_OBSERVER) ||
    mat.duelEnd ||
    mat.waitingForPlayer ||
    mat.phase.command ||
    mat.tossResult ||
    (expiredHint && previousHint.zones?.length) ||
    history.length !== historyStore.historys.length
  )
    return false;

  mat.observerSide ^= 1;
  if (mat.selfType !== PLAYER_OBSERVER) {
    mat.selfType = mat.selfType === PLAYER_FIRST ? PLAYER_SECOND : PLAYER_FIRST;
  }
  const ownLife = mat.initInfo.me;
  mat.initInfo.me = mat.initInfo.op;
  mat.initInfo.op = ownLife;
  const ownHandResult = mat.handResults.me;
  mat.handResults.me = mat.handResults.op;
  mat.handResults.op = ownHandResult;

  const activeZone = hintedAt !== undefined && !expiredHint;
  if (
    previousHint.rawHint ||
    previousHint.zoneHint ||
    previousHint.zoneHintAt !== undefined
  ) {
    mat.hint = hintForReplayView(adapter, previousHint, true, activeZone);
  }
  for (const key of Object.keys(placeStore.inner)) {
    const sides = placeStore.inner[Number(key)];
    const me = sides.me;
    sides.me = sides.op;
    sides.op = me;
  }
  if (history !== historyStore.historys) historyStore.historys = history;
  for (let index = 0; index < roomStore.players.length; index++) {
    const player = roomStore.players[index];
    if (player) {
      const own = mat.isMe(index);
      if (player.isMe !== own) player.isMe = own;
    }
  }
  return true;
}

function hintForReplayView(
  adapter: DuelStoreAdapter,
  previous: DuelHint,
  flipView: boolean,
  activeZone: boolean,
) {
  const mine = adapter.matStore.isMe;
  const zoneHint = ({ rawHintData, rawHintPlayer }: RawHint) =>
    formatZoneHint(adapter.hintZones(rawHintData, rawHintPlayer), mine);
  const hint = cloneDuelHint(previous);
  const raw = hint.rawHint;
  if (flipView && raw && hint.rawHintText !== undefined) {
    const own = mine(raw.rawHintPlayer);
    if (hint.esHint === formatPlayerHint(!own, hint.rawHintText)) {
      if (raw.rawHintType === HINT_ZONE) hint.rawHintText = zoneHint(raw).text;
      hint.esHint = formatPlayerHint(own, hint.rawHintText);
    }
  }
  if (flipView && hint.zones?.length && hint.zoneHint)
    hint.zones = zoneHint(hint.zoneHint).zones;
  hint.zoneHintAt = activeZone && hint.zones?.length ? Date.now() : undefined;
  return hint;
}

/** 共享的纯数据历史池（按 game 隔离），各 Checkpoint 仅存储整数游标 historyLength。 */
export class ReplayHistoryLog {
  private readonly games = new Map<number, PlainHistoryEntry[]>();

  sync(
    game: number,
    historys: readonly HintHistory[],
    swapped: boolean,
  ): number {
    let entries = this.games.get(game);
    if (!entries) {
      entries = [];
      this.games.set(game, entries);
    }
    for (let i = entries.length; i < historys.length; i++) {
      const item = historys[i];
      entries.push({
        card: item.card,
        rawHint: item.rawHint && { ...item.rawHint },
        baseOpponent: swapped ? !item.opponent : item.opponent,
        currentLocation: item.currentLocation
          ? clonePlainLocation(item.currentLocation)
          : undefined,
        operation: item.operation,
        target: item.target ? clonePlainLocation(item.target) : undefined,
        text: item.text,
        player: item.player,
        chainIndex: item.chainIndex,
      });
    }
    return historys.length;
  }

  restore(
    game: number,
    length: number,
    targetSwapped: boolean,
    zoneHint: (hint: RawHint) => ReturnType<typeof formatZoneHint>,
    createLocation?: (loc: PlainCardLocation) => ygopro.CardLocation,
  ): HintHistory[] {
    const entries = this.games.get(game);
    if (!entries || length <= 0) return [];
    const count = Math.min(length, entries.length);
    const restored: HintHistory[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const item = entries[i];
      restored[i] = {
        card: item.card,
        rawHint: item.rawHint && { ...item.rawHint },
        opponent: targetSwapped ? !item.baseOpponent : item.baseOpponent,
        currentLocation: item.currentLocation
          ? makeLocation(item.currentLocation, createLocation)
          : undefined,
        operation: item.operation,
        target: item.target
          ? makeLocation(item.target, createLocation)
          : undefined,
        text:
          item.rawHint?.rawHintType === HINT_ZONE
            ? zoneHint(item.rawHint).text
            : item.text,
        player: item.player,
        chainIndex: item.chainIndex,
      };
    }
    return restored;
  }

  clear(): void {
    this.games.clear();
  }
}

export function shouldCaptureCheckpoint(
  index: number,
  gameMsg: string | undefined,
): boolean {
  return (
    index === 0 ||
    index % CHECKPOINT_STRIDE === 0 ||
    gameMsg === "start" ||
    gameMsg === "new_turn"
  );
}

function clonePlainLocation(
  location: Pick<
    ygopro.CardLocation,
    | "controller"
    | "zone"
    | "sequence"
    | "position"
    | "is_overlay"
    | "overlay_sequence"
    | "revealed"
  >,
): PlainCardLocation {
  const plain: PlainCardLocation = {
    controller: location.controller,
    zone: location.zone,
    sequence: location.sequence,
    position: location.position,
    is_overlay: location.is_overlay,
    overlay_sequence: location.overlay_sequence,
  };
  if (location.revealed) plain.revealed = true;
  return plain;
}

function clonePlainCardData(data: CardData | undefined): CardData | undefined {
  if (!data) return undefined;
  const keys = Object.keys(data);
  if (keys.length === 0) return undefined;
  return { ...data };
}

function shallowEqualRecord(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i];
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function cloneNumericRecord(
  record: Record<number, number> | undefined,
): Record<number, number> | undefined {
  if (!record) return undefined;
  const keys = Object.keys(record);
  if (keys.length === 0) return undefined;
  const copy: Record<number, number> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = Number(keys[i]);
    copy[key] = record[key];
  }
  return copy;
}

function clonePlayerHints(
  hints: Record<number, Record<number, number>>,
): Record<number, Record<number, number>> {
  const copy: Record<number, Record<number, number>> = {};
  for (const [playerKey, map] of Object.entries(hints)) {
    const cloned = cloneNumericRecord(map);
    if (cloned) copy[Number(playerKey)] = cloned;
  }
  return copy;
}

/** 估算单份 Checkpoint 的常驻内存字节数，用于 600 KiB 硬性预算控制。 */
export function estimateCheckpointBytes(checkpoint: {
  cards: readonly PlainCardSnapshot[];
  mat: PlainMatSnapshot;
  placeSlots: readonly SparsePlaceSlot[];
}): number {
  let bytes = 512; // mat 基础字段与数组壳
  for (let i = 0; i < checkpoint.cards.length; i++) {
    const card = checkpoint.cards[i];
    // 基础卡片对象 + uuid 字符串 + PlainCardLocation
    bytes += 112;
    if (card.metaData) bytes += 96;
    if (card.originalData) bytes += 96;
    if (card.counters) bytes += 48;
    if (card.effectTargets?.length) bytes += card.effectTargets.length * 40;
    if (card.descriptionHints) bytes += 48;
    if (card.hint) bytes += 32;
  }
  bytes += checkpoint.mat.chains.length * 48;
  bytes += checkpoint.mat.chainCards.length * 144;
  bytes += checkpoint.placeSlots.length * 64;
  return bytes;
}

function cloneDuelHint(hint: DuelHint): DuelHint {
  return {
    ...hint,
    rawHint: hint.rawHint && { ...hint.rawHint },
    zoneHint: hint.zoneHint && { ...hint.zoneHint },
    zones: hint.zones?.map((zone) => ({ ...zone })),
  };
}

/** 从当前对局 Store 采集一份无 Proxy 紧凑纯数据 Checkpoint。 */
export function captureDuelCheckpoint(
  adapter: DuelStoreAdapter,
  index: number,
  gameMsg: string | undefined,
  historyLog: ReplayHistoryLog,
): DuelCheckpoint {
  const { cardStore, matStore, placeStore, historyStore, roomStore } = adapter;
  const game = adapter.getGame();
  const swapped = adapter.getSwapped();

  const cards: PlainCardSnapshot[] = new Array(cardStore.inner.length);
  for (let i = 0; i < cardStore.inner.length; i++) {
    const card = cardStore.inner[i];
    const metaData = clonePlainCardData(card.meta.data);
    const originalData = clonePlainCardData(card.originalData);
    const sameOriginal =
      originalData !== undefined &&
      metaData !== undefined &&
      shallowEqualRecord(
        metaData as Record<string, unknown>,
        originalData as Record<string, unknown>,
      );

    const snapshot: PlainCardSnapshot = {
      uuid: card.uuid,
      code: card.code,
      metaId: card.meta.id,
      location: clonePlainLocation(card.location),
      isToken: card.isToken,
      targeted: card.targeted,
      status: card.status,
    };
    if (metaData) snapshot.metaData = metaData;
    if (sameOriginal) {
      snapshot.originalSameAsMeta = true;
    } else if (originalData) {
      snapshot.originalData = originalData;
    }
    const counters = cloneNumericRecord(card.counters);
    if (counters) snapshot.counters = counters;
    if (card.equipTarget) snapshot.equipTarget = card.equipTarget;
    if (card.effectTargets?.length) {
      snapshot.effectTargets = [...card.effectTargets];
    }
    if (card.hint) snapshot.hint = { ...card.hint };
    const descriptionHints = cloneNumericRecord(card.descriptionHints);
    if (descriptionHints) snapshot.descriptionHints = descriptionHints;
    if (card.handCode !== undefined) snapshot.handCode = card.handCode;
    if (card.shuffleGeneration !== undefined) {
      snapshot.shuffleGeneration = card.shuffleGeneration;
    }
    if (card.sleeveOwner !== undefined) snapshot.sleeveOwner = card.sleeveOwner;
    if (card.sleeveType !== undefined) snapshot.sleeveType = card.sleeveType;
    cards[i] = snapshot;
  }

  const mat: PlainMatSnapshot = {
    game,
    swapped,
    selfType: matStore.selfType,
    observerSide: matStore.observerSide,
    currentPlayer: matStore.currentPlayer,
    turnCount: matStore.turnCount,
    deckReserved: matStore.deckReserved,
    chainSetting: matStore.chainSetting,
    duelEnd: matStore.duelEnd,
    unimplemented: matStore.unimplemented,
    tossResult: matStore.tossResult,
    initInfo: {
      me: { ...matStore.initInfo.me },
      op: { ...matStore.initInfo.op },
    },
    handResults: {
      me: matStore.handResults.me,
      op: matStore.handResults.op,
    },
    phase: {
      currentPhase: matStore.phase.currentPhase,
      enableBp: matStore.phase.enableBp,
      enableM2: matStore.phase.enableM2,
      enableEp: matStore.phase.enableEp,
    },
    chains: matStore.chains.map(clonePlainLocation),
    chainCards: matStore.chainCards.map((entry) => ({
      code: entry.code,
      controller: entry.controller,
      solved: entry.solved,
      building: entry.building,
      resolving: entry.resolving,
      cardUuid: entry.cardUuid,
      targets: entry.targets ? [...entry.targets] : undefined,
      targetLocations: entry.targetLocations?.map(clonePlainLocation),
      negated: entry.negated,
    })),
    attackMessage: matStore.attackMessage
      ? {
          attacker_location: makeLocation(
            clonePlainLocation(matStore.attackMessage.attacker_location),
            adapter.createLocation,
          ),
          target_location: matStore.attackMessage.target_location
            ? makeLocation(
                clonePlainLocation(matStore.attackMessage.target_location),
                adapter.createLocation,
              )
            : undefined,
          direct_attack: matStore.attackMessage.direct_attack,
        }
      : null,
    attackDeclaration: matStore.attackDeclaration
      ? { ...matStore.attackDeclaration }
      : null,
    playerHints: clonePlayerHints(matStore.playerHints),
    hint: cloneDuelHint(matStore.hint),
    zoneHintActive: Boolean(
      matStore.hint.zones?.length &&
        matStore.hint.zoneHintAt &&
        Date.now() < matStore.hint.zoneHintAt + ZONE_HINT_DURATION_MS,
    ),
    matchKill: matStore.matchKill,
    players: roomStore.players.map((player) =>
      player ? { ...player } : undefined,
    ),
  };

  const placeSlots = placeStore.snapshotNonDefaultSlots();
  const historyLength = historyLog.sync(game, historyStore.historys, swapped);
  const estimatedBytes = estimateCheckpointBytes({ cards, mat, placeSlots });

  return {
    index,
    gameMsg,
    pinned: index === 0 || gameMsg === "start",
    estimatedBytes,
    cards,
    mat,
    placeSlots,
    historyLength,
  };
}

/** 带有 < 600 KiB 内存硬预算与二分查找的录像 Checkpoint 缓存。 */
export class DuelCheckpointCache {
  private readonly maxBytes: number;
  private entries: DuelCheckpoint[] = [];
  private totalBytes = 0;

  constructor(maxBytes = MAX_CHECKPOINT_CACHE_BYTES) {
    this.maxBytes = maxBytes;
  }

  get size(): number {
    return this.entries.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  indices(): number[] {
    return this.entries.map((entry) => entry.index);
  }

  get(index: number): DuelCheckpoint | undefined {
    const pos = this.lowerBound(index);
    const entry = this.entries[pos];
    return entry && entry.index === index ? entry : undefined;
  }

  /** 二分查找不超过 targetIndex 的最近一份 Checkpoint。 */
  findNearest(targetIndex: number): DuelCheckpoint | undefined {
    if (this.entries.length === 0) return undefined;
    let lo = 0;
    let hi = this.entries.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entries[mid].index <= targetIndex) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found >= 0 ? this.entries[found] : undefined;
  }

  set(checkpoint: DuelCheckpoint): void {
    const pos = this.lowerBound(checkpoint.index);
    const existing = this.entries[pos];
    if (existing && existing.index === checkpoint.index) {
      this.totalBytes -= existing.estimatedBytes;
      this.entries[pos] = checkpoint;
      this.totalBytes += checkpoint.estimatedBytes;
    } else {
      this.entries.splice(pos, 0, checkpoint);
      this.totalBytes += checkpoint.estimatedBytes;
    }
    this.evictIfNeeded(checkpoint.index);
  }

  clear(): void {
    this.entries = [];
    this.totalBytes = 0;
  }

  private lowerBound(index: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.entries[mid].index < index) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** 超出内存预算时，优先淘汰相邻间隔最密集的非 pinned 帧，保留均匀覆盖度。 */
  private evictIfNeeded(protectedIndex: number): void {
    while (this.totalBytes > this.maxBytes && this.entries.length > 1) {
      let victim = -1;
      let bestScore = Infinity;
      for (let i = 0; i < this.entries.length; i++) {
        const entry = this.entries[i];
        if (entry.pinned || entry.index === protectedIndex) continue;
        const leftGap =
          i > 0 ? entry.index - this.entries[i - 1].index : Infinity;
        const rightGap =
          i + 1 < this.entries.length
            ? this.entries[i + 1].index - entry.index
            : Infinity;
        // 合并后区间越小，说明周围快照越密集，越优先淘汰。
        const score = Math.min(leftGap, rightGap);
        if (score < bestScore) {
          bestScore = score;
          victim = i;
        }
      }
      if (victim === -1) {
        // 兜底：若全部被标记 pinned，淘汰最早的非最新项避免突破内存硬顶。
        victim = this.entries[0].index === protectedIndex ? 1 : 0;
      }
      const [removed] = this.entries.splice(victim, 1);
      this.totalBytes -= removed.estimatedBytes;
    }
  }
}

function slotIdentityKey(loc: PlainCardLocation): string {
  return `${loc.controller}:${loc.zone}:${loc.sequence}:${
    loc.is_overlay ? 1 : 0
  }:${loc.overlay_sequence}`;
}

function applyLocationInPlace(
  card: CardType,
  next: PlainCardLocation,
  createLocation?: (loc: PlainCardLocation) => ygopro.CardLocation,
): void {
  const cur = card.location;
  if (
    cur.controller === next.controller &&
    cur.zone === next.zone &&
    cur.sequence === next.sequence &&
    cur.position === next.position &&
    cur.is_overlay === next.is_overlay &&
    cur.overlay_sequence === next.overlay_sequence &&
    Boolean(cur.revealed) === Boolean(next.revealed)
  ) {
    return;
  }
  card.location = makeLocation(next, createLocation);
}

function applyCardSnapshotInPlace(
  adapter: DuelStoreAdapter,
  card: CardType,
  snap: PlainCardSnapshot,
): void {
  // 关键顺序：先同步 code（可能触发 subscribeKey 同步重建 meta），再按需校准 meta.id 并覆写实时属性。
  if (card.code !== snap.code) {
    card.code = snap.code;
  }
  if (card.meta.id !== snap.metaId) {
    card.meta =
      snap.metaId > 0
        ? adapter.wrapMeta(adapter.fetchCard(snap.metaId))
        : adapter.wrapMeta({ id: 0, data: {}, text: {} });
  }

  const nextMetaData: CardData = snap.metaData ? { ...snap.metaData } : {};
  if (
    !shallowEqualRecord(
      card.meta.data as Record<string, unknown>,
      nextMetaData as Record<string, unknown>,
    )
  ) {
    card.meta.data = nextMetaData;
  }

  const nextOriginalData: CardData | undefined = snap.originalSameAsMeta
    ? { ...nextMetaData }
    : snap.originalData
    ? { ...snap.originalData }
    : undefined;
  if (
    !shallowEqualRecord(
      card.originalData as Record<string, unknown> | undefined,
      nextOriginalData as Record<string, unknown> | undefined,
    )
  ) {
    card.originalData = nextOriginalData;
  }

  applyLocationInPlace(card, snap.location, adapter.createLocation);

  const nextCounters = snap.counters ? { ...snap.counters } : {};
  if (
    !shallowEqualRecord(
      card.counters as Record<string, unknown>,
      nextCounters as Record<string, unknown>,
    )
  ) {
    card.counters = nextCounters;
  }

  if (card.isToken !== snap.isToken) card.isToken = snap.isToken;
  if (card.targeted !== snap.targeted) card.targeted = snap.targeted;
  if (card.status !== snap.status) card.status = snap.status;
  if (card.handCode !== snap.handCode) card.handCode = snap.handCode;
  if (card.shuffleGeneration !== snap.shuffleGeneration) {
    card.shuffleGeneration = snap.shuffleGeneration;
  }
  if (card.sleeveOwner !== snap.sleeveOwner) {
    card.sleeveOwner = snap.sleeveOwner;
  }
  if (card.sleeveType !== snap.sleeveType) card.sleeveType = snap.sleeveType;
  if (card.equipTarget !== snap.equipTarget) {
    card.equipTarget = snap.equipTarget;
  }

  const nextTargets = snap.effectTargets ? [...snap.effectTargets] : undefined;
  const curTargets = card.effectTargets;
  const targetsEqual =
    (!curTargets?.length && !nextTargets?.length) ||
    (curTargets?.length === nextTargets?.length &&
      curTargets!.every((value, idx) => value === nextTargets![idx]));
  if (!targetsEqual) {
    card.effectTargets = nextTargets;
  }

  const curHint = card.hint;
  const nextHint = snap.hint;
  if (curHint?.type !== nextHint?.type || curHint?.value !== nextHint?.value) {
    card.hint = nextHint ? { ...nextHint } : undefined;
  }

  const nextDescHints = snap.descriptionHints
    ? { ...snap.descriptionHints }
    : undefined;
  if (
    !shallowEqualRecord(
      card.descriptionHints as Record<string, unknown> | undefined,
      nextDescHints as Record<string, unknown> | undefined,
    )
  ) {
    card.descriptionHints = nextDescHints;
  }

  if (card.idleInteractivities.length > 0) {
    card.idleInteractivities = [];
  }
  if (
    card.selectInfo.selectable ||
    card.selectInfo.selected ||
    card.selectInfo.response !== undefined
  ) {
    card.selectInfo = { selectable: false, selected: false };
  }
}

/**
 * 原地 UUID 稳定复用 Diff 调和：
 * 将 cardStore / matStore / placeStore / historyStore / roomStore 精准还原到指定 Checkpoint，
 * 优先保持已挂载卡片的 UUID 不变以实现零卸载、零白屏，并支持跨视角 swapView 镜像还原。
 */
export function reconcileDuelCheckpoint(
  adapter: DuelStoreAdapter,
  checkpoint: DuelCheckpoint,
  targetSwapped: boolean,
  historyLog: ReplayHistoryLog,
): ReconcileResult {
  const { cardStore, matStore, placeStore, historyStore, roomStore } = adapter;
  const { mat } = checkpoint;
  const flipView = mat.swapped !== targetSwapped;

  // 1. 先恢复 matStore 基础视角、局次、血量与场域状态
  adapter.setGame(mat.game);
  matStore.clearAttackPresentation?.();
  matStore.clearPhaseCommands?.();

  if (!flipView) {
    matStore.selfType = mat.selfType;
    matStore.observerSide = mat.observerSide;
  } else if (mat.selfType === PLAYER_OBSERVER) {
    matStore.selfType = PLAYER_OBSERVER;
    matStore.observerSide = mat.observerSide ^ 1;
  } else {
    matStore.selfType =
      mat.selfType === PLAYER_FIRST ? PLAYER_SECOND : PLAYER_FIRST;
    matStore.observerSide = mat.observerSide ^ 1;
  }

  matStore.initInfo.me = { ...(flipView ? mat.initInfo.op : mat.initInfo.me) };
  matStore.initInfo.op = { ...(flipView ? mat.initInfo.me : mat.initInfo.op) };
  matStore.handResults.me = flipView ? mat.handResults.op : mat.handResults.me;
  matStore.handResults.op = flipView ? mat.handResults.me : mat.handResults.op;
  matStore.currentPlayer = mat.currentPlayer;
  matStore.turnCount = mat.turnCount;
  matStore.deckReserved = mat.deckReserved;
  if (mat.chainSetting !== undefined) {
    matStore.chainSetting = mat.chainSetting;
  }
  matStore.duelEnd = mat.duelEnd;
  matStore.unimplemented = mat.unimplemented;
  matStore.tossResult = mat.tossResult;
  matStore.waitingForPlayer = false;
  matStore.phase.currentPhase = mat.phase.currentPhase;
  matStore.phase.command = null;
  matStore.phase.enableBp = mat.phase.enableBp;
  matStore.phase.enableM2 = mat.phase.enableM2;
  matStore.phase.enableEp = mat.phase.enableEp;
  matStore.chains = mat.chains.map((loc) =>
    makeLocation(loc, adapter.createLocation),
  );
  matStore.attackMessage = mat.attackMessage
    ? {
        attacker_location: makeLocation(
          clonePlainLocation(mat.attackMessage.attacker_location),
          adapter.createLocation,
        ),
        target_location: mat.attackMessage.target_location
          ? makeLocation(
              clonePlainLocation(mat.attackMessage.target_location),
              adapter.createLocation,
            )
          : undefined,
        direct_attack: mat.attackMessage.direct_attack,
      }
    : null;
  matStore.playerHints = clonePlayerHints(mat.playerHints);
  matStore.matchKill = mat.matchKill;
  const zoneHint = ({ rawHintData, rawHintPlayer }: RawHint) =>
    formatZoneHint(
      adapter.hintZones(rawHintData, rawHintPlayer),
      matStore.isMe,
    );
  matStore.hint = hintForReplayView(
    adapter,
    mat.hint,
    flipView,
    mat.zoneHintActive,
  );

  // 2. 原地 UUID 稳定复用调和 cardStore.inner
  const existing = cardStore.inner;
  const existingByUuid = new Map<string, CardType>();
  for (let i = 0; i < existing.length; i++) {
    existingByUuid.set(existing[i].uuid, existing[i]);
  }

  const matchedCards: (CardType | undefined)[] = new Array(
    checkpoint.cards.length,
  );
  const usedExisting = new Set<CardType>();
  const uuidRemap = new Map<string, string>();
  let reusedUuids = 0;
  let remappedUuids = 0;
  let createdCards = 0;

  // 第一轮：按原 UUID 精确复用（同局跳帧通常 100% 命中！）
  for (let i = 0; i < checkpoint.cards.length; i++) {
    const snap = checkpoint.cards[i];
    const found = existingByUuid.get(snap.uuid);
    if (found) {
      matchedCards[i] = found;
      usedExisting.add(found);
      reusedUuids++;
    }
  }

  // 收集剩余未复用的现有卡片，按槽位建立快速复用池
  const freeBySlot = new Map<string, CardType[]>();
  const freePool: CardType[] = [];
  for (let i = 0; i < existing.length; i++) {
    const card = existing[i];
    if (usedExisting.has(card)) continue;
    freePool.push(card);
    const key = slotIdentityKey(card.location);
    let bucket = freeBySlot.get(key);
    if (!bucket) {
      bucket = [];
      freeBySlot.set(key, bucket);
    }
    bucket.push(card);
  }

  // 第二轮：为未精确匹配 UUID 的卡片优先按同槽位或空闲现有节点复用，避免 React 卸载重建
  let freeCursor = 0;
  for (let i = 0; i < checkpoint.cards.length; i++) {
    if (matchedCards[i]) continue;
    const snap = checkpoint.cards[i];
    const slotKey = slotIdentityKey(snap.location);
    const slotBucket = freeBySlot.get(slotKey);
    let reused: CardType | undefined;
    while (slotBucket && slotBucket.length > 0) {
      const candidate = slotBucket.pop()!;
      if (!usedExisting.has(candidate)) {
        reused = candidate;
        break;
      }
    }
    while (!reused && freeCursor < freePool.length) {
      const candidate = freePool[freeCursor++];
      if (!usedExisting.has(candidate)) {
        reused = candidate;
      }
    }
    if (reused) {
      matchedCards[i] = reused;
      usedExisting.add(reused);
      if (reused.uuid !== snap.uuid) {
        uuidRemap.set(snap.uuid, reused.uuid);
        remappedUuids++;
      } else {
        reusedUuids++;
      }
    } else {
      const baseMeta =
        snap.metaId > 0
          ? adapter.fetchCard(snap.metaId)
          : { id: 0, data: {}, text: {} };
      const created = adapter.createCard({
        uuid: snap.uuid,
        code: snap.code,
        meta: {
          id: baseMeta.id,
          data: snap.metaData ? { ...snap.metaData } : { ...baseMeta.data },
          text: baseMeta.text,
        },
        originalData: snap.originalSameAsMeta
          ? snap.metaData
            ? { ...snap.metaData }
            : {}
          : snap.originalData
          ? { ...snap.originalData }
          : undefined,
        location: makeLocation(snap.location, adapter.createLocation),
        counters: snap.counters ? { ...snap.counters } : {},
        idleInteractivities: [],
        isToken: snap.isToken,
        targeted: snap.targeted,
        selectInfo: { selectable: false, selected: false },
        status: snap.status,
        equipTarget: snap.equipTarget,
        effectTargets: snap.effectTargets ? [...snap.effectTargets] : undefined,
        hint: snap.hint ? { ...snap.hint } : undefined,
        descriptionHints: snap.descriptionHints
          ? { ...snap.descriptionHints }
          : undefined,
        handCode: snap.handCode,
        shuffleGeneration: snap.shuffleGeneration,
        sleeveOwner: snap.sleeveOwner,
        sleeveType: snap.sleeveType,
      });
      matchedCards[i] = created;
      createdCards++;
    }
  }

  const removedCards = Math.max(0, existing.length - usedExisting.size);

  // 原地应用字段 Diff（避免新建大数组破坏节点顺序或触发多余代理分配）
  const nextCards = matchedCards as CardType[];
  for (let i = 0; i < nextCards.length; i++) {
    applyCardSnapshotInPlace(adapter, nextCards[i], checkpoint.cards[i]);
  }

  // 若发生槽位复用导致的 UUID 重映射，同步修正卡片间关系与连锁/攻击引用
  const remapUuid = (uuid: string | undefined): string | undefined =>
    uuid ? uuidRemap.get(uuid) ?? uuid : undefined;

  if (uuidRemap.size > 0) {
    for (let i = 0; i < nextCards.length; i++) {
      const card = nextCards[i];
      if (card.equipTarget) {
        const mapped = remapUuid(card.equipTarget);
        if (mapped !== card.equipTarget) card.equipTarget = mapped;
      }
      if (card.effectTargets?.length) {
        card.effectTargets = card.effectTargets.map(
          (id) => uuidRemap.get(id) ?? id,
        );
      }
    }
  }

  matStore.chainCards = mat.chainCards.map((entry) => ({
    code: entry.code,
    controller: entry.controller,
    solved: entry.solved,
    building: entry.building,
    resolving: entry.resolving,
    cardUuid: remapUuid(entry.cardUuid),
    targets: entry.targets?.map((id) => uuidRemap.get(id) ?? id),
    targetLocations: entry.targetLocations?.map((loc) =>
      makeLocation(loc, adapter.createLocation),
    ),
    negated: entry.negated,
  }));
  matStore.attackDeclaration = mat.attackDeclaration
    ? {
        attackerUuid: remapUuid(mat.attackDeclaration.attackerUuid)!,
        targetUuid: remapUuid(mat.attackDeclaration.targetUuid),
        directAttack: mat.attackDeclaration.directAttack,
      }
    : null;

  // 原地对齐 cardStore.inner 数组，减少整数组替换开销
  let sameOrder = existing.length === nextCards.length;
  if (sameOrder) {
    for (let i = 0; i < nextCards.length; i++) {
      if (existing[i] !== nextCards[i]) {
        sameOrder = false;
        break;
      }
    }
  }
  if (!sameOrder) {
    const common = Math.min(existing.length, nextCards.length);
    for (let i = 0; i < common; i++) {
      if (existing[i] !== nextCards[i]) existing[i] = nextCards[i];
    }
    if (existing.length > nextCards.length) {
      existing.splice(nextCards.length);
    } else if (nextCards.length > existing.length) {
      existing.push(...nextCards.slice(existing.length));
    }
  }
  cardStore.invalidateIndex?.();

  // 3. 原地清零并稀疏回填 placeStore（< 0.1ms）
  placeStore.reset();
  for (let i = 0; i < checkpoint.placeSlots.length; i++) {
    const slot = checkpoint.placeSlots[i];
    const side: "me" | "op" = flipView
      ? slot.side === "me"
        ? "op"
        : "me"
      : slot.side;
    const block = placeStore.inner[slot.zone]?.[side]?.[slot.sequence];
    if (!block) continue;
    if (slot.disabled) block.disabled = true;
    if (slot.chainIndex.length > 0) {
      block.chainIndex.push(...slot.chainIndex);
    }
  }

  // 4. 按游标恢复 historyStore（自动适配视角翻转）
  historyStore.historys = historyLog.restore(
    mat.game,
    checkpoint.historyLength,
    targetSwapped,
    zoneHint,
    adapter.createLocation,
  );

  // 5. 同步玩家列表视角（支持 sibyl_name 与 tag_swap）
  if (mat.players.length > 0) {
    roomStore.players = mat.players.map((player, idx) =>
      player ? { ...player, isMe: matStore.isMe(idx) } : undefined,
    );
  }

  return {
    reusedUuids,
    remappedUuids,
    createdCards,
    removedCards,
  };
}

export interface BoardLayoutSnapshot {
  cardSignatures: Map<string, string>;
  handCounts: [number, number];
  extraSignatures: [string, string];
  deckReserved: boolean;
}

/** 采集跳帧前后的牌面布局签名，用于精确计算需要同步瞬移弹簧的卡片集合。 */
export function captureBoardLayoutSnapshot(
  cards: readonly CardType[],
  deckReserved: boolean,
): BoardLayoutSnapshot {
  const cardSignatures = new Map<string, string>();
  const handCounts: [number, number] = [0, 0];
  const extraParts: [string[], string[]] = [[], []];

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const loc = card.location;
    const known = card.code > 0 ? 1 : 0;
    cardSignatures.set(
      card.uuid,
      `${loc.controller}:${loc.zone}:${loc.sequence}:${loc.position}:${
        loc.is_overlay ? 1 : 0
      }:${loc.overlay_sequence}:${known}`,
    );
    if (!loc.is_overlay && (loc.controller === 0 || loc.controller === 1)) {
      if (loc.zone === ZONE_HAND) handCounts[loc.controller]++;
      if (loc.zone === ZONE_EXTRA) {
        extraParts[loc.controller].push(`${loc.sequence}:${loc.position}`);
      }
    }
  }

  return {
    cardSignatures,
    handCounts,
    extraSignatures: [extraParts[0].join(","), extraParts[1].join(",")],
    deckReserved,
  };
}

/** 计算原地跳帧后必须立即触发弹簧同步落位的卡片 UUID 列表。 */
export function computeCardsNeedingSpringSync(
  before: BoardLayoutSnapshot,
  after: BoardLayoutSnapshot,
  cards: readonly CardType[],
  swappedChanged: boolean,
): string[] {
  if (swappedChanged) {
    return cards.map((card) => card.uuid);
  }
  const result: string[] = [];
  const handChanged = [
    before.handCounts[0] !== after.handCounts[0],
    before.handCounts[1] !== after.handCounts[1],
  ];
  const extraChanged = [
    before.extraSignatures[0] !== after.extraSignatures[0],
    before.extraSignatures[1] !== after.extraSignatures[1],
  ];
  const deckReservedChanged = before.deckReserved !== after.deckReserved;

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const loc = card.location;
    const prevSig = before.cardSignatures.get(card.uuid);
    const nextSig = after.cardSignatures.get(card.uuid);
    const side =
      loc.controller === 0 || loc.controller === 1 ? loc.controller : -1;
    if (
      prevSig !== nextSig ||
      (deckReservedChanged && loc.zone === ZONE_DECK && !loc.is_overlay) ||
      (side !== -1 &&
        handChanged[side] &&
        loc.zone === ZONE_HAND &&
        !loc.is_overlay) ||
      (side !== -1 &&
        extraChanged[side] &&
        loc.zone === ZONE_EXTRA &&
        !loc.is_overlay)
    ) {
      result.push(card.uuid);
    }
  }
  return result;
}
