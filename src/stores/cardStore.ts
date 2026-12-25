import { proxy, ref, subscribe } from "valtio";

import { CardData, CardMeta, fetchCard, ygopro } from "@/api";
import {
  STATUS_DISABLED,
  STATUS_FORBIDDEN,
  STATUS_PROC_COMPLETE,
  TYPE_FUSION,
  TYPE_LINK,
  TYPE_MONSTER,
  TYPE_RITUAL,
  TYPE_SPSUMMON,
  TYPE_SYNCHRO,
  TYPE_XYZ,
} from "@/common";

import type { Interactivity } from "./matStore/types";
import { type NeosStore } from "./shared";

/** 对局卡片的实时状态，UUID 随位置和控制权变化保持身份。 */
export interface CardType {
  uuid: string; // 一张卡的唯一标识
  /** 洗牌可复用同一个渲染位置，原卡片的可见身份已失效。 */
  shuffleGeneration?: number;
  handCode?: number; // Identity disclosed by the server for this hand slot.
  /** 创建时记录的卡套归属，后续变更控制权时仍使用该归属。 */
  sleeveOwner?: number;
  sleeveType?: "main" | "extra";
  code: number; // 当前公开或已知的卡号，0 表示未知身份
  meta: CardMeta;
  originalData?: CardData; // 数据库原始属性，供实时数值比较及临时效果重置使用
  location: ygopro.CardLocation;
  idleInteractivities: Interactivity<number>[]; // IDLE状态下的互动信息
  counters: { [type: number]: number }; // 指示器
  isToken: boolean; // 是否是token
  targeted: boolean; // 当前卡是否被选择成为效果的对象
  selectInfo: {
    selectable: boolean; // 是否可以被选择
    selected: boolean; // 是否已经被选择
    response?: number; // 被选择时发送给服务器的值
  };
  equipTarget?: string; // 装备目标的 UUID，随控制权和位置变化保持身份
  effectTargets?: string[]; // 持续效果对象的 UUID
  hint?: { type: number; value: number }; // 服务器维护的回合计数或宣言
  descriptionHints?: Record<number, number>; // 附加效果说明及其引用次数
  status: number; // Current status, STATUS_DISABLED, etc.
}

interface CardIndexState {
  tracked: boolean;
  dirty: boolean;
  zoneBuckets: Map<number, CardType[]>;
  slotMap: Map<number, CardType>;
  overlayBuckets: Map<number, CardType[]>;
  uuidMap: Map<string, CardType>;
}

const MAX_INDEXABLE_SEQUENCE = 0xfff;

function zoneBucketKey(controller: number, zone: number): number {
  return controller * 0x100 + zone;
}

function slotBucketKey(
  controller: number,
  zone: number,
  sequence: number,
): number {
  return controller * 0x100000 + zone * 0x1000 + sequence;
}

function createCardIndexState(): CardIndexState {
  return {
    tracked: false,
    dirty: true,
    zoneBuckets: new Map(),
    slotMap: new Map(),
    overlayBuckets: new Map(),
    uuidMap: new Map(),
  };
}

export class CardStore implements NeosStore {
  inner: CardType[] = [];
  // 索引缓存用 ref 包装，避免被 Valtio 递归代理或触发多余渲染。
  private readonly indexState = ref(createCardIndexState());

  invalidateIndex(): void {
    this.indexState.dirty = true;
  }

