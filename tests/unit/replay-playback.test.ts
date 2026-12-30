import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { proxy, subscribe } from "valtio";

import { registerPresentationSettlement } from "../../src/infra/presentationSettlement.ts";
import {
  ReplayAdvanceFlag,
  type ReplayCheckpointHooks,
  ReplayPlayback,
  type ReplayPlaybackState,
} from "../../src/stores/replayPlayback.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await tick();
  }
  assert.fail("回放状态未按预期完成转换");
}

function fixture(
  t: TestContext,
  messages = ["start", "new_turn", "draw"],
  cancelPresentation?: () => void,
  hooks?: ReplayCheckpointHooks,
) {
  const state = proxy<ReplayPlaybackState>({
    isReplay: false,
    paused: false,
    waiting: false,
    currentIndex: -1,
    total: 0,
    seeking: false,
    rebuilding: false,
    renderPending: false,
    ended: false,
    speed: 1,
    swapped: false,
    revision: 0,
    keyframes: [],
    turns: [],
  });
  const presentation = { seeking: false, speed: 1, settling: false };
  const playback = new ReplayPlayback(
    state,
    presentation,
    tick,
    cancelPresentation,
  );
  playback.begin();
  playback.setTimeline(messages);
  const events: string[] = [];
  const board: number[] = [];
  const session = playback.open(
    messages.length,
    () => {
      events.push("reset");
      board.splice(0);
    },
    hooks,
  );
  t.after(() => session.close());
  const execute = (handler = async (_index: number) => {}) =>
    session.execute(async (index) => {
      await playback.handleMessage(
        messages[index],
        async () => {
          events.push(`message:${index}`);
          board.push(index);
          await handler(index);
        },
        session.isClosed,
      );
    });
  return { state, presentation, playback, session, execute, board, events };
}

test("stable replay view flips synchronously without retiring the waiting message", async (t) => {
  let flips = 0;
  const f = fixture(t, ["start", "new_turn", "draw"], undefined, {
    flipView: () => {
      flips++;
      return true;
    },
  });
  const running = f.execute(async (index) => {
    if (index === 1) f.playback.pause();
  });
  await until(() => f.state.waiting);
  const swap = f.playback.swapView();
  assert.equal(f.state.renderPending, false);
  assert.equal(f.state.seeking, false);
  assert.equal(f.state.currentIndex, 1);
  assert.equal(f.state.swapped, true);
  assert.equal(f.state.rebuilding, false);
  assert.deepEqual(f.events, ["message:0", "message:1"]);
  assert.equal(flips, 1);
  assert.equal(await swap, true);
  f.playback.advance(ReplayAdvanceFlag.DRAW);
  await until(() => f.state.ended);
  assert.deepEqual(f.board, [0, 1, 2]);
  f.session.close();
  await running;
});

test("user pause finishes the in-flight presentation without skipping its protocol continuation", async (t) => {
  const f = fixture(t, ["start", "new_turn"]);
  const animation = deferred();
  let applied = false;
  const unsubscribe = registerPresentationSettlement(animation.resolve);
  t.after(unsubscribe);
  const running = f.execute(async (index) => {
    if (index === 0) {
      await animation.promise;
      applied = true;
    }
  });
  await until(() => f.state.currentIndex === 0);
  const revision = f.state.revision;
  f.playback.pause();
  assert.equal(f.presentation.settling, true);
  await until(() => f.state.waiting);
  assert.equal(applied, true);
  assert.equal(f.state.revision, revision);
  assert.deepEqual(f.board, [0]);
  f.playback.advance(ReplayAdvanceFlag.NEW_TURN);
  await until(() => f.state.ended);
  assert.equal(f.presentation.settling, false);
  assert.deepEqual(f.board, [0, 1]);
  f.session.close();
  await running;
});

