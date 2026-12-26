import {
  _CardDataEntry as CardDataEntry,
  type CardReaderFn,
  createDuelFromYrp,
  createOcgcoreWrapper,
  type OcgcoreDuel,
  OcgcoreMessageType,
  parseFieldCardQuery,
  type ScriptReaderFn,
} from "koishipro-core.js";
import ocgcoreWasmUrl from "koishipro-core-assets/libocgcore.wasm?url";
import type { Database, SqlJsStatic, Statement } from "sql.js";
import {
  OcgcoreCommonConstants,
  YGOProMsgChainEnd,
  YGOProMsgChainNegated,
  YGOProMsgChainSolved,
  YGOProMsgMove,
  type YGOProMsgReloadField,
  YGOProMsgRetry,
  YGOProMsgShuffleDeck,
  YGOProMsgShuffleExtra,
  YGOProMsgShuffleHand,
  YGOProMsgShuffleSetCard,
  YGOProMsgStart,
  YGOProMsgUpdateData,
} from "ygopro-msg-encode";
import { ReplayHeader, YGOProYrp } from "ygopro-yrp-encode";
import {
  writeYrp3dPackets,
  type YGOProYrp3dRawPacket,
} from "ygopro-yrp3d-encode";

import {
  mayHaveReleasedCode,
  type ReleasedCardCodeMap,
  resolveReleasedCardCodeFromMap,
} from "../releasedCardCodeMap";
import {
  CardSources,
  CoreColumnarView,
  readLatestColumnarCacheBlob,
} from "./cardSources";
import { requiresCoreResponse, splitCoreMessages } from "./coreMessages";
import { LazyZipScriptReader } from "./lazyZipScriptReader";
import { normalizeShuffleSetCard } from "./ocgAdapter/shuffleSetCard";
import { createPreReleaseScriptReader } from "./preReleaseScripts";
import type { ReplayDeck } from "./replayDecks";
import { encodeReplayNames } from "./replayNames";
import {
  createReleasedCardReader,
  createReleasedCardScriptReader,
  resolveAnnounceCardResponse,
  resolveYrpDecks,
  yrpHasPossibleReleasedCard,
} from "./replayReleasedCards";
import { yrp1DuelSeed } from "./replaySeed";
import type { ReplayResources, ReplayWorkerResourceKeys } from "./replayWorker";
import { yrpDecks } from "./yrp";

interface LocalReplayPacket extends YGOProYrp3dRawPacket {
  chainSources?: YGOProMsgReloadField["chains"];
  shuffleUpdates?: Uint8Array[];
}

/** Worker 复用的只读演算基础设施缓存，跨多次重放避免重复初始化 SQLite 与解析 ZIP 目录。 */
export interface ReplayEngineCache {
  sql?: { key: string; instance: SqlJsStatic };
  sources?: { key: string; instance: CardSources };
  columnar?: { key: string; view: CoreColumnarView };
  scripts?: { key: string; reader: ScriptReaderFn };
}

export function encodeLocalReplay(records: LocalReplayPacket[]) {
  const chainSources = new Map<number, YGOProMsgReloadField["chains"]>();
  const shuffleUpdates = new Map<number, Uint8Array[]>();
  records.forEach((record, index) => {
    if (record.shuffleUpdates) shuffleUpdates.set(index, record.shuffleUpdates);
    if (record.chainSources) chainSources.set(index, record.chainSources);
  });
  return {
    replay: writeYrp3dPackets(records).slice().buffer as ArrayBuffer,
    chainSources,
    shuffleUpdates,
  };
}