  private ensureIndex(): CardIndexState | null {
    const state = this.indexState;
    if (!state.tracked) return null;
    if (!state.dirty) return state;

    const { zoneBuckets, slotMap, overlayBuckets, uuidMap } = state;
    zoneBuckets.clear();
    slotMap.clear();
    overlayBuckets.clear();
    uuidMap.clear();

    const cards = this.inner;
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (!card) continue;
      uuidMap.set(card.uuid, card);
      const { controller, zone, sequence, is_overlay } = card.location;
      if (is_overlay) {
        if (sequence >= 0 && sequence <= MAX_INDEXABLE_SEQUENCE) {
          const sKey = slotBucketKey(controller, zone, sequence);
          let bucket = overlayBuckets.get(sKey);
          if (!bucket) {
            bucket = [];
            overlayBuckets.set(sKey, bucket);
          }
          bucket.push(card);
        }
      } else {
        const zKey = zoneBucketKey(controller, zone);
        let zBucket = zoneBuckets.get(zKey);
        if (!zBucket) {
          zBucket = [];
          zoneBuckets.set(zKey, zBucket);
        }
        zBucket.push(card);
        if (sequence >= 0 && sequence <= MAX_INDEXABLE_SEQUENCE) {
          const sKey = slotBucketKey(controller, zone, sequence);
          // 保持与 Array.prototype.find 严格等价：若同槽位短暂重叠，保留先出现的卡片。
          if (!slotMap.has(sKey)) slotMap.set(sKey, card);
        }
      }
    }

    state.dirty = false;
    return state;
  }

  byUuid(uuid: string): CardType | undefined {
    const index = this.ensureIndex();
    if (index) return index.uuidMap.get(uuid);
    return this.inner.find((card) => card.uuid === uuid);
  }

  at(zone: ygopro.CardZone, controller: number): CardType[];
  at(
    zone: ygopro.CardZone,
    controller: number,
    sequence?: number,
    overlay_sequence?: number,
  ): CardType | undefined;
  at(
    zone: ygopro.CardZone,
    controller: number,
    sequence?: number,
    overlay_sequence?: number,
  ) {
    const index = this.ensureIndex();
    if (sequence !== undefined) {
      const overlay = overlay_sequence !== undefined;
      if (index && sequence >= 0 && sequence <= MAX_INDEXABLE_SEQUENCE) {
        const sKey = slotBucketKey(controller, zone, sequence);
        if (!overlay) return index.slotMap.get(sKey);
        const overlays = index.overlayBuckets.get(sKey);
        if (!overlays) return undefined;
        for (let i = 0; i < overlays.length; i++) {
          if (overlays[i].location.overlay_sequence === overlay_sequence) {
            return overlays[i];
          }
        }
        return undefined;
      }
      return this.inner.find(
        ({ location }) =>
          location.zone === zone &&
          location.controller === controller &&
          location.sequence === sequence &&
          location.is_overlay === overlay &&
          (!overlay || location.overlay_sequence === overlay_sequence),
      );
    } else {
      if (index) {
        const bucket = index.zoneBuckets.get(zoneBucketKey(controller, zone));
        return bucket ? bucket.slice() : [];
      }
      return this.inner.filter(
        (card) =>
          card.location.zone === zone &&
          card.location.controller === controller &&
          card.location.is_overlay === false,
      );
    }
  }
  find(
    location: Pick<
      ygopro.CardLocation,
      "zone" | "controller" | "sequence" | "is_overlay" | "overlay_sequence"
    >,
  ): CardType | undefined {
    return this.at(
      location.zone,
      location.controller,
      location.sequence,
      location.is_overlay ? location.overlay_sequence : undefined,
    );
  }
  // 获取特定位置下的所有超量素材
  findOverlay(
    zone: ygopro.CardZone,
    controller: number,
    sequence: number,
  ): CardType[] {
    const index = this.ensureIndex();
    if (index && sequence >= 0 && sequence <= MAX_INDEXABLE_SEQUENCE) {
      const bucket = index.overlayBuckets.get(
        slotBucketKey(controller, zone, sequence),
      );
      return bucket ? bucket.slice() : [];
    }
    return this.inner.filter(
      (card) =>
        card.location.zone === zone &&
        card.location.controller === controller &&
        card.location.sequence === sequence &&
        card.location.is_overlay,
    );
  }
  /** 同时清除该卡指向其他卡的关系和其他卡指向它的关系。 */
  clearRelations(uuid: string): void {
    for (const card of this.inner) {
      if (card.uuid === uuid || card.equipTarget === uuid)
        card.equipTarget = undefined;
      card.effectTargets =
        card.uuid === uuid
          ? []
          : card.effectTargets?.filter((target) => target !== uuid);
    }
  }
  /** 恢复临时属性、指示物和关系，保留正规登场等由服务器维护的状态位。 */
  resetFieldState(card: CardType): void {
    // 只清除无效标记对应的状态位，其他协议状态仍由后端维护。
    card.status &= ~(STATUS_DISABLED | STATUS_FORBIDDEN);
    card.counters = {};
    card.targeted = false;
    card.hint = undefined;
    this.clearRelations(card.uuid);
    const data = fetchCard(card.code || card.meta.id).data;
    // 卡片资料缺失时，保留已有的原始数据作为恢复依据。
    card.meta.data = {
      ...(data.type !== undefined ? data : card.originalData),
    };
    card.originalData = { ...card.meta.data };
  }
  reset(): void {
    this.inner = [];
    this.invalidateIndex();
  }
}

