import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { compileFunction } from "node:vm";

import { build } from "esbuild";

import {
  aiBotMetas,
  getAIPassword as getMetaPassword,
  listAIBotMetas,
} from "../../src/config/aiBotMeta.ts";
import { allowsAgent } from "../../src/container/sessionSource.ts";
import {
  createSession,
  type Projection,
} from "../../src/service/duel/agent/session.ts";
import { DeckDraft } from "../../src/stores/deckDraft.ts";

const catalog = JSON.parse(
  fs.readFileSync(
    new URL("../../src/config/aiBots.json", import.meta.url),
    "utf8",
  ),
) as typeof import("../../src/config/aiBots.json");

test("only dedicated Agent room sources can open a session", () => {
  for (const source of ["practice", "ai", "training"])
    assert.equal(allowsAgent(source), true);
  for (const source of [
    "athletic",
    "entertain",
    "private",
    "watch",
    "custom",
    "replay",
    undefined,
    "AI#practice",
    { mode: "ai" },
    ["training"],
  ])
    assert.equal(allowsAgent(source), false);
});

function setup(timeout = 5000, mode: "observe" | "play" = "play") {
  const sent: string[] = [];
  const counts = () => ({ hand: 5, deck: 35, extra: 0 });
  const prompt: Projection = {
    requestId: 1,
    prompt: "idle",
    board: {
      life: { self: 8000, opponent: 8000 },
      perspective: "second",
      turn: 2,
      phase: "MAIN1",
      actor: "self",
      seconds: { self: 10, opponent: null },
      counts: { self: counts(), opponent: counts() },
      cards: [],
      chains: [],
      events: [],
    },
    choices: [
      {
        description: "PHASE end",
        submit: () => {
          sent.push("end");
          return true;
        },
      },
    ],
  };
  let valid = true;
  const session = createSession(
    mode,
    () => (valid ? prompt : undefined),
    () => {
      valid = false;
    },
    timeout,
  );
  const { api } = session;
  session.publish();
  const initial = api.observe()!;
  const { requestId, revision, actions } = initial;
  const answer = { requestId, revision, actionId: actions[0].id };
  return {
    api,
    session,
    initial,
    prompt,
    answer,
    sent,
    disconnect: () => {
      valid = false;
    },
  };
}

test("replacement invalidates pending reads before the next publication", async () => {
  const { api, session, prompt, answer, sent, disconnect } = setup();
  const pending = api.waitForDecision(answer.requestId);
  disconnect();
  prompt.requestId++;
  session.publish();
  assert.equal(await pending, null);
  assert.equal(await api.stopped, "changed");
  assert.equal(api.observe(), null);
  assert.equal(await api.waitForDecision(), null);
  assert.equal(api.act(answer), "rejected");
  assert.deepEqual(sent, []);
});

test("detached single read without play", async () => {
  const { api, initial, prompt, answer, sent } = setup(5000, "observe");
  initial.life.self = 1;
  initial.actions[0].description = "forged";
  assert.equal(prompt.board.life.self, 8000);
  assert.equal(prompt.choices[0].description, "PHASE end");
  assert.equal(await api.waitForDecision(), null);
  assert.equal(api.observe(), null);
  assert.equal(api.act(answer), "rejected");
  assert.deepEqual(sent, []);
  api.stop();
});

test("clock ticks preserve a single submission", () => {
  const { prompt, api, answer, sent } = setup();
  prompt.board.seconds.self = 9;
  assert.equal(api.act(answer), "submitted");
  assert.equal(api.act(answer), "rejected");
  assert.deepEqual(sent, ["end"]);
  api.stop();
});

test("a stale revision or absent choice does not relinquish control", () => {
  const { api, answer, sent } = setup();
  assert.equal(api.act({ ...answer, revision: -1 }), "rejected");
  assert.equal(api.act({ ...answer, actionId: "unoffered" }), "rejected");
  assert.equal(api.act(answer), "submitted");
  assert.deepEqual(sent, ["end"]);
  api.stop();
});