test("seeking cancels an active presentation before rebuilding and keeps battle keyframes", async (t) => {
  let cancel = () => {};
  const f = fixture(t, ["start", "attack", "battle", "update_hp"], () =>
    cancel(),
  );
  assert.deepEqual([...f.state.keyframes], [0, 1, 2, 3]);
  let cancelled = false;
  const running = f.execute(async (index) => {
    if (index === 1 && !f.presentation.seeking)
      await new Promise<void>((resolve) => {
        cancel = () => {
          cancelled = true;
          resolve();
        };
      });
  });
  await until(() => f.board.includes(1));
  const seek = f.playback.seek(0);
  assert.equal(cancelled, true);
  await until(() => f.state.renderPending);
  f.playback.finishRender(f.state.revision);
  assert.equal(await seek, true);
  assert.deepEqual(f.board, [0]);
  f.session.close();
  await running;
});

test("单步更新包合批，动作前发布，正常播放保留每包间隔", async (t) => {
  const packets = ["update_data", "hint", "time_limit", "draw", "update_data"];
  const f = fixture(t, packets);
  const calls = t.mock.method(
    f.playback as unknown as { delay: (ms: number) => Promise<void> },
    "delay",
    async (_ms: number) => {},
  );
  f.playback.pause();
  const observed: boolean[] = [];
  const running = f.execute(async () => {
    observed.push(!!f.state.batching);
  });
  await until(() => f.state.waiting);
  f.playback.advance(ReplayAdvanceFlag.DRAW);
  await until(() => f.state.waiting && f.state.currentIndex === 3);
  assert.deepEqual(observed, [true, true, true, false]);
  assert.equal(calls.mock.callCount(), 0);
  f.playback.resume();
  await until(() => f.state.ended);
  assert.equal(f.state.batching, false);
  assert.deepEqual(f.board, [0, 1, 2, 3, 4]);
  f.session.close();
  await running;
  const normal = fixture(t, ["hint", "update_data", "draw"]);
  const times = t.mock.method(
    normal.playback as unknown as { delay: (ms: number) => Promise<void> },
    "delay",
    async (_ms: number) => {},
  );
  const auto = normal.execute();
  await until(() => normal.state.ended);
  assert.deepEqual(
    times.mock.calls.map((call) => call.arguments[0]),
    [10, 10, 10],
  );
  normal.session.close();
  await auto;
});

test("paused advancement executes through the requested key message and then waits", async (t) => {
  const { playback, state, execute, board, session } = fixture(t, [
    "start",
    "update_data",
    "shuffle_deck",
    "update_data",
    "draw",
  ]);
  playback.pause();
  const running = execute();
  await until(() => state.waiting);
  assert.equal(state.currentIndex, -1);
  playback.advance(ReplayAdvanceFlag.DECK);
  await until(() => state.currentIndex === 2 && state.waiting);
  assert.deepEqual(board, [0, 1, 2]);
  playback.advance();
  await until(() => state.ended);
  assert.deepEqual(board, [0, 1, 2, 3, 4]);
  assert.equal(state.paused, true);
  session.close();
  await running;
});

test("seeking waits for the active handler, rebuilds inclusively, and finishes after rendering", async (t) => {
  const { playback, state, execute, board, events, presentation, session } =
    fixture(t);
  const animation = deferred();
  t.after(animation.resolve);
  playback.pause();
  playback.setSpeed(1.5);
  state.swapped = true;
  const observed: number[] = [];
  const unsubscribe = subscribe(
    state,
    () => observed.push(state.currentIndex),
    true,
  );
  t.after(unsubscribe);
  const running = execute((index) =>
    index === 1 ? animation.promise : Promise.resolve(),
  );
  await until(() => state.waiting);
  playback.advance(ReplayAdvanceFlag.NEW_TURN);
  await until(() => state.currentIndex === 1);
  const oldRevision = state.revision;
  const seeking = playback.previous();
  let settled = false;
  void seeking.then(() => {
    settled = true;
  });
  assert.equal(await playback.seek(2), false);
  await tick();
  assert.equal(events.includes("reset"), false);
  assert.equal(settled, false);
  animation.resolve();
  await until(() => state.renderPending);
  assert.deepEqual(board, [0]);
  assert.equal(state.seeking, true);
  playback.finishRender(oldRevision);
  await tick();
  assert.equal(settled, false);
  playback.finishRender(state.revision);
  assert.equal(await seeking, true);
  assert.equal(state.currentIndex, 0);
  assert.equal(state.speed, 1.5);
  assert.equal(state.swapped, true);
  assert.equal(presentation.seeking, false);
  assert.ok(observed.includes(1));
  session.close();
  await running;
});

