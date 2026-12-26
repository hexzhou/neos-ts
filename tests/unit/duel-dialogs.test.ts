import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";

import { DuelChoice } from "../../src/stores/duelChoice.ts";
import * as duelDialogsModule from "../../src/stores/duelDialogs.ts";
import {
  registerDuelDialogReset,
  resetDuelDialogs,
} from "../../src/stores/duelDialogs.ts";
import { openDeclaration } from "../../src/stores/duelPrompts.ts";
import * as endModalModule from "../../src/stores/endModalStore.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    loader: "ts",
    contents: `
      export {
        advanceSpectatorResult as busAdvanceSpectatorResult,
        displayEndModal as busDisplayEndModal,
      } from "@/infra/duelPresentationBus";
      export {
        attachPlaceStoreDirtyTracking,
        PlaceStore,
        placeStore,
      } from "@/stores/placeStore";
    `,
    resolveDir: repoRoot,
  },
  tsconfig: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  plugins: [
    {
      name: "share-end-modal-store",
      setup(b) {
        b.onResolve({ filter: /^@\/stores\/endModalStore$/ }, () => ({
          path: "@shared/endModalStore",
          external: true,
        }));
        b.onResolve({ filter: /duelDialogs(\.ts)?$/ }, () => ({
          path: "@shared/duelDialogs",
          external: true,
        }));
        b.onResolve({ filter: /^@\/api$/ }, () => ({
          path: "stub-api",
          namespace: "external-share",
        }));
        b.onLoad({ filter: /^stub-api$/, namespace: "external-share" }, () => ({
          contents: `export { ygopro } from "@/api/ocgcore/protocol";`,
          resolveDir: repoRoot,
          loader: "ts",
        }));
      },
    },
  ],
});

const bundledMod = { exports: {} as Record<string, unknown> };
compileFunction(outputFiles[0].text, ["module", "require"])(
  bundledMod,
  (id: string) => {
    if (id === "@shared/endModalStore") return endModalModule;
    if (id === "@shared/duelDialogs") return duelDialogsModule;
    throw new Error(`Unexpected external import: ${id}`);
  },
);

const {
  busAdvanceSpectatorResult,
  busDisplayEndModal,
  attachPlaceStoreDirtyTracking,
  PlaceStore,
  placeStore,
} = bundledMod.exports as {
  busAdvanceSpectatorResult: typeof endModalModule.advanceSpectatorResult;
  busDisplayEndModal: typeof endModalModule.displayEndModal;
  attachPlaceStoreDirtyTracking: typeof import("../../src/stores/placeStore.ts").attachPlaceStoreDirtyTracking;
  PlaceStore: typeof import("../../src/stores/placeStore.ts").PlaceStore;
  placeStore: typeof import("../../src/stores/placeStore.ts").placeStore;
};

test("result receipt retires prompts without interrupting presentation", (t) => {
  const resets: string[] = [];
  for (const [name, preserve] of [
    ["prompt", false],
    ["attack", "presentation"],
    ["result", true],
  ] as const) {
    const remove = registerDuelDialogReset(() => resets.push(name), preserve);
    t.after(() => {
      remove();
    });
  }
  resetDuelDialogs("result");
  assert.deepEqual(resets.splice(0), ["prompt"]);
  resetDuelDialogs(true);
  assert.deepEqual(resets.splice(0), ["prompt", "attack"]);
  resetDuelDialogs();
  assert.deepEqual(resets, ["prompt", "attack", "result"]);
});

test("duelPresentationBus binds real endModalStore handlers by default so early MSG_WIN never drops result modal", async (t) => {
  const { closeEndModal, endModalStore } = endModalModule;
  t.after(() => resetDuelDialogs());

  assert.equal(endModalStore.isOpen, false);

  // EndModal UI 组件尚未加载挂载前，直接通过演出总线触发 displayEndModal：
  let settled = false;
  const waiting = busDisplayEndModal(true, "胜利原因：基本分归零").then(() => {
    settled = true;
  });

  assert.equal(endModalStore.isOpen, true);
  assert.equal(endModalStore.isWin, true);
  assert.equal(endModalStore.reason, "胜利原因：基本分归零");
  await Promise.resolve();
  assert.equal(settled, false);

  // 保存录像进行中时，观战推进仅打标 spectatorAdvanced 而不强关弹窗
  endModalStore.saving = { games: 1, spectatorAdvanced: false };
  busAdvanceSpectatorResult();
  assert.equal(endModalStore.saving.spectatorAdvanced, true);
  assert.equal(endModalStore.isOpen, true);

  // 关闭弹窗后等待句柄正常完成并清理状态
  closeEndModal();
  await waiting;
  assert.equal(settled, true);
  assert.equal(endModalStore.isOpen, false);
  assert.equal(endModalStore.reason, undefined);
});