export interface RenderYrpOptions {
  /** Diagnostic sampling happens after all refresh records for this batch. */
  observeBatch?: (sample: {
    duel: OcgcoreDuel;
    batch: number;
    response: number;
    record: number;
    messages: Uint8Array[];
    status: number;
    appended: LocalReplayPacket[];
  }) => Promise<void>;
  game?: number;
  loadReleasedCardCodes?: () => Promise<ReleasedCardCodeMap>;
  /** 无 IndexedDB 或缓存未命中时，向主线程请求常驻 CoreColumnarView 二进制副本。 */
  loadColumnarBuffer?: () => Promise<ArrayBuffer | null | undefined>;
  /** 可选 Worker 级复用缓存；存在时由 Worker 负责其跨任务生命周期。 */
  cache?: ReplayEngineCache;
  resourceKeys?: ReplayWorkerResourceKeys;
}

export interface RenderedYrp extends ReturnType<typeof encodeLocalReplay> {
  decks: ReplayDeck[];
}

const SELECT_CARD_DATAS_SQL =
  "SELECT id, ot, alias, CAST(setcode AS TEXT) AS setcode, type, atk, def, level, race, attribute, category FROM datas WHERE id = ? LIMIT 1";
const SELECT_ALIAS_RULE_SQL =
  "SELECT id, alias, type FROM datas WHERE id = ? LIMIT 1";
const CARD_ARTWORK_VERSIONS_OFFSET = 20;

interface PreparedCardDb {
  cardStmt: Statement;
  aliasStmt: Statement;
}

function resolveRuleCodeFromRow(
  code: number,
  alias: number,
  type: number,
): number {
  if (code === 5405695) return alias;
  if (alias && !(type & OcgcoreCommonConstants.TYPE_TOKEN)) {
    const isAlternative =
      alias < code + CARD_ARTWORK_VERSIONS_OFFSET &&
      code < alias + CARD_ARTWORK_VERSIONS_OFFSET;
    if (!isAlternative) return alias;
  }
  return 0;
}

/**
 * 直接复用 CardSources 已打开的 SQLite Database 实例构建内核读卡器：
 * - 消除原 SqljsCardReader 重复打开额外 2 个 SQL.Database 的内存冗余；
 * - 仅查询 datas 表（无需 INNER JOIN texts，亦不 DROP TABLE texts），保持与 noTexts 严格等价；
 * - 使用预编译语句与单局内存缓存加速高频查卡。
 */
function createBorrowedDatabaseCardReader(dbs: readonly Database[]): {
  apply: CardReaderFn;
  finalize: () => void;
} {
  const prepared: Array<PreparedCardDb | null> = dbs.map((db) => {
    try {
      return {
        cardStmt: db.prepare(SELECT_CARD_DATAS_SQL),
        aliasStmt: db.prepare(SELECT_ALIAS_RULE_SQL),
      };
    } catch {
      return null;
    }
  });
  const cache = new Map<number, CardDataEntry | null>();

  const queryOne = (
    stmt: Statement,
    id: number,
  ): Record<string, unknown> | null => {
    stmt.reset();
    stmt.bind([id]);
    try {
      if (!stmt.step()) return null;
      return stmt.getAsObject() as Record<string, unknown>;
    } finally {
      stmt.reset();
    }
  };

  const apply: CardReaderFn = (cardId) => {
    if (cache.has(cardId)) return cache.get(cardId) ?? null;
    let entry: CardDataEntry | null = null;

    for (let i = 0; i < prepared.length; i++) {
      const pair = prepared[i];
      if (!pair) continue;
      try {
        const row = queryOne(pair.cardStmt, cardId);
        if (row) {
          entry = new CardDataEntry().fromSqljsRow(row as never);
          break;
        }
      } catch {
        prepared[i] = null;
      }
    }

    if (
      entry &&
      entry.alias &&
      !entry.ruleCode &&
      !(entry.type & OcgcoreCommonConstants.TYPE_TOKEN)
    ) {
      for (let i = 0; i < prepared.length; i++) {
        const pair = prepared[i];
        if (!pair) continue;
        try {
          const row = queryOne(pair.aliasStmt, entry.alias);
          if (row) {
            const ruleCode = resolveRuleCodeFromRow(
              Number(row.id),
              Number(row.alias ?? 0),
              (Number(row.type ?? 0) >>> 0) as number,
            );
            if (ruleCode) {
              entry.ruleCode = ruleCode;
              break;
            }
          }
        } catch {
          prepared[i] = null;
        }
      }
    }

    cache.set(cardId, entry);
    return entry;
  };

  return {
    apply,
    finalize() {
      cache.clear();
      for (let i = 0; i < prepared.length; i++) {
        const pair = prepared[i];
        if (!pair) continue;
        prepared[i] = null;
        try {
          pair.cardStmt.free();
        } catch {
          // 语句已释放
        }
        try {
          pair.aliasStmt.free();
        } catch {
          // 语句已释放
        }
      }
    },
  };
}

