// 零 DOM/Pixi 依赖的 256x373 动态 LRU 纹理图集槽位分配器。
// 严格封顶 2 页 2048x2048（单页 8x5 = 40 槽，双页 80 槽，RGBA8 总显存 <= 32 MB）。

/** 单张正面卡图在图集中的槽位尺寸（匹配 59:86 卡比）。 */
export const ATLAS_SLOT_WIDTH = 256;
export const ATLAS_SLOT_HEIGHT = 373;

/** 单张图集页边长（2048x2048 RGBA8 = 16 MB）。 */
export const ATLAS_PAGE_SIZE = 2048;

/** 最大图集页数（2 × 16 MB = 32 MB 显存硬上限）。 */
export const ATLAS_MAX_PAGES = 2;

export const ATLAS_COLS = Math.floor(ATLAS_PAGE_SIZE / ATLAS_SLOT_WIDTH); // 8
export const ATLAS_ROWS = Math.floor(ATLAS_PAGE_SIZE / ATLAS_SLOT_HEIGHT); // 5
export const ATLAS_SLOTS_PER_PAGE = ATLAS_COLS * ATLAS_ROWS; // 40
export const ATLAS_MAX_SLOTS = ATLAS_MAX_PAGES * ATLAS_SLOTS_PER_PAGE; // 80
export const ATLAS_BYTES_PER_PAGE = ATLAS_PAGE_SIZE * ATLAS_PAGE_SIZE * 4; // 16,777,216
export const ATLAS_MAX_VRAM_BYTES = ATLAS_MAX_PAGES * ATLAS_BYTES_PER_PAGE; // 33,554,432 (32 MB)

export interface AtlasSlotRecord {
  readonly key: string;
  readonly pageIndex: number;
  readonly slotIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  lastUsedTick: number;
}

export interface AtlasAllocateResult {
  readonly record: AtlasSlotRecord;
  readonly reused: boolean;
  readonly createdPageIndex?: number;
  readonly evictedKey?: string;
}

/**
 * 动态图集 LRU 槽位管理器：
 * - 按需创建第 1、第 2 页图集，绝不突破 2 页 32 MB 封顶；
 * - 满载（80 张）时优先淘汰“非当前场上/手牌钉住集合”中最久未使用的卡图槽位；
 * - 仅在所有 80 张全被钉住的极端情况下，才退而淘汰全局最久未使用槽位。
 */
export class CardAtlasAllocator {
  private readonly maxPages: number;
  private pageCount = 0;
  private tick = 0;
  private readonly pages: Array<Array<AtlasSlotRecord | null>> = [];
  private readonly keyToRecord = new Map<string, AtlasSlotRecord>();

  constructor(maxPages = ATLAS_MAX_PAGES) {
    this.maxPages = Math.max(
      1,
      Math.min(ATLAS_MAX_PAGES, Math.floor(maxPages)),
    );
  }

  get allocatedPageCount(): number {
    return this.pageCount;
  }

  get size(): number {
    return this.keyToRecord.size;
  }

  get capacity(): number {
    return this.maxPages * ATLAS_SLOTS_PER_PAGE;
  }

  /** 当前已分配图集页占用的理论 RGBA8 显存字节数（严格 <= 32 MB）。 */
  get vramBytes(): number {
    return this.pageCount * ATLAS_BYTES_PER_PAGE;
  }

  has(key: string): boolean {
    return this.keyToRecord.has(key);
  }

  /** 命中槽位并刷新 LRU 时间戳。 */
  touch(key: string): AtlasSlotRecord | undefined {
    const existing = this.keyToRecord.get(key);
    if (!existing) return undefined;
    existing.lastUsedTick = ++this.tick;
    return existing;
  }

  /** 分配或复用一个槽位；满载时自动淘汰最久未用非场上卡。 */
  allocate(
    key: string,
    pinnedKeys: ReadonlySet<string> = EMPTY_PINNED,
  ): AtlasAllocateResult {
    const existing = this.touch(key);
    if (existing) {
      return { record: existing, reused: true };
    }

    // 1. 优先复用已有页中的空槽
    for (let p = 0; p < this.pages.length; p++) {
      const slots = this.pages[p];
      for (let s = 0; s < slots.length; s++) {
        if (slots[s] === null) {
          const record = this.createRecord(key, p, s);
          slots[s] = record;
          this.keyToRecord.set(key, record);
          return { record, reused: false };
        }
      }
    }

    // 2. 若页数未达上限，按需开辟新图集页
    if (this.pageCount < this.maxPages) {
      const pageIndex = this.pageCount++;
      const slots = new Array<AtlasSlotRecord | null>(
        ATLAS_SLOTS_PER_PAGE,
      ).fill(null);
      this.pages.push(slots);
      const record = this.createRecord(key, pageIndex, 0);
      slots[0] = record;
      this.keyToRecord.set(key, record);
      return { record, reused: false, createdPageIndex: pageIndex };
    }

    // 3. 双页已满：优先淘汰最久未用的非钉住（非场上/手牌）槽位
    let victim: AtlasSlotRecord | null = null;
    for (const entry of this.keyToRecord.values()) {
      if (pinnedKeys.has(entry.key)) continue;
      if (!victim || entry.lastUsedTick < victim.lastUsedTick) {
        victim = entry;
      }
    }
    // 极端保护：若 80 个槽全部被钉住，则淘汰全局最旧条目
    if (!victim) {
      for (const entry of this.keyToRecord.values()) {
        if (!victim || entry.lastUsedTick < victim.lastUsedTick) {
          victim = entry;
        }
      }
    }

    if (!victim) {
      throw new Error("图集槽位分配器状态异常：满载状态下未找到可淘汰槽位");
    }

    const evictedKey = victim.key;
    this.keyToRecord.delete(evictedKey);
    const nextRecord = this.createRecord(
      key,
      victim.pageIndex,
      victim.slotIndex,
    );
    this.pages[victim.pageIndex][victim.slotIndex] = nextRecord;
    this.keyToRecord.set(key, nextRecord);
    return { record: nextRecord, reused: false, evictedKey };
  }

  /** 主动移除某个键（例如加载失败回滚时释放槽位）。 */
  release(key: string): boolean {
    const existing = this.keyToRecord.get(key);
    if (!existing) return false;
    this.keyToRecord.delete(key);
    this.pages[existing.pageIndex][existing.slotIndex] = null;
    return true;
  }

  /** 失活或上下文重建时彻底清空全部槽位和页计数。 */
  reset(): void {
    this.pages.length = 0;
    this.keyToRecord.clear();
    this.pageCount = 0;
    this.tick = 0;
  }

  private createRecord(
    key: string,
    pageIndex: number,
    slotIndex: number,
  ): AtlasSlotRecord {
    const col = slotIndex % ATLAS_COLS;
    const row = Math.floor(slotIndex / ATLAS_COLS);
    return {
      key,
      pageIndex,
      slotIndex,
      x: col * ATLAS_SLOT_WIDTH,
      y: row * ATLAS_SLOT_HEIGHT,
      width: ATLAS_SLOT_WIDTH,
      height: ATLAS_SLOT_HEIGHT,
      lastUsedTick: ++this.tick,
    };
  }
}

const EMPTY_PINNED: ReadonlySet<string> = new Set();
