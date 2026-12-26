// 决斗盘高频热路径的零运行时依赖纯函数集合，供组件与 Node 单测共同复用。

/** 与 ygopro.CardZone 枚举值严格一致的纯数值常量，便于直接运行 Node 单元测试。 */
export const DUEL_CARD_ZONE = {
  DECK: 0,
  HAND: 1,
  MZONE: 2,
  SZONE: 3,
  GRAVE: 4,
  REMOVED: 5,
  EXTRA: 6,
  TZONE: 10,
} as const;

/** 与 ygopro.CardPosition 枚举值严格一致的纯数值常量。 */
export const DUEL_CARD_POSITION = {
  FACEUP_ATTACK: 0,
  FACEDOWN_ATTACK: 1,
  FACEUP_DEFENSE: 2,
  FACEDOWN_DEFENSE: 3,
  FACEUP: 4,
  FACEDOWN: 5,
  DEFENSE: 7,
} as const;

export function isDefensePosition(position: number): boolean {
  return (
    position === DUEL_CARD_POSITION.DEFENSE ||
    position === DUEL_CARD_POSITION.FACEUP_DEFENSE ||
    position === DUEL_CARD_POSITION.FACEDOWN_DEFENSE
  );
}

export interface ZoneCountLocation {
  readonly controller: number;
  readonly zone: number;
  readonly is_overlay?: boolean;
}

export interface ZoneCountCard {
  readonly location: ZoneCountLocation;
}

export interface PlayerZoneCounts {
  deck: number;
  extra: number;
  grave: number;
  removed: number;
}

export type DuelZoneCounts = readonly [PlayerZoneCounts, PlayerZoneCounts];

/** 单遍 O(N) 统计双方主卡组、额外卡组、墓地、除外区的非超量素材卡片数量。 */
export function countZoneCards(
  cards: readonly ZoneCountCard[],
): DuelZoneCounts {
  const counts: [PlayerZoneCounts, PlayerZoneCounts] = [
    { deck: 0, extra: 0, grave: 0, removed: 0 },
    { deck: 0, extra: 0, grave: 0, removed: 0 },
  ];
  for (let i = 0; i < cards.length; i++) {
    const { controller, zone, is_overlay } = cards[i].location;
    if (is_overlay || (controller !== 0 && controller !== 1)) continue;
    const bucket = counts[controller];
    switch (zone) {
      case DUEL_CARD_ZONE.DECK:
        bucket.deck += 1;
        break;
      case DUEL_CARD_ZONE.EXTRA:
        bucket.extra += 1;
        break;
      case DUEL_CARD_ZONE.GRAVE:
        bucket.grave += 1;
        break;
      case DUEL_CARD_ZONE.REMOVED:
        bucket.removed += 1;
        break;
    }
  }
  return counts;
}

export interface StackIndexedCard {
  readonly uuid: string;
  readonly location: {
    readonly controller: number;
    readonly zone: number;
    readonly sequence: number;
    readonly position: number;
    readonly is_overlay?: boolean;
  };
}

export interface BoardStackMetrics {
  stackSizes: Map<string, number>;
  extraStackIndices: Map<string, number>;
}

const isFaceupPosition = (position: number) =>
  position === DUEL_CARD_POSITION.FACEUP ||
  position === DUEL_CARD_POSITION.FACEUP_ATTACK ||
  position === DUEL_CARD_POSITION.FACEUP_DEFENSE;

const isFacedownPosition = (position: number) =>
  position === DUEL_CARD_POSITION.FACEDOWN ||
  position === DUEL_CARD_POSITION.FACEDOWN_ATTACK ||
  position === DUEL_CARD_POSITION.FACEDOWN_DEFENSE;

interface ExtraDeckEntry {
  uuid: string;
  sequence: number;
}