test("openDeclaration supports optional searchAsync without redundant find() calls and respects custom sync sources", async () => {
  const cards = [
    { id: 101, declarable: true },
    { id: 102, declarable: false },
    { id: 103, declarable: true },
  ];
  let findCalls = 0;
  const choice = new DuelChoice<number>(() => {});
  const asyncReq = openDeclaration(
    choice,
    {
      find: (code) => {
        findCalls += 1;
        return (
          cards.find((c) => c.id === code) ?? { id: code, declarable: false }
        );
      },
      search: () => [],
      searchAsync: async () => cards,
      legal: (card) => card.declarable,
    },
    { eligible: () => true, respond: () => true },
  );

  assert.equal(typeof asyncReq.searchAsync, "function");
  const filtered = await asyncReq.searchAsync!("青眼", true);
  assert.deepEqual(
    filtered.map((c) => c.id),
    [101, 103],
  );
  // searchAsync 直接走 allowed 单次过滤，绝不对候选卡逐张调用 find() 引发重复 fetchCard。
  assert.equal(findCalls, 0);

  // 请求关闭退役后，searchAsync 立即返回空数组
  choice.reset();
  assert.deepEqual(await asyncReq.searchAsync!("青眼", false), []);

  // 未提供 searchAsync 的自定义数据源保持 searchAsync === undefined，走同步 search 契约
  const syncReq = openDeclaration(
    new DuelChoice<number>(() => {}),
    {
      find: (code) => ({ id: code, declarable: true }),
      search: (q) => [{ id: q === "777" ? 777 : 888, declarable: true }],
      legal: (card) => card.id === 777,
    },
    { eligible: () => true, respond: () => true },
  );
  assert.equal(syncReq.searchAsync, undefined);
  assert.deepEqual(syncReq.search("777", false), [
    { id: 777, declarable: true },
  ]);
});

test("placeStore dirty tracking subscribes on root store, ignores top-level non-inner fields, and handles inner replacement", () => {
  placeStore.reset();
  const dirty = (
    placeStore as unknown as {
      dirtyState: { tracked: boolean; fullScan: boolean; slots: Set<string> };
    }
  ).dirtyState;

  assert.equal(dirty.tracked, true);
  assert.equal(dirty.fullScan, false);
  assert.equal(dirty.slots.size, 0);

  // 修改顶层非 inner 字段不应污染 fullScan 或 slots
  placeStore.startPlaceSelection(2);
  assert.equal(dirty.fullScan, false);
  assert.equal(dirty.slots.size, 0);

  // 修改具体槽位应精确记录 zone:side:sequence
  placeStore.inner[2].me[3].disabled = true;
  placeStore.inner[3].op[1].chainIndex.push(2);
  assert.equal(dirty.fullScan, false);
  assert.equal(dirty.slots.has("2:me:3"), true);
  assert.equal(dirty.slots.has("3:op:1"), true);
  assert.equal(placeStore.snapshotNonDefaultSlots().length, 2);

  placeStore.reset();
  assert.equal(placeStore.inner[2].me[3].disabled, false);
  assert.deepEqual(placeStore.inner[3].op[1].chainIndex, []);
  assert.equal(dirty.slots.size, 0);

  // 整体替换 store.inner 时根订阅依然存活，并正确触发 fullScan 兜底清理
  const freshInner = new PlaceStore().inner;
  freshInner[2].op[0].disabled = true;
  placeStore.inner = freshInner;
  assert.equal(dirty.fullScan, true);
  assert.equal(placeStore.snapshotNonDefaultSlots().length, 1);

  placeStore.reset();
  assert.equal(placeStore.inner[2].op[0].disabled, false);
  assert.equal(dirty.fullScan, false);
  // 替换后对新 inner 的增量修改依然能被根订阅精准捕获
  placeStore.inner[2].me[0].disabled = true;
  assert.equal(dirty.slots.has("2:me:0"), true);
  placeStore.reset();
  assert.equal(typeof attachPlaceStoreDirtyTracking, "function");
});
