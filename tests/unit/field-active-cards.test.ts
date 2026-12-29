import assert from "node:assert/strict";
import test from "node:test";

import {
  activeFieldCards,
  indexFieldRelations,
} from "../../src/ui/Duel/PlayMat/fieldActiveCards.ts";

test("unrelated hand cards share the same active relation set before and after inspecting a relation", () => {
  const index = indexFieldRelations([
    { source: { uuid: "equip" }, target: { uuid: "monster" } },
  ]);
  const idle = activeFieldCards(index, null);
  assert.equal(idle.size, 0);
  assert.strictEqual(activeFieldCards(index, "hand-a"), idle);
  assert.deepEqual(
    activeFieldCards(index, "monster"),
    new Set(["equip", "monster"]),
  );
  assert.strictEqual(activeFieldCards(index, "hand-b"), idle);
  assert.strictEqual(activeFieldCards(indexFieldRelations([]), null), idle);
});