/**
 * 基于紧凑二进制列式视图构建内核读卡器（零 SQLite、零 WASM，14 步二分定位 + 正式库优先）。
 */
function createColumnarCardReader(view: CoreColumnarView): {
  apply: CardReaderFn;
  finalize: () => void;
} {
  const cache = new Map<number, CardDataEntry | null>();

  const apply: CardReaderFn = (cardId) => {
    if (cache.has(cardId)) return cache.get(cardId) ?? null;
    const row = view.readCoreRow(cardId);
    if (!row) {
      cache.set(cardId, null);
      return null;
    }
    const entry = new CardDataEntry().fromSqljsRow({
      id: row.id,
      ot: row.ot,
      alias: row.alias,
      setcode: row.setcode.toString(),
      type: row.type,
      atk: row.atk,
      def: row.def,
      level: row.level,
      race: row.race,
      attribute: row.attribute,
      category: row.category,
    } as never);
    if (
      entry.alias &&
      !entry.ruleCode &&
      !(entry.type & OcgcoreCommonConstants.TYPE_TOKEN)
    ) {
      const aliasRow = view.readCoreRow(entry.alias);
      if (aliasRow) {
        const ruleCode = resolveRuleCodeFromRow(
          aliasRow.id,
          aliasRow.alias,
          aliasRow.type >>> 0,
        );
        if (ruleCode) {
          entry.ruleCode = ruleCode;
        }
      }
    }
    cache.set(cardId, entry);
    return entry;
  };

  return {
    apply,
    finalize() {
      cache.clear();
    },
  };
}

/** 回放引擎统一的只读卡库适配接口（同时支持列式视图与传统 SQLite CardSources） */
interface ReplayCardLookup {
  hasReleasedCard(code: number): boolean;
  preReleaseScriptCards(): ReadonlySet<number>;
  createCardReader(): { apply: CardReaderFn; finalize: () => void };
  close(): void;
}

function toColumnarLookup(view: CoreColumnarView): ReplayCardLookup {
  return {
    hasReleasedCard: (code) => view.hasReleasedCard(code),
    preReleaseScriptCards: () => view.preReleaseScriptCards(),
    createCardReader: () => createColumnarCardReader(view),
    close: () => {},
  };
}

