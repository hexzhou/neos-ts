import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CardSelectionProcess,
  type SelectionResponse,
} from "../../src/stores/cardSelectionProcess.ts";
import type { CardSelectionRequest } from "../../src/stores/cardSelectionTypes.ts";

interface Card {
  code: number;
  response: number;
  selected?: boolean;
  level1?: number;
  level2?: number;
  tributeValue?: number;
}
const cards: Card[] = [0, 1, 2].map((response) => ({ code: 42, response }));
function request(overrides: Partial<CardSelectionRequest<Card>> = {}) {
  return {
    selectionKind: "count" as const,
    min: 1,
    max: 2,
    single: false,
    totalLevels: 0,
    overflow: false,
    cancelable: true,
    selectables: cards,
    mustSelects: [],
    ...overrides,
  };
}

test("same-name candidates remain distinct and a response is sent once", async () => {
  const selection = new CardSelectionProcess<Card>();
  const sent: SelectionResponse[] = [];
  const completed = selection.open(request({ min: 2 }), (result) => {
    if (result.response) sent.push(result.response);
  });
  selection.toggle(0);
  assert.equal(selection.state.valid, false);
  selection.submit();
  assert.equal(selection.state.active, true);
  selection.toggle(1);
  assert.equal(selection.canChoose(2), false);
  const controls = selection.controls(selection.state.id);
  assert.equal(controls.toggle(2), false);
  assert.equal(controls.answer(2, "agent"), false);
  assert.deepEqual([...selection.state.selected], [0, 1]);
  selection.submit();
  selection.submit();
  selection.quickSubmit(2);
  assert.deepEqual(
    (await completed).map((card) => card.response),
    [0, 1],
  );
  assert.deepEqual(sent, [{ kind: "multiple", values: [0, 1] }]);
  assert.equal(selection.state.active, false);
});

test("a legal partial selection stays editable until explicitly submitted", async () => {
  const selection = new CardSelectionProcess<Card>();
  const sent: SelectionResponse[] = [];
  const completed = selection.open(request(), ({ response }) => {
    if (response) sent.push(response);
  });
  const controls = selection.controls(selection.state.id);
  controls.toggle(1);
  assert.equal(selection.state.valid, true);
  controls.quick(1);
  assert.deepEqual(sent, []);
  controls.toggle(0);
  assert.equal(selection.state.valid, true);
  controls.toggle(2);
  assert.equal(selection.state.valid, false);
  controls.submit();
  assert.deepEqual(sent, []);
  controls.toggle(2);
  controls.toggle(1);
  controls.submit();
  assert.deepEqual(await completed, [cards[0]]);
  assert.deepEqual(sent, [{ kind: "multiple", values: [0] }]);
});

test("single-choice replacement and quick submission share the same validity", async () => {
  const selection = new CardSelectionProcess<Card>();
  const completed = selection.open(request({ max: 1 }));
  selection.toggle(0);
  selection.toggle(1);
  assert.deepEqual([...selection.state.selected], [1]);
  selection.quickSubmit(2);
  assert.equal((await completed)[0].response, 2);
});

test("count requests respect a full set, permit deselection and clear membership on replacement", () => {
  const selection = new CardSelectionProcess<Card>();
  const selectables = Array.from({ length: 600 }, (_, response) => ({
    code: 42,
    response,
  }));
  void selection.open(request({ min: 2, max: 2, selectables }));
  selection.toggle(499);
  assert.equal(selection.canChoose(500), true);
  selection.toggle(500);
  assert.equal(selection.canChoose(2), false);
  assert.equal(selection.canChoose(499), true);
  selection.toggle(499);
  assert.equal(selection.canChoose(2), true);
  void selection.open(request({ min: 4, max: 4 }));
  assert.equal(selection.canChoose(0), false);
  selection.reset();
});

test("tribute contributions and mandatory mixed-level sums are checked at submission", async () => {
  const selection = new CardSelectionProcess<Card>();
  const contribution = selection.open(
    request({
      selectionKind: "tribute",
      min: 2,
      selectables: [{ code: 42, response: 4, tributeValue: 2 }],
    }),
  );
  selection.toggle(0);
  assert.equal(selection.state.valid, true);
  selection.submit();
  assert.equal((await contribution)[0].response, 4);

  let sent: SelectionResponse | undefined;
  const sum = selection.open(
    request({
      selectionKind: "sum",
      min: 1,
      max: 1,
      totalLevels: 6,
      mustSelects: [{ code: 42, response: 9, level1: 2 }],
      selectables: [{ code: 42, response: 5, level1: 3, level2: 4 }],
    }),
    (result) => {
      sent = result.response;
    },
  );
  selection.toggle(0);
  assert.equal(selection.state.valid, true);
  selection.submit();
  await sum;
  assert.deepEqual(sent, { kind: "multiple", values: [9, 5] });
});

