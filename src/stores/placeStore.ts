import { proxy, ref, subscribe } from "valtio";

import { ygopro } from "@/api";
import { Context } from "@/container";

import type { DuelActionInitiator } from "./duelAction";
import type { Interactivity } from "./matStore/types";
import { type NeosStore } from "./shared";

export type PlaceInteractivity =
  | (Interactivity<{
      controller: number;
      zone: ygopro.CardZone;
      sequence: number;
    }> & {
      available(): boolean;
      local(): boolean;
      pick(initiator?: DuelActionInitiator): boolean;
    })
  | undefined;

const { MZONE, SZONE, HAND, GRAVE, REMOVED, EXTRA } = ygopro.CardZone;

export interface BlockState {
  interactivity?: PlaceInteractivity; // 互动性
  disabled: boolean; // 是否被禁用
  chainIndex: number[] /* 当前位置上的连锁序号。
  YGOPRO和MASTER DUEL的连锁都是和位置绑定的，因此在`PlaceStore`中记录连锁状态。*/;
}

export interface SparsePlaceSlot {
  zone: number;
  side: "me" | "op";
  sequence: number;
  disabled: boolean;
  chainIndex: number[];
}

const PLACE_ZONE_SIZES = [
  [MZONE, 7],
  [SZONE, 8],
  [HAND, 100],
  [GRAVE, 100],
  [REMOVED, 100],
  [EXTRA, 100],
] as const;

const PLACE_SIDES = ["me", "op"] as const;

const PLACE_ZONE_ORDER: Readonly<Record<number, number>> = Object.fromEntries(
  PLACE_ZONE_SIZES.map(([zone], index) => [zone, index]),
);

const genPlaces = (n: number): BlockState[] =>
  Array.from({ length: n }).map(() => ({
    interactivity: undefined,
    disabled: false,
    chainIndex: [],
  }));

function createInitialInner(): {
  [zone: number]: {
    me: BlockState[];
    op: BlockState[];
  };
} {
  return {
    [MZONE]: {
      me: genPlaces(7),
      op: genPlaces(7),
    },
    [SZONE]: {
      me: genPlaces(8),
      op: genPlaces(8),
    },
    [HAND]: {
      me: genPlaces(100), // 给100个占位
      op: genPlaces(100),
    },
    [GRAVE]: {
      me: genPlaces(100),
      op: genPlaces(100),
    },
    [REMOVED]: {
      me: genPlaces(100),
      op: genPlaces(100),
    },
    [EXTRA]: {
      me: genPlaces(100),
      op: genPlaces(100),
    },
  };
}

interface PlaceDirtyState {
  tracked: boolean;
  fullScan: boolean;
  slots: Set<string>;
}

function resetBlockInPlace(block: BlockState | undefined): void {
  if (!block) return;
  if (block.interactivity !== undefined) block.interactivity = undefined;
  if (block.disabled) block.disabled = false;
  if (block.chainIndex.length > 0) block.chainIndex.length = 0;
}

export class PlaceStore implements NeosStore {
  cancelPlacement?: (initiator?: DuelActionInitiator) => boolean;
  selectPlaceRequiredCount = 1;
  selectPlaceResponses: {
    controller: number;
    zone: ygopro.CardZone;
    sequence: number;
  }[] = [];

  inner: {
    [zone: number]: {
      me: BlockState[];
      op: BlockState[];
    };
  } = createInitialInner();

  // 记录被改写过的脏槽位，避免 reset 重建 830 个 Valtio Proxy 槽位。
  private readonly dirtyState = ref<PlaceDirtyState>({
    tracked: false,
    fullScan: false,
    slots: new Set<string>(),
  });