/** 为代理后的 CardStore 实例绑定同步索引失效追踪，仅在增删或位置变更时重建索引。 */
export function attachCardStoreIndex(store: CardStore): () => void {
  // 通过内部方法间接访问，避免污染公共字段。
  const target = store as unknown as { indexState: CardIndexState };
  target.indexState.tracked = true;
  target.indexState.dirty = true;
  return subscribe(
    store,
    (ops) => {
      for (let i = 0; i < ops.length; i++) {
        const path = ops[i][1];
        if (path[0] !== "inner") continue;
        if (path.length <= 2 || path[2] === "location" || path[2] === "uuid") {
          target.indexState.dirty = true;
          return;
        }
      }
    },
    true,
  );
}

// TODO: provided in class
export function isCardDisabled(card: CardType): boolean {
  const { zone, position, is_overlay } = card.location;
  return (
    !is_overlay &&
    [ygopro.CardZone.MZONE, ygopro.CardZone.SZONE].includes(zone) &&
    [
      ygopro.CardPosition.FACEUP,
      ygopro.CardPosition.FACEUP_ATTACK,
      ygopro.CardPosition.FACEUP_DEFENSE,
    ].includes(position) &&
    (card.status & (STATUS_DISABLED | STATUS_FORBIDDEN)) > 0
  );
}

/** 依据正规登场状态位，在公开的墓地或除外区标记未完成召唤手续的怪兽。 */
export function hasIncompleteSummon(card: CardType): boolean {
  const { zone, position, is_overlay } = card.location;
  const type = card.originalData?.type ?? card.meta.data.type ?? 0;
  return (
    !is_overlay &&
    [ygopro.CardZone.GRAVE, ygopro.CardZone.REMOVED].includes(zone) &&
    [
      ygopro.CardPosition.FACEUP,
      ygopro.CardPosition.FACEUP_ATTACK,
      ygopro.CardPosition.FACEUP_DEFENSE,
    ].includes(position) &&
    !!(type & TYPE_MONSTER) &&
    !!(
      type &
      (TYPE_FUSION |
        TYPE_RITUAL |
        TYPE_SYNCHRO |
        TYPE_XYZ |
        TYPE_LINK |
        TYPE_SPSUMMON)
    ) &&
    !(card.status & STATUS_PROC_COMPLETE)
  );
}

export function hasCompleteSummon(card: CardType): boolean {
  const type = card.originalData?.type ?? card.meta.data.type ?? 0;
  return (
    card.code > 0 &&
    card.location.zone !== ygopro.CardZone.DECK &&
    !card.location.is_overlay &&
    !!(type & TYPE_MONSTER) &&
    !!(
      type &
      (TYPE_FUSION |
        TYPE_RITUAL |
        TYPE_SYNCHRO |
        TYPE_XYZ |
        TYPE_LINK |
        TYPE_SPSUMMON)
    ) &&
    !!(card.status & STATUS_PROC_COMPLETE)
  );
}

export const cardStore = proxy(new CardStore());
attachCardStoreIndex(cardStore);
