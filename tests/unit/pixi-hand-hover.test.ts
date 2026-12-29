import assert from "node:assert/strict";
import test from "node:test";

import { HandHoverMotion } from "../../src/ui/Duel/PlayMat/PixiStage/handHoverMotion.ts";

test("hand hover follows elapsed time and stops exactly at 9px and 0px", () => {
  const at120Hz = new HandHoverMotion();
  const at60Hz = new HandHoverMotion();
  const lift = (motion: HandHoverMotion, frameMs: number) => {
    motion.setLifted(true, 0);
    for (let frame = 1; frame * frameMs <= 100.01; frame++) {
      motion.step(frame * frameMs, 50);
    }
    assert.ok(motion.moving);
    assert.ok(motion.offset > 8 && motion.offset < 9);
  };

  lift(at120Hz, 1000 / 120);
  lift(at60Hz, 1000 / 60);
  assert.ok(Math.abs(at120Hz.offset - at60Hz.offset) < 0.00001);

  const settle = (motion: HandHoverMotion, frameMs: number, start: number) => {
    let now = start;
    for (let frame = 0; frame < 30 && motion.moving; frame++) {
      now += frameMs;
      assert.equal(motion.step(now, 50), true);
    }
    assert.equal(motion.moving, false);
    assert.equal(motion.step(now + frameMs, 50), false);
    return now;
  };

  for (const [motion, frameMs] of [
    [at120Hz, 1000 / 120],
    [at60Hz, 1000 / 60],
  ] as const) {
    const liftedAt = settle(motion, frameMs, 100);
    assert.equal(motion.offset, 9);
    motion.setLifted(false, liftedAt);
    settle(motion, frameMs, liftedAt);
    assert.equal(motion.offset, 0);
  }
});
