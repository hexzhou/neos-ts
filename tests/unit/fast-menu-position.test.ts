import assert from "node:assert/strict";
import { test } from "node:test";

import { locateFastMenu } from "../../src/ui/controls/fastMenuPosition.ts";

test("action menu preserves fractional trigger centers and falls below the top edge", () => {
  const viewport = { left: 18, top: 8, right: 355, bottom: 280 };
  const hand = { left: 164.25, top: 200.5, right: 216.875, bottom: 278 };
  const above = locateFastMenu(hand, 108.5, 64, viewport);
  assert.equal(above.left + 108.5 / 2, (hand.left + hand.right) / 2);
  assert.equal(above.top + 64, hand.top - 6);
  assert.equal(above.above, true);

  const edge = locateFastMenu(
    { left: 318, top: 18, right: 342, bottom: 49 },
    100,
    70,
    viewport,
  );
  assert.equal(edge.above, false);
  assert.equal(edge.left + 100, viewport.right);
  assert.equal(edge.top, 55);
});