async function resolveColumnarLookup(
  resources: ReplayResources,
  cache?: ReplayEngineCache,
  keys?: ReplayWorkerResourceKeys,
  loadColumnarBuffer?: () => Promise<ArrayBuffer | null | undefined>,
): Promise<ReplayCardLookup> {
  // 1. 优先复用与当前 columnarKey 匹配的 Worker 内存视图
  if (keys?.columnarKey && cache?.columnar?.key === keys.columnarKey) {
    return toColumnarLookup(cache.columnar.view);
  }

  // 2. 若主线程已随请求直传 columnarBuffer（如完全无 IndexedDB 环境），直接映射
  if (resources.columnarBuffer && resources.columnarBuffer.byteLength > 0) {
    const view = new CoreColumnarView(resources.columnarBuffer);
    if (cache) {
      cache.columnar = {
        key: keys?.columnarKey ?? `inline:${resources.locale ?? ""}`,
        view,
      };
    }
    return toColumnarLookup(view);
  }

  const tryCommitCached = (
    cached: Awaited<ReturnType<typeof readLatestColumnarCacheBlob>>,
  ): ReplayCardLookup | null => {
    if (!cached) return null;
    const key = `${cached.meta.locale}|${cached.meta.releaseFingerprint}|${cached.meta.preReleaseFingerprint}`;
    if (cache?.columnar?.key === key) {
      return toColumnarLookup(cache.columnar.view);
    }
    try {
      const view = new CoreColumnarView(cached.blob);
      if (cache) {
        cache.columnar = { key, view };
      }
      return toColumnarLookup(view);
    } catch {
      // 缓存二进制损坏时自动降级到后续兜底链路
      return null;
    }
  };

  // 3. 若指定了当前会话语种，优先精确匹配 IndexedDB 中同语种的派生列式缓存
  if (resources.locale) {
    const exactHit = tryCommitCached(
      await readLatestColumnarCacheBlob(resources.locale, {
        exactLocaleOnly: true,
      }),
    );
    if (exactHit) return exactHit;
  }

  // 4. 当前语种未落盘（如配额受限/隐私模式）时，优先向主线程拉取当前会话已就绪的权威同语种 CoreColumnarView
  const fallbackBuffer = await loadColumnarBuffer?.();
  if (fallbackBuffer && fallbackBuffer.byteLength > 0) {
    const view = new CoreColumnarView(fallbackBuffer);
    if (cache) {
      cache.columnar = {
        key: keys?.columnarKey ?? `fallback:${resources.locale ?? ""}`,
        view,
      };
    }
    return toColumnarLookup(view);
  }

  // 5. 主线程也无法提供内存副本时，最后回退至 IndexedDB 中按 savedAt 降序的最近有效缓存
  const anyCachedHit = tryCommitCached(
    await readLatestColumnarCacheBlob(resources.locale),
  );
  if (anyCachedHit) return anyCachedHit;

  if (cache?.columnar) {
    return toColumnarLookup(cache.columnar.view);
  }

  throw new Error("本地列式卡库缓存不可用，请刷新页面后重试");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function resolveSqlInstance(
  resources: ReplayResources,
  cache?: ReplayEngineCache,
  keys?: ReplayWorkerResourceKeys,
): Promise<SqlJsStatic> {
  const key = keys?.sqlWasmKey;
  if (cache && key && cache.sql?.key === key) {
    return cache.sql.instance;
  }
  const sqlMod = await import("sql.js");
  const initSqlJs = sqlMod.default ?? sqlMod;
  const instance = await initSqlJs({ wasmBinary: resources.sqlWasm });
  if (cache && key) {
    cache.sql = { key, instance };
  }
  return instance;
}

function resolveCardSources(
  SQL: SqlJsStatic,
  resources: ReplayResources,
  cache?: ReplayEngineCache,
  keys?: ReplayWorkerResourceKeys,
): { sources: CardSources; owned: boolean } {
  const key =
    keys?.sqlWasmKey && keys?.releaseDbKey && keys?.preReleaseDbKey
      ? `${keys.sqlWasmKey}|${keys.releaseDbKey}|${keys.preReleaseDbKey}`
      : undefined;
  if (cache && key && cache.sources?.key === key) {
    return { sources: cache.sources.instance, owned: false };
  }
  const sources = new CardSources(SQL, resources.databases);
  if (cache && key) {
    cache.sources?.instance.close();
    cache.sources = { key, instance: sources };
    return { sources, owned: false };
  }
  return { sources, owned: true };
}

function resolveScriptReader(
  resources: ReplayResources,
  cache?: ReplayEngineCache,
  keys?: ReplayWorkerResourceKeys,
): ScriptReaderFn {
  const key = keys?.scriptsKey;
  if (cache && key && cache.scripts?.key === key) {
    return cache.scripts.reader;
  }
  const reader = LazyZipScriptReader(...resources.scripts);
  if (cache && key) {
    cache.scripts = { key, reader };
  }
  return reader;
}

/** 每个 process 批次结束后刷新场地，避免在批次中提前显示最终状态。 */
export async function renderYrp(
  yrp: YGOProYrp,
  original: ArrayBuffer,
  resources: ReplayResources,
  progress: (text: string) => void,
  options: RenderYrpOptions = {},
): Promise<RenderedYrp> {
  const scripts = resolveScriptReader(
    resources,
    options.cache,
    options.resourceKeys,
  );
  const useColumnarCache =
    Boolean(resources.columnarBuffer?.byteLength) ||
    Boolean(
      options.resourceKeys?.columnarKey &&
        options.cache?.columnar?.key === options.resourceKeys.columnarKey,
    ) ||
    !resources.databases?.release?.byteLength ||
    !resources.databases?.preRelease?.byteLength ||
    !resources.sqlWasm?.byteLength;

  let cardLookup: ReplayCardLookup;
  if (useColumnarCache) {
    cardLookup = await resolveColumnarLookup(
      resources,
      options.cache,
      options.resourceKeys,
      options.loadColumnarBuffer,
    );
  } else {
    const SQL = await resolveSqlInstance(
      resources,
      options.cache,
      options.resourceKeys,
    );
    const { sources, owned: ownsSources } = resolveCardSources(
      SQL,
      resources,
      options.cache,
      options.resourceKeys,
    );
    cardLookup = {
      hasReleasedCard: (code) => sources.hasReleasedCard(code),
      preReleaseScriptCards: () => sources.preReleaseScriptCards(),
      createCardReader: () =>
        createBorrowedDatabaseCardReader(sources.search((db) => [db])),
      close: () => {
        if (ownsSources) sources.close();
      },
    };
  }
  try {
    let releasedCardCodes = resources.releasedCardCodes;
    const ensureReleasedCardCodes = async (): Promise<ReleasedCardCodeMap> => {
      if (releasedCardCodes !== undefined) return releasedCardCodes;
      if (options.loadReleasedCardCodes) {
        progress("正在查询正式卡号变更记录");
        releasedCardCodes = await options.loadReleasedCardCodes();
      } else {
        releasedCardCodes = {};
      }
      return releasedCardCodes;
    };
    const resolveCode = (code: number) =>
      releasedCardCodes
        ? resolveReleasedCardCodeFromMap(code, releasedCardCodes, (target) =>
            cardLookup.hasReleasedCard(target),
          )
        : code;
    if (yrpHasPossibleReleasedCard(yrp)) await ensureReleasedCardCodes();
    const resolvedDecks = resolveYrpDecks(yrp, resolveCode);
    const decks = yrpDecks(
      new YGOProYrp({
        ...yrp,
        ...resolvedDecks,
        header: yrp.header
          ? Object.assign(new ReplayHeader(), yrp.header)
          : undefined,
      }),
      options.game ?? 1,
    );
    const resolveAnnounceResponse = async (
      response: Uint8Array,
    ): Promise<Uint8Array> => {
      if (response.byteLength !== 4) return response;
      const declared = new DataView(
        response.buffer,
        response.byteOffset,
        4,
      ).getUint32(0, true);
      if (!mayHaveReleasedCode(declared)) return response;
      await ensureReleasedCardCodes();
      return resolveAnnounceCardResponse(response, resolveCode);
    };
    const preReleaseCardIds = new Set<number>();
    if (resources.preReleaseScriptsUrl) {
      for (const id of cardLookup.preReleaseScriptCards()) {
        // 已转正并收录在正式卡库的卡片改走正式脚本，避免再请求已下架的超先行 Lua。
        if (resolveCode(id) === id) preReleaseCardIds.add(id);
      }
    }
    const reader = createPreReleaseScriptReader(
      createReleasedCardScriptReader(scripts, resolveCode),
      preReleaseCardIds,
      resources.preReleaseScriptsUrl,
      progress,
      resources.preReleaseVersionUrl,
    );
    // 新依赖可能在效果处理中才出现；丢弃未完成的演算，按原种子和响应重新开始。
    while (true) {
      try {
        // 内核保留原临时卡号以维持卡组/额外按 code 排序，数据和脚本通过别名桥接到正式卡。
        const replay = await renderWithScripts(
          yrp,
          original,
          progress,
          cardLookup,
          reader.read,
          reader.assertReady,
          resolveCode,
          resolveAnnounceResponse,
          options.observeBatch,
        );
        return { ...replay, decks };
      } catch (error) {
        if (!(await reader.loadMissing())) throw error;
      }
    }
  } finally {
    cardLookup.close();
  }
}

async function renderWithScripts(
  yrp: YGOProYrp,
  original: ArrayBuffer,
  progress: (text: string) => void,
  cardLookup: ReplayCardLookup,
  scripts: ScriptReaderFn,
  assertScriptsReady: () => void,
  resolveCode: (code: number) => number,
  resolveAnnounceResponse: (response: Uint8Array) => Promise<Uint8Array>,
  observeBatch?: RenderYrpOptions["observeBatch"],
) {
  const wrapper = await createOcgcoreWrapper({
    locateFile: () => ocgcoreWasmUrl,
  });
  let scriptError = "";
  wrapper.setMessageHandler((_duel, message, type) => {
    if (type === OcgcoreMessageType.ScriptError) scriptError ||= message;
  });
  // 优先复用列式数值视图或已打开的 SQL.Database 实例，避免重复开库。
  const baseCardReader = cardLookup.createCardReader();
  try {
    const cardReader = createReleasedCardReader(
      baseCardReader.apply,
      resolveCode,
    );
    wrapper.setCardReader(cardReader).setScriptReader(scripts);
    for (const deck of [
      yrp.hostDeck,
      yrp.tagHostDeck,
      yrp.tagClientDeck,
      yrp.clientDeck,
    ]) {
      for (const code of [...(deck?.main ?? []), ...(deck?.extra ?? [])]) {
        if (!code) throw new Error("录像含有缺失卡号，无法完整重演");
        if (!cardReader(code))
          throw new Error(`卡片数据库缺少卡号 ${code}，无法重演录像`);
      }
    }
    if (yrp.singleScript && !scripts(`./single/${yrp.singleScript}`))
      throw new Error(`缺少残局脚本 ${yrp.singleScript}，无法重演录像`);
    const replay = new YGOProYrp({
      ...yrp,
      header: yrp.header
        ? Object.assign(new ReplayHeader(), yrp.header)
        : undefined,
      // YRP 的第三副卡组先出场；当前内核库的 clientDeck 参数表示先出场者。
      clientDeck: yrp.isTag ? yrp.tagClientDeck : yrp.clientDeck,
      tagClientDeck: yrp.isTag ? yrp.clientDeck : yrp.tagClientDeck,
    });
    if (replay.header?.id === 0x31707279)
      replay.header.seed = yrp1DuelSeed(replay.header.seed);
    const { duel } = createDuelFromYrp(wrapper, replay);
    try {
      assertScriptsReady();
      const records: LocalReplayPacket[] = [];
      let attachedUpdateCount = 0;
      let outputSize = 0;
      const append = (raw: Uint8Array, shuffle?: LocalReplayPacket) => {
        if (!raw.length) return;
        outputSize += raw.length + 4;
        if (
          records.length + attachedUpdateCount >= 200_000 ||
          outputSize > 128 * 1024 * 1024
        )
          throw new Error("录像消息过多，无法在浏览器中加载");
        if (shuffle) {
          (shuffle.shuffleUpdates ??= []).push(raw);
          attachedUpdateCount++;
        } else records.push({ type: raw[0], payload: raw.slice(1) });
      };
      const start = new YGOProMsgStart();
      start.playerType = 0;
      start.duelRule = (yrp.opt >>> 16) & 0xff;
      start.startLp0 = start.startLp1 = yrp.startLp;
      start.player0 = {
        deckCount: duel.queryFieldCount({ player: 0, location: 1 }),
        extraCount: duel.queryFieldCount({ player: 0, location: 64 }),
      };
      start.player1 = {
        deckCount: duel.queryFieldCount({ player: 1, location: 1 }),
        extraCount: duel.queryFieldCount({ player: 1, location: 64 }),
      };
      append(start.toPayload());
      const teams = yrp.isTag
        ? [
            [yrp.hostName, yrp.tagHostName ?? ""],
            [yrp.tagClientName ?? "", yrp.clientName],
          ]
        : [[yrp.hostName], [yrp.clientName]];
      const activeTag = [false, true];
      records.push({ type: 235, payload: encodeReplayNames(teams, activeTag) });
      const rawSnapshots = new Map<string, Uint8Array>();
      const snapshots = new Map<string, Uint8Array>();
      const invalidateSnapshot = (key: string) => {
        rawSnapshots.delete(key);
        snapshots.delete(key);
      };
      const clearSnapshots = () => {
        rawSnapshots.clear();
        snapshots.clear();
      };
      const refresh = (shuffle?: LocalReplayPacket) => {
        for (const player of [0, 1])
          for (const location of [1, 2, 4, 8, 16, 32, 64]) {
            // 先比对内核原始查询字节，无变化区域直接跳过 CardQuery 反序列化与重编码。
            const { raw: queryRaw, length } = duel.queryFieldCard(
              {
                player,
                location,
                queryFlag: 0xefffff,
                useCache: 0,
              },
              { noParse: true },
            );
            const key = `${player}:${location}`;
            const previousRaw = rawSnapshots.get(key);
            if (previousRaw && bytesEqual(queryRaw, previousRaw)) continue;
            rawSnapshots.set(key, queryRaw);

            const cards = parseFieldCardQuery(queryRaw, length);
            const update = new YGOProMsgUpdateData();
            update.player = player;
            update.location = location;
            update.cards = cards;
            for (const card of cards) {
              // 原生四字节空位转换成显式清除，定位重建时也能清理旧卡。
              if (card.queryLength === 4) card.queryLength = 8;
              // 全量查询在未装备时省略该位。补回后编码为空地址，避免被当作局部更新。
              else if (card.flags)
                card.flags |= OcgcoreCommonConstants.QUERY_EQUIP_CARD;
            }
            const raw = update.toPayload();
            const previous = snapshots.get(key);
            if (!previous || !bytesEqual(raw, previous)) {
              append(raw, shuffle);
              snapshots.set(key, raw);
            }
          }
      };
      refresh();
      await observeBatch?.({
        duel,
        batch: -1,
        response: 0,
        record: records.length - 1,
        messages: [],
        status: 0,
        appended: records.slice(),
      });
      const { LOCATION_DECK, LOCATION_HAND, LOCATION_EXTRA } =
        OcgcoreCommonConstants;
      const shuffleLocations = new Map<number, number>([
        [YGOProMsgShuffleDeck.identifier, LOCATION_DECK],
        [YGOProMsgShuffleHand.identifier, LOCATION_HAND],
        [YGOProMsgShuffleExtra.identifier, LOCATION_EXTRA],
      ]);
      const negatedActivations = new Set<number>();
      let response = 0;
      let complete = false;
      playback: for (let batch = 0; batch < 100_000; batch++) {
        const previousCount = records.length;
        const result = duel.process({ noParse: true });
        assertScriptsReady();
        const messages = splitCoreMessages(result.raw);
        let observeSources = false;
        for (const message of messages) {
          if (message[0] === YGOProMsgRetry.identifier)
            throw new Error("录像操作与当前内核或脚本不匹配，无法重演");
          append(message);
          const id = message[0];
          if (id === YGOProMsgChainNegated.identifier)
            negatedActivations.add(message[1]);
          if (id === YGOProMsgChainSolved.identifier)
            negatedActivations.delete(message[1]);
          if (id === YGOProMsgChainEnd.identifier) negatedActivations.clear();

          // Shuffling resets card data even when the order repeats.
          const shuffled = shuffleLocations.get(id);
          if (shuffled !== undefined) {
            invalidateSnapshot(`${message[1]}:${shuffled}`);
            observeSources = true;
          }
          if (id === YGOProMsgShuffleSetCard.identifier) {
            // Destinations are omitted for hosts without materials.
            const { cards } = new YGOProMsgShuffleSetCard().fromPayload(
              normalizeShuffleSetCard(message),
            );
            for (const { oldLocation } of cards)
              invalidateSnapshot(
                `${oldLocation.controller}:${oldLocation.location}`,
              );
            observeSources = true;
          }
          if (id === YGOProMsgMove.identifier) {
            const { code, current } = new YGOProMsgMove().fromPayload(message);
            // Sorting in place clears hidden card data even if the deck query is unchanged.
            if (code === 0 && current.location === LOCATION_DECK)
              invalidateSnapshot(`${current.controller}:${LOCATION_DECK}`);
            // Materials include their host's zone alongside LOCATION_OVERLAY.
            if (current.location & (LOCATION_DECK | LOCATION_EXTRA))
              observeSources = true;
          }
        }
        const lastMessage = records.length - 1;
        if (scriptError)
          throw new Error(`录像脚本执行失败：${scriptError.slice(0, 240)}`);
        if (messages.some((message) => message[0] === 161)) {
          for (const message of messages)
            if (message[0] === 161)
              activeTag[message[1]] = !activeTag[message[1]];
          append(duel.queryFieldInfo({ noParse: true }).raw);
          records.push({
            type: 235,
            payload: encodeReplayNames(teams, activeTag),
          });
          clearSnapshots();
        }
        // Only a final shuffle can show the batch query before the player steps again.
        const tail =
          records.length > previousCount ? records.at(-1) : undefined;
        refresh(
          tail?.type === YGOProMsgShuffleSetCard.identifier ? tail : undefined,
        );
        if (
          records.length !== previousCount &&
          (observeSources || negatedActivations.size)
        ) {
          // A negated activation can leave the stack without MSG_CHAIN_SOLVED.
          // Keep the empty query too, but only once the batch has produced a frame.
          const { chains } = duel.queryFieldInfo().field;
          for (const index of negatedActivations) {
            if (index <= chains.length) continue;
            negatedActivations.delete(index);
            observeSources = true;
          }
          if (observeSources) {
            const frame = messages.length ? lastMessage : records.length - 1;
            records[frame].chainSources = chains;
          }
        }
        if (records.length !== previousCount || result.status === 2)
          await observeBatch?.({
            duel,
            batch,
            response,
            record: records.length - 1,
            messages,
            status: result.status,
            appended: records.slice(previousCount),
          });
        if (
          result.status === 2 ||
          messages.some((message) => message[0] === 5)
        ) {
          if (response < yrp.responses.length)
            throw new Error("录像提前结束，操作记录与当前内核或脚本不匹配");
          complete = true;
          break;
        }
        for (const message of messages)
          if (requiresCoreResponse(message[0])) {
            const value = yrp.responses[response];
            // 投降或断开时没有内核胜负消息，与原客户端一样在操作记录末尾结束。
            if (!value) {
              complete = true;
              break playback;
            }
            response++;
            duel.setResponse(
              message[0] === 142 ? await resolveAnnounceResponse(value) : value,
            );
          }
        if (batch % 100 === 0) {
          progress(
            `正在本地重演录像：${Math.min(response, yrp.responses.length)}/${
              yrp.responses.length
            } 个操作`,
          );
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
      if (!complete) throw new Error("录像演算未正常结束");
      assertScriptsReady();
      records.push({ type: 231, payload: new Uint8Array(original) });
      return encodeLocalReplay(records);
    } finally {
      duel.endDuel();
    }
  } finally {
    baseCardReader.finalize();
    wrapper.finalize();
  }
}