test("incremental selection submits only the clicked card, including deselection", async () => {
  const selection = new CardSelectionProcess<Card>();
  let sent: SelectionResponse | undefined;
  const completed = selection.open(
    request({
      single: true,
      min: 3,
      max: 3,
      selectables: [cards[0], { ...cards[1], selected: true }],
    }),
    (result) => {
      sent = result.response;
    },
  );
  selection.toggle(1);
  assert.equal(selection.state.valid, true);
  selection.submit();
  assert.deepEqual(
    (await completed).map((card) => card.response),
    [1],
  );
  assert.deepEqual(sent, { kind: "multiple", values: [1] });
});

test("a new request releases the previous wait without sending a response", async () => {
  const selection = new CardSelectionProcess<Card>();
  const sent: SelectionResponse[] = [];
  const old = selection.open(request(), (result) => {
    if (result.response) sent.push(result.response);
  });
  selection.toggle(0);
  const current = selection.open(request({ max: 1 }));
  assert.deepEqual(await old, []);
  assert.deepEqual([...selection.state.selected], []);
  assert.deepEqual(sent, []);
  selection.quickSubmit(1);
  assert.equal((await current)[0].response, 1);
});

test("cancel and finish respect the request flags and reset sends nothing", async () => {
  const selection = new CardSelectionProcess<Card>();
  const sent: SelectionResponse[] = [];
  const completed = selection.open(
    request({ cancelable: false, finishable: true }),
    (result) => {
      if (result.response) sent.push(result.response);
    },
  );
  selection.cancel();
  assert.equal(selection.state.active, true);
  selection.finishSelection();
  await completed;
  assert.deepEqual(sent, [{ kind: "single", value: -1 }]);
  const abandoned = selection.open(request(), (result) => {
    if (result.response) sent.push(result.response);
  });
  selection.toggle(0);
  selection.reset();
  selection.cancel();
  assert.deepEqual(await abandoned, []);
  assert.equal(sent.length, 1);
});

test("chain selection preserves the single-value protocol response", async () => {
  const selection = new CardSelectionProcess<Card>();
  let sent: SelectionResponse | undefined;
  const completed = selection.open(
    request({ isChain: true, max: 1 }),
    (result) => {
      sent = result.response;
    },
  );
  selection.quickSubmit(1);
  await completed;
  assert.deepEqual(sent, { kind: "single", value: 1 });
});

// 对照枚举检验精确合计的位运算边界、必选卡与同一张卡的两种贡献值。
test("exact sums match an exhaustive choice at the bitset boundary", async () => {
  const { validSelection, canCompleteSelection } = await import(
    "../../src/stores/selectionRules.ts"
  );
  const cards = [
    { level1: 0, level2: 5 },
    { level1: 2, level2: 11 },
    { level1: 17, level2: 28 },
  ];
  const mandatory = [{ level1: 1, level2: 3 }];
  for (const target of [1, 5, 18, 29, 30, 31, 32, 35]) {
    const rules = {
      selectionKind: "sum" as const,
      min: 1,
      max: 2,
      totalLevels: target,
      overflow: false,
      single: false,
    };
    const possible = (chosen: typeof cards) => {
      let sums = [0];
      for (const card of [...mandatory, ...chosen])
        sums = sums.flatMap((n) => [n + card.level1, n + card.level2]);
      return chosen.length >= 1 && chosen.length <= 2 && sums.includes(target);
    };
    for (let bits = 0; bits < 8; bits++) {
      const selected = cards.filter((_, i) => bits & (1 << i));
      const remaining = cards.filter((_, i) => !(bits & (1 << i)));
      assert.equal(
        validSelection(selected, mandatory, rules),
        possible(selected),
      );
      assert.equal(
        canCompleteSelection(selected, remaining, mandatory, rules),
        Array.from({ length: 1 << remaining.length }, (_, m) =>
          possible([...selected, ...remaining.filter((_, i) => m & (1 << i))]),
        ).some(Boolean),
      );
    }
  }
});

test("selection initiator belongs to the individual input, including chain cancellation", async () => {
  const inputs: string[] = [];
  const selection = new CardSelectionProcess<Card>(
    (kind, initiator, stage = "submit") => {
      inputs.push([kind, stage, initiator].join(" "));
    },
  );
  const pending = selection.open(
    request({ max: 1, isChain: true }),
    (result) => {
      assert.equal(result.initiator, "agent");
      assert.deepEqual(result.response, { kind: "single", value: -1 });
    },
  );
  selection.toggle(0, null);
  selection.toggle(1);
  selection.cancel("agent");
  await pending;
  const stale = selection.open(request(), (result) => {
    assert.equal(result.initiator, undefined);
  });
  selection.reset();
  await stale;
  const retry = selection.open(request({ max: 1 }), () => false);
  assert.equal(selection.quickSubmit(0, "agent"), false);
  selection.reset();
  await retry;
  assert.deepEqual(inputs, ["chain edit human", "chain submit agent"]);
});