const assignOrderedExtraIndices = (
  entries: ExtraDeckEntry[],
  baseOffset: number,
  target: Map<string, number>,
) => {
  if (entries.length === 0) return;
  entries.sort((a, b) => a.sequence - b.sequence);
  let strictlyLessCount = 0;
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && entries[i].sequence !== entries[i - 1].sequence) {
      strictlyLessCount = i;
    }
    target.set(entries[i].uuid, baseOffset + strictlyLessCount);
  }
};

/**
 * 预计算所有非超量额外卡组卡片的显示叠放索引（表侧始终叠在里侧上方）。
 * 与逐卡扫描的 getExtraDeckStackIndex 严格等价，将 Mat 渲染内的 O(N²) 扫描降至 O(N + E log E)。
 */
export function computeExtraDeckStackIndices(
  cards: readonly StackIndexedCard[],
): Map<string, number> {
  return computeBoardStackMetrics(cards).extraStackIndices;
}

/** 单遍扫描同时计算各堆叠区卡片总数与额外卡组叠放索引映射。 */
export function computeBoardStackMetrics(
  cards: readonly StackIndexedCard[],
): BoardStackMetrics {
  const stackSizes = new Map<string, number>();
  const extraStackIndices = new Map<string, number>();
  const extraByController = new Map<
    number,
    { facedown: ExtraDeckEntry[]; faceup: ExtraDeckEntry[] }
  >();

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const { controller, zone, sequence, position, is_overlay } = card.location;
    if (is_overlay) continue;
    const key = `${controller}-${zone}`;
    stackSizes.set(key, (stackSizes.get(key) ?? 0) + 1);
    if (zone === DUEL_CARD_ZONE.EXTRA) {
      let bucket = extraByController.get(controller);
      if (!bucket) {
        bucket = { facedown: [], faceup: [] };
        extraByController.set(controller, bucket);
      }
      const entry: ExtraDeckEntry = { uuid: card.uuid, sequence };
      if (isFaceupPosition(position)) bucket.faceup.push(entry);
      else bucket.facedown.push(entry);
    }
  }

  extraByController.forEach(({ facedown, faceup }) => {
    assignOrderedExtraIndices(facedown, 0, extraStackIndices);
    assignOrderedExtraIndices(faceup, facedown.length, extraStackIndices);
  });

  return { stackSizes, extraStackIndices };
}

export type CardFaceMode = "front" | "back" | "both";

export interface CardFaceModeInput {
  readonly zone: number;
  readonly position: number;
  readonly code: number;
  readonly deckReserved?: boolean;
  readonly animating: boolean;
}

/**
 * 判断静止态卡片当前是否应朝向正面（与 moveToGround / moveToHand / moveToDeck / moveToOutside 的 ry=0/180 规则保持严格一致）。
 */
export function isCardRestingFaceup({
  zone,
  position,
  code,
  deckReserved = false,
}: Omit<CardFaceModeInput, "animating">): boolean {
  switch (zone) {
    case DUEL_CARD_ZONE.HAND:
      return code > 0;
    case DUEL_CARD_ZONE.DECK:
      return deckReserved || isFaceupPosition(position);
    case DUEL_CARD_ZONE.EXTRA:
      return isFaceupPosition(position);
    case DUEL_CARD_ZONE.MZONE:
    case DUEL_CARD_ZONE.SZONE:
      return !isFacedownPosition(position);
    case DUEL_CARD_ZONE.GRAVE:
    case DUEL_CARD_ZONE.REMOVED:
      return position !== DUEL_CARD_POSITION.FACEDOWN;
    default:
      return true;
  }
}

/**
 * 决定卡片正反面的按需挂载模式：
 * - 翻转、移动、确认、发动、洗切、攻击等演出期间挂载双面并开启 preserve-3d；
 * - 静止态按朝向仅挂载单面，释放一半卡面 <img> 与 3D 合成层。
 */
export function resolveCardFaceMode(input: CardFaceModeInput): CardFaceMode {
  if (input.animating) return "both";
  return isCardRestingFaceup(input) ? "front" : "back";
}