test("reject queued calls past the CLI deadline", async () => {
  const { api, answer, sent } = setup();
  assert.equal(api.act(answer, Date.now() - 1), "rejected");
  assert.equal(await api.stopped, "timeout");
  assert.deepEqual(sent, []);
});

test("identical options wake a fresh request", async () => {
  const { session, api, answer, prompt, sent } = setup();
  const waiting = api.waitForDecision(1);
  prompt.requestId++;
  session.publish();
  const next = await waiting;
  assert.equal(next?.requestId, 2);
  assert.ok(next!.revision > answer.revision);
  assert.equal(api.act({ ...answer, requestId: 999 }), "rejected");
  assert.equal(api.observe()?.requestId, 2);
  assert.equal(api.act(answer), "rejected");
  assert.equal(api.observe()?.requestId, 2);
  assert.deepEqual(sent, []);
  api.stop();
});

test("continue through a non-actionable update until a decision arrives", async () => {
  const { session, api, prompt, answer } = setup();
  const pending = api.waitForDecision(1);
  const choices = prompt.choices;
  prompt.choices = [];
  prompt.requestId++;
  session.publish();
  prompt.requestId++;
  prompt.prompt = "battle";
  prompt.board.actor = "opponent";
  prompt.choices = choices;
  session.publish();
  assert.equal((await pending)?.prompt, "battle");
  assert.equal(api.act(answer), "rejected");
  assert.equal(api.observe()?.requestId, 3);
  session.stop("finished");
  assert.equal(await api.stopped, "finished");
});

for (const cause of [
  "board",
  "illegal",
  "connection",
  "stop",
  "finished",
  "timeout",
]) {
  test(`${cause} invalidates pending work and never retries`, async () => {
    const { api, prompt, answer, disconnect, sent, session } = setup(
      cause === "timeout" ? 20 : 5000,
    );
    const waiting = api.waitForDecision(1);
    if (cause === "board") prompt.board.life.self--;
    if (cause === "illegal") answer.actionId = "invented";
    if (cause === "connection") disconnect();
    if (cause === "stop") api.stop();
    if (cause === "finished") session.stop("finished");
    if (cause === "timeout") assert.equal(await api.stopped, "timeout");
    assert.equal(api.act(answer), "rejected");
    if (cause === "board" || cause === "illegal") {
      assert.equal(api.observe()?.requestId, answer.requestId);
      api.stop();
    }
    assert.equal(await waiting, null);
    assert.equal(api.observe(), null);
    assert.deepEqual(sent, []);
  });
}

for (const invalid of ["missing", "throwing", "recursive", "revoked"]) {
  test(invalid + " answer releases the waiter", async () => {
    const { api, sent, answer } = setup();
    const waiting = api.waitForDecision(answer.requestId);
    const bad =
      invalid === "missing"
        ? null
        : {
            ...answer,
            get actionId() {
              if (invalid === "throwing") throw Error("unreadable");
              if (invalid === "revoked") api.stop();
              else api.act(answer);
              return answer.actionId;
            },
          };
    assert.equal(api.act(bad as typeof answer), "rejected");
    assert.equal(api.act(answer), "rejected");
    assert.equal(await waiting, null);
    assert.equal(
      await api.stopped,
      invalid === "revoked" ? "stopped" : "changed",
    );
    assert.deepEqual(sent, []);
  });
}

test("unknown dispatch outcome is final and redacted", async () => {
  const { api, prompt, sent, answer } = setup();
  const pending = api.waitForDecision(answer.requestId);
  prompt.choices[0].submit = () => {
    sent.push("end");
    throw new Error("private transport detail");
  };
  assert.throws(() => api.act(answer), {
    message: "Submission outcome unknown",
  });
  assert.equal(await pending, null);
  assert.equal(api.act(answer), "rejected");
  assert.deepEqual(sent, ["end"]);
});

test("optional appearance never invokes an answer accessor", () => {
  const { api, answer, sent } = setup();
  const receipt = api.act({
    ...answer,
    get model(): string {
      api.stop();
      throw Error("cosmetic accessor");
    },
  });
  assert.equal(receipt, "submitted");
  assert.deepEqual(sent, ["end"]);
  api.stop();
});