test("closing releases a paused message without executing its handler", async (t) => {
  const { playback, state, execute, board, session } = fixture(t);
  playback.pause();
  const running = execute();
  await until(() => state.waiting);
  session.close();
  await running;
  assert.deepEqual(board, []);
  assert.equal(state.waiting, false);
});

test("closing during render confirmation cancels both the seek and execution wait", async (t) => {
  const { playback, state, execute, session, presentation } = fixture(t);
  const seeking = playback.seek(1);
  const running = execute();
  await until(() => state.renderPending);
  session.close();
  assert.equal(await seeking, false);
  await running;
  assert.equal(state.renderPending, false);
  assert.equal(state.seeking, false);
  assert.equal(presentation.seeking, false);
});

test("EOF preserves the board and still allows rewinding and continuing", async (t) => {
  const { playback, state, execute, board, session } = fixture(t);
  const running = execute();
  await until(() => state.ended);
  assert.deepEqual(board, [0, 1, 2]);
  const seeking = playback.previous();
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await seeking, true);
  assert.deepEqual(board, [0, 1]);
  assert.equal(state.ended, false);
  playback.resume();
  await until(() => state.ended);
  assert.deepEqual(board, [0, 1, 2]);
  session.close();
  await running;
});

test("closing an old input session and its render acknowledgement cannot cancel a newer seek", async (t) => {
  const { playback, state, execute, session } = fixture(t);
  const first = playback.seek(1);
  const oldExecution = execute();
  await until(() => state.renderPending);
  const oldRevision = state.revision;
  playback.begin();
  assert.equal(await first, false);
  await oldExecution;
  const fresh = playback.open(2, () => {});
  t.after(() => fresh.close());
  const second = playback.seek(0);
  const freshExecution = fresh.execute(async (index) => {
    await playback.handleMessage(
      index === 0 ? "start" : "draw",
      async () => {},
      fresh.isClosed,
    );
  });
  await until(() => state.renderPending);
  const currentRevision = state.revision;
  session.close();
  playback.finishRender(oldRevision);
  await tick();
  assert.equal(state.revision, currentRevision);
  assert.equal(state.renderPending, true);
  playback.finishRender(currentRevision);
  assert.equal(await second, true);
  fresh.close();
  await freshExecution;
});

test("a handler failure releases the pending seek and closes its input session", async (t) => {
  const { playback, state, execute, session } = fixture(t);
  const seeking = playback.seek(0);
  const running = execute(async () => {
    throw new Error("handler failed");
  });
  await assert.rejects(running, /handler failed/);
  assert.equal(await seeking, false);
  assert.equal(session.isClosed(), true);
  assert.equal(state.seeking, false);
});

test("restart and turn navigation clamp targets while preserving playback speed", async (t) => {
  const { playback, state, execute, board, session } = fixture(t);
  playback.setSpeed(2);
  const running = execute();
  await until(() => state.ended);
  const restarted = playback.restart();
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await restarted, true);
  assert.deepEqual(board, [0]);
  const nextTurn = playback.nextTurn();
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await nextTurn, true);
  assert.equal(state.currentIndex, 1);
  const last = playback.seek(999);
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await last, true);
  assert.deepEqual(board, [0, 1, 2]);
  assert.equal(state.speed, 2);
  session.close();
  await running;
});

test("diagnostic sampling dispatches once and waits for every requested board to render", async (t) => {
  const { state, board, playback, execute, session, events } = fixture(t);
  const snapshots: number[][] = [];
  const inspection = playback.seek(2, {
    records: new Set([0, 2]),
    afterRender: async () => {
      snapshots.push([...board]);
    },
  });
  const running = execute();
  await until(() => state.renderPending);
  const first = state.revision;
  playback.finishRender(first);
  await until(() => state.renderPending && state.revision !== first);
  playback.finishRender(first);
  assert.equal(state.renderPending, true);
  playback.finishRender(state.revision);
  assert.equal(await inspection, true);
  assert.deepEqual(snapshots, [[0], [0, 1, 2]]);
  assert.equal(events.filter((event) => event === "reset").length, 1);
  session.close();
  await running;
});