  of(
    context: Context,
    location: {
      zone: ygopro.CardZone;
      controller: number;
      sequence: number;
    },
  ): BlockState | undefined {
    return this.inner[location.zone]?.[
      context.matStore.isMe(location.controller) ? "me" : "op"
    ]?.[location.sequence];
  }
  clearAllInteractivity() {
    for (const who of PLACE_SIDES) {
      for (const where of [MZONE, SZONE] as const) {
        const blocks = this.inner[where][who];
        for (let i = 0; i < blocks.length; i++) {
          if (blocks[i].interactivity !== undefined) {
            blocks[i].interactivity = undefined;
          }
        }
      }
    }
  }
  startPlaceSelection(requiredCount: number) {
    this.cancelPlacement = undefined;
    this.selectPlaceRequiredCount = Math.max(requiredCount, 1);
    this.selectPlaceResponses = [];
  }
  /** 提取稀疏非默认槽位（仅包含禁用格或携带连锁序号的格子），供录像 Checkpoint 紧凑快照使用。 */
  snapshotNonDefaultSlots(): SparsePlaceSlot[] {
    const result: SparsePlaceSlot[] = [];
    const { tracked, fullScan, slots } = this.dirtyState;
    if (tracked && !fullScan) {
      for (const key of slots) {
        const [zoneStr, sideStr, seqStr] = key.split(":");
        const zone = Number(zoneStr);
        const side = sideStr as "me" | "op";
        const sequence = Number(seqStr);
        const block = this.inner[zone]?.[side]?.[sequence];
        if (!block || (!block.disabled && block.chainIndex.length === 0)) {
          continue;
        }
        result.push({
          zone,
          side,
          sequence,
          disabled: block.disabled,
          chainIndex: [...block.chainIndex],
        });
      }
      if (result.length > 1) {
        // 保持与全量扫描严格一致的区域/阵营/序号确定性顺序，杜绝因槽位写入顺序不同造成快照漂移。
        result.sort(
          (a, b) =>
            (PLACE_ZONE_ORDER[a.zone] ?? a.zone) -
              (PLACE_ZONE_ORDER[b.zone] ?? b.zone) ||
            (a.side === b.side ? 0 : a.side === "me" ? -1 : 1) ||
            a.sequence - b.sequence,
        );
      }
      return result;
    }
    for (const [zone, count] of PLACE_ZONE_SIZES) {
      const sides = this.inner[zone];
      if (!sides) continue;
      for (const side of PLACE_SIDES) {
        const blocks = sides[side];
        if (!blocks) continue;
        const len = Math.min(blocks.length, count);
        for (let sequence = 0; sequence < len; sequence++) {
          const block = blocks[sequence];
          if (!block || (!block.disabled && block.chainIndex.length === 0)) {
            continue;
          }
          result.push({
            zone,
            side,
            sequence,
            disabled: block.disabled,
            chainIndex: [...block.chainIndex],
          });
        }
      }
    }
    return result;
  }
  /** 仅对脏或非默认槽位原地清零重置，避免 cloneDeep 重建 830 个代理对象。 */
  reset(): void {
    const { tracked, fullScan, slots } = this.dirtyState;
    if (tracked && !fullScan) {
      for (const key of slots) {
        const [zoneStr, sideStr, seqStr] = key.split(":");
        const block =
          this.inner[Number(zoneStr)]?.[sideStr as "me" | "op"]?.[
            Number(seqStr)
          ];
        resetBlockInPlace(block);
      }
      slots.clear();
    } else {
      for (const [zone, count] of PLACE_ZONE_SIZES) {
        let sides = this.inner[zone];
        if (!sides) {
          sides = { me: genPlaces(count), op: genPlaces(count) };
          this.inner[zone] = sides;
          continue;
        }
        for (const side of PLACE_SIDES) {
          const blocks = sides[side];
          if (!blocks || blocks.length !== count) {
            sides[side] = genPlaces(count);
            continue;
          }
          for (let i = 0; i < count; i++) {
            resetBlockInPlace(blocks[i]);
          }
        }
      }
      slots.clear();
      this.dirtyState.fullScan = false;
    }
    this.startPlaceSelection(1);
  }
}

/** 为代理后的 PlaceStore 绑定同步脏槽位追踪，使 reset 与稀疏快照保持 O(脏槽位数) 复杂度。 */
export function attachPlaceStoreDirtyTracking(store: PlaceStore): () => void {
  const target = store as unknown as { dirtyState: PlaceDirtyState };
  target.dirtyState.tracked = true;
  target.dirtyState.fullScan = false;
  target.dirtyState.slots.clear();
  return subscribe(
    store,
    (ops) => {
      for (let i = 0; i < ops.length; i++) {
        const path = ops[i][1];
        if (path[0] !== "inner") continue;
        if (path.length >= 4) {
          target.dirtyState.slots.add(
            `${String(path[1])}:${String(path[2])}:${String(path[3])}`,
          );
        } else {
          target.dirtyState.fullScan = true;
        }
      }
    },
    true,
  );
}

export const placeStore = proxy(new PlaceStore());
attachPlaceStoreDirtyTracking(placeStore);
