import assert from "node:assert/strict";
import test from "node:test";

import { StaticLayerCache } from "../../src/ui/Duel/PlayMat/PixiStage/staticLayerCache.ts";

test("the board grid and pile thickness rebuild only for their own geometry changes", () => {
  const grid = new StaticLayerCache();
  const piles = new StaticLayerCache();
  const viewport = { width: 1280, height: 720, scale: 1 };
  const zones = new Uint8Array([0, 0, 0]);
  const counts = new Uint16Array([40, 15, 0, 0, 40, 15, 0, 0]);

  assert.equal(grid.changed(viewport, 0, zones), true);
  assert.equal(piles.changed(viewport, 0, counts), true);
  for (let frame = 0; frame < 120; frame++) {
    assert.equal(grid.changed(viewport, 0, zones), false);
    assert.equal(piles.changed(viewport, 0, counts), false);
  }

  zones[1] = 1;
  assert.equal(grid.changed(viewport, 0, zones), true);
  assert.equal(piles.changed(viewport, 0, counts), false);
  counts[0] = 39;
  assert.equal(grid.changed(viewport, 0, zones), false);
  assert.equal(piles.changed(viewport, 0, counts), true);

  assert.equal(grid.changed({ ...viewport }, 0, zones), false);
  assert.equal(piles.changed({ ...viewport }, 0, counts), false);
  const resized = { ...viewport, scale: 0.8 };
  assert.equal(grid.changed(resized, 0, zones), true);
  assert.equal(piles.changed(resized, 0, counts), true);
  assert.equal(grid.changed(resized, 1, zones), true);
  assert.equal(piles.changed(resized, 1, counts), true);
});
