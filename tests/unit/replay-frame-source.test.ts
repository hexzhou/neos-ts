import assert from "node:assert/strict";
import test from "node:test";

import { createReplayFrameSource } from "../../src/ui/Duel/PlayMat/PixiStage/replayFrameSource.ts";

test("a seek keeps the presented board until render confirmation can begin", () => {
  const before = { index: 19, life: 6800, direction: 0 };
  let live = before;
  let restoring = false;
  const changes = new Set<() => void>();
  const source = createReplayFrameSource({
    read: () => live,
    isRestoring: () => restoring,
    watch: (listener) => {
      changes.add(listener);
      return () => {
        changes.delete(listener);
      };
    },
  });
  const presented: (typeof live)[] = [];
  const off = source.subscribe(() => presented.push(source.getSnapshot()));
  const notify = () => changes.forEach((listener) => listener());

  restoring = true;
  live = { index: 0, life: 8000, direction: 1 };
  notify();
  live = { index: 12, life: 7700, direction: 1 };
  notify();
  assert.strictEqual(source.getSnapshot(), before);
  assert.deepEqual(presented, []);

  const target = live;
  restoring = false;
  notify();
  notify();
  assert.deepEqual(presented, [target]);

  live = { ...target, index: 13 };
  notify();
  assert.deepEqual(presented, [target, live]);
  off();
  assert.equal(changes.size, 0);
});