test("aiBotMeta stays lightweight and matches aiBots.json 100% without pulling deck card arrays", () => {
  const expectedMetas = catalog.bots.map(({ deck, name, label }) => ({
    deck,
    name,
    label,
  }));
  assert.deepEqual(listAIBotMetas(), expectedMetas);
  assert.equal(aiBotMetas.length, catalog.bots.length);

  // 验证返回独立副本，外部修改不污染内部常量
  const copy = listAIBotMetas();
  copy[0].name = "mutated";
  assert.equal(listAIBotMetas()[0].name, catalog.bots[0].name);

  // 验证所有机器人的 AI 房间密码唯一且长度 <= 19
  const passwords = aiBotMetas.map((bot) => getMetaPassword(bot));
  assert.equal(new Set(passwords).size, aiBotMetas.length);
  assert.ok(passwords.every((pw) => pw.length <= 19));

  // 验证 Agent/index.ts 与 aiBotMeta.ts 源码中绝不导入 BuildDeck 或 aiBots.json / .ydk
  const agentFacadeSource = fs.readFileSync("src/ui/Agent/index.ts", "utf8");
  const botMetaSource = fs.readFileSync("src/config/aiBotMeta.ts", "utf8");
  assert.doesNotMatch(agentFacadeSource, /@\/ui\/BuildDeck|\.\.\/BuildDeck/);
  assert.doesNotMatch(
    agentFacadeSource,
    /from\s+["'][^"']*(?:aiBots\.json|\.ydk)/,
  );
  assert.doesNotMatch(botMetaSource, /import\s|aiBots\.json['"]|\.ydk/);
});

test("neosAgent synchronous facade fulfills listBots, help, draft protection, and route-return cleanup before runtime preloads", async () => {
  const rawGuide = fs.readFileSync("src/ui/Agent/guide.md", "utf8").trim();
  const expectedSections = rawGuide.split(/\n(?=## )/);
  assert.ok(expectedSections.length >= 6);

  // 打包 Agent/index.ts 与 guideText.ts（将 ./runtime 设为永不 resolve 的异步导入，严格锁定预热完成前的窗口期）
  const { outputFiles } = await build({
    entryPoints: ["src/ui/Agent/index.ts", "src/ui/Agent/guideText.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    outdir: "out",
    supported: { "dynamic-import": false },
    write: false,
    define: {
      "import.meta.env": '{"DEV":false}',
    },
    external: [
      "./guideText",
      "./runtime",
      "@/api",
      "@/common",
      "@/container/compat",
      "@/infra/duelPresentationBus",
      "@/middleware/sqlite/fts",
      "@/service/duel/agent/card",
      "@/service/duel/agent/support",
      "@/stores",
      "@/stores/connectionStore",
      "@/stores/deckDraftStore",
      "@/stores/deckLibraryStore",
      "@/ui/Match/util",
    ],
    plugins: [
      {
        name: "raw-guide-md",
        setup(b) {
          b.onResolve({ filter: /guide\.md\?raw$/ }, () => ({
            path: "guide-raw",
            namespace: "raw-md",
          }));
          b.onLoad({ filter: /.*/, namespace: "raw-md" }, () => ({
            contents: `export default ${JSON.stringify(rawGuide)};`,
            loader: "js",
          }));
        },
      },
    ],
  });

  let editedFlag = false;
  let draftResumeCount = 0;
  let disconnectCount = 0;
  let resetUniverseCount = 0;

  const empty = { deckName: "", main: [], extra: [], side: [] };
  const draftInstance = new DeckDraft({
    current: () => ({ accountId: 0, entry: undefined, deleted: false }),
    select: async () => undefined,
    save: async (source) => source,
    upgrade: async (deck) => deck,
    confirmCloud: async () => undefined,
    preview: async (id) => ({ id, deck: empty }),
    copy: async (deck) => ({ id: "new", deck }),
    editor: {
      get edited() {
        return editedFlag;
      },
      set edited(next: boolean) {
        editedFlag = next;
      },
      read: () => empty,
      prepare: async (deck) => deck,
      apply() {},
      rename() {},
    },
  });
  assert.equal(draftInstance.edited, false);

  const mockAccountStore = { user: undefined as unknown };
  const mockDraftStore = {
    state: { loading: false, saving: false, entryId: "local:Starter" },
    get edited() {
      return draftInstance.edited;
    },
    resume() {
      draftResumeCount++;
    },
  };
  const mockTrainingStore = { session: undefined as unknown };
  const mockRoomStore = { deferDeckUpload: false };
  const mockInitStore = { ready: true };
  const mockConnectionStore = { phase: "idle" };
  const mockDeckLibraryStore = {
    selectingId: "",
    selectedEntry: {
      source: "local",
      deck: { deckName: "Starter", main: [89631139], extra: [], side: [] },
    },
  };

  const mockLocation = {
    href: "https://neos.example.test/build",
    pathname: "/build",
    search: "",
    hash: "",
  };
  const mockWindow = {
    neosDuelAgent: undefined,
    setTimeout: () => 0,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const subscribers: Array<(arg: { location: { pathname: string } }) => void> =
    [];
  const mockRouter = {
    state: {
      initialized: true,
      navigation: { state: "idle" },
      errors: null,
      location: { pathname: "/build" },
    },
    subscribe(fn: (arg: { location: { pathname: string } }) => void) {
      subscribers.push(fn);
      return () => {};
    },
  };

  const guideMod = {
    exports: {} as typeof import("../../src/ui/Agent/guideText.ts"),
  };
  compileFunction(
    outputFiles.find((f) => f.path.endsWith("/guideText.js"))!.text,
    ["module", "require"],
  )(guideMod, () => ({}));
  assert.equal(guideMod.exports.AGENT_GUIDE_TEXT, rawGuide);
  assert.deepEqual(guideMod.exports.getAgentHelpSections(), expectedSections);
  assert.equal(guideMod.exports.getAgentHelpSections().join("\n"), rawGuide);

  let runtimeSelectCalls = 0;
  const fakeRuntime = {
    onRouteReturn: () => {},
    help: () => guideMod.exports.getAgentHelpSections(),
    selectDeck: async (name: string) => {
      runtimeSelectCalls++;
      return mockDraftStore.state.loading ? null : name;
    },
  };
  const facadeModule = {
    exports: {} as typeof import("../../src/ui/Agent/index.ts"),
  };
  compileFunction(outputFiles.find((f) => f.path.endsWith("/index.js"))!.text, [
    "module",
    "require",
    "window",
    "location",
  ])(
    facadeModule,
    (id: string) => {
      switch (id) {
        case "./guideText":
          return guideMod.exports;
        case "./runtime":
          return { createAgentRuntime: () => fakeRuntime };
        case "@/api":
          return {
            fetchCard: () => ({ data: {}, text: {} }),
            searchCards: () => [],
          };
        case "@/common":
          return { isExtraDeckCard: () => false, isToken: () => false };
        case "@/container/compat":
          return { hasUIConnection: () => false };
        case "@/infra/duelPresentationBus":
          return { getDuelAgentResult: () => null, stopDuelAgent: () => {} };
        case "@/middleware/sqlite/fts":
          return { emptySearchConditions: {} };
        case "@/service/duel/agent/card":
          return { monsterStats: () => ({}) };
        case "@/service/duel/agent/support":
          return { supportsAgent: () => true };
        case "@/stores":
          return {
            accountStore: mockAccountStore,
            deckStore: { get: () => undefined },
            initStore: mockInitStore,
            resetUniverse: () => {
              resetUniverseCount++;
              mockTrainingStore.session = undefined;
              mockRoomStore.deferDeckUpload = false;
            },
            roomStore: mockRoomStore,
            trainingStore: mockTrainingStore,
          };
        case "@/stores/connectionStore":
          return { connectionStore: mockConnectionStore };
        case "@/stores/deckDraftStore":
          return { deckDraftStore: mockDraftStore };
        case "@/stores/deckLibraryStore":
          return { deckLibraryStore: mockDeckLibraryStore };
        case "@/ui/Match/util":
          return {
            disconnectSession: () => {
              disconnectCount++;
            },
          };
        default:
          throw new Error(`Unexpected require in Agent facade: ${id}`);
      }
    },
    mockWindow,
    mockLocation,
  );

  const agent = facadeModule.exports.createAgent(mockRouter as never);

  // 1. 第 0 毫秒（runtime 未加载）：listBots() 与 help() 同步返回完整列表与完整章节
  assert.deepEqual(agent.listBots(), listAIBotMetas());
  assert.deepEqual(agent.help(), expectedSections);

  // 2. status().canNavigate / canEdit 精确感知草稿 loading / saving / edited 状态
  assert.equal(agent.status().canNavigate, true);
  assert.equal(agent.status().canEdit, true);

  mockDraftStore.state.loading = true;
  assert.equal(agent.status().canNavigate, false);
  assert.equal(agent.status().canEdit, false);
  mockDraftStore.state.loading = false;

  mockDraftStore.state.saving = true;
  assert.equal(agent.status().canNavigate, false);
  assert.equal(agent.status().canEdit, false);
  mockDraftStore.state.saving = false;

  editedFlag = true;
  assert.equal(draftInstance.edited, true);
  assert.equal(agent.status().canNavigate, false);
  assert.equal(agent.status().canEdit, false);
  // 未保存草稿状态下，navigate 在同步外观壳阶段立即拦截返回 null
  assert.equal(await agent.navigate("/match"), null);
  editedFlag = false;
  assert.equal(agent.status().canNavigate, true);
  assert.equal(agent.status().canEdit, true);

  // 3. 路由返回大厅时（runtime 仍未加载）：
  // 3a. 非训练态从 /duel 返回 /build：立即同步调用 deckDraftStore.resume()，不触发 disconnectSession
  const triggerRoute = (pathname: string) => {
    mockLocation.pathname = pathname;
    mockLocation.href = `https://neos.example.test${pathname}`;
    mockRouter.state.location.pathname = pathname;
    for (const sub of subscribers) sub({ location: { pathname } });
  };

  triggerRoute("/duel");
  assert.equal(draftResumeCount, 0);
  triggerRoute("/build");
  assert.equal(draftResumeCount, 1);
  assert.equal(disconnectCount, 0);
  assert.equal(resetUniverseCount, 0);

  // 3b. 训练态从 /waitroom 返回 /build：第 0 毫秒立即同步清理训练会话并恢复草稿同步
  triggerRoute("/waitroom");
  mockTrainingStore.session = {
    deck: { deckName: "Starter", main: [1], extra: [], side: [] },
  };
  triggerRoute("/build");
  assert.equal(disconnectCount, 1);
  assert.equal(resetUniverseCount, 1);
  assert.equal(draftResumeCount, 2);
  assert.equal(mockTrainingStore.session, undefined);

  // 4. runtime 懒加载微任务等待期间若发生 SSO 账号切换，立即中止返回 null 而不调用底层动作
  mockDraftStore.state.loading = true;
  const abortedByAccountSwitch = agent.selectDeck("Starter");
  mockAccountStore.user = { id: 42, username: "switched" };
  assert.equal(await abortedByAccountSwitch, null);
  assert.equal(runtimeSelectCalls, 0);

  // 随后在草稿加载完成后再次调用 selectDeck，已缓存的 runtime 正常执行
  mockDraftStore.state.loading = false;
  assert.equal(await agent.selectDeck("Starter"), "Starter");
  assert.equal(runtimeSelectCalls, 1);

  // 5. registerAgentGuide 在 cachedRuntime 已加载完成后调用 help() 依然一致生效
  facadeModule.exports.registerAgentGuide(
    "# Header\n## Section A\nBody A\n## Section B\nBody B",
  );
  assert.deepEqual(agent.help(), [
    "# Header",
    "## Section A\nBody A",
    "## Section B\nBody B",
  ]);
  facadeModule.exports.registerAgentGuide(rawGuide);
  assert.deepEqual(agent.help(), expectedSections);
});
