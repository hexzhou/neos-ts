import type { createBrowserRouter } from "react-router-dom";

import { fetchCard, searchCards as queryCards } from "@/api";
import { isExtraDeckCard, isToken } from "@/common";
import { listAIBotMetas } from "@/config/aiBotMeta";
import { hasUIConnection } from "@/container/compat";
import { getDuelAgentResult, stopDuelAgent } from "@/infra/duelPresentationBus";
import { emptySearchConditions } from "@/middleware/sqlite/fts";
import { monsterStats } from "@/service/duel/agent/card";
import { supportsAgent } from "@/service/duel/agent/support";
import {
  accountStore,
  deckStore,
  type IDeck,
  initStore,
  resetUniverse,
  roomStore,
  trainingStore,
} from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import { deckDraftStore } from "@/stores/deckDraftStore";
import { deckLibraryStore } from "@/stores/deckLibraryStore";
import { disconnectSession } from "@/ui/Match/util";

import { getAgentHelpSections, setAgentGuideText } from "./guideText";
import {
  configureOpponent,
  leaveOpponent,
  opponent,
  opponentBusy,
  stopOpponent,
} from "./opponentApi";
import type { AgentRuntime, RoomOptions } from "./runtime";

declare global {
  interface Window {
    neosAgent?: ReturnType<typeof createAgent>;
  }
}

type BrowserRouter = ReturnType<typeof createBrowserRouter>;
type Receipt = "submitted" | "rejected" | "unknown";

const ROUTES = ["/", "/build", "/match", "/for-agent"];
const MODIFIER_KEYS = ["Meta", "Shift", "Alt", "Control", "AltGraph"];
const TAKEOVER_EVENTS = [
  "pointerdown",
  "click",
  "contextmenu",
  "pagehide",
  "popstate",
  "hashchange",
  "offline",
];

let activeRouter: BrowserRouter | undefined;
let cachedRuntime: AgentRuntime | undefined;
let runtimePromise: Promise<AgentRuntime> | undefined;

/** 由 /for-agent 页面同步注入完整文档正文，确保零竞态读取。 */
export function registerAgentGuide(text: string) {
  setAgentGuideText(text);
}

const lobbyPath = (p = location.pathname) => p.replace(/\/$/, "") || "/";

const idlePage = () =>
  supportsAgent() &&
  ROUTES.includes(lobbyPath()) &&
  !location.search &&
  !location.hash &&
  !hasUIConnection() &&
  ["idle", "disconnected", "error"].includes(connectionStore.phase);

const selectedLocal = () => {
  const entry = deckLibraryStore.selectedEntry;
  return entry?.source === "local" ? entry.deck : undefined;
};

const searchLocal = (query: string | number) => {
  let cards;
  if (typeof query === "string") {
    const trimmed = query.trim();
    if (!trimmed || query.length > 120) return [];
    if (!/^\d+$/.test(trimmed))
      cards = queryCards({ query, conditions: emptySearchConditions }).filter(
        ({ data }) => !isToken(data.type ?? 0),
      );
    else query = Number(trimmed);
  }
  if (!cards) {
    const code = query as number;
    if (!Number.isSafeInteger(code) || code <= 0 || code > 0xffffffff)
      return [];
    const card = fetchCard(code);
    cards =
      card.text.name && card.data.type && !isToken(card.data.type)
        ? [card]
        : [];
  }
  return cards.slice(0, 24).map(({ id, text, data }) => ({
    code: id,
    name: text.name,
    effect: text.desc,
    zone: (isExtraDeckCard(data.type ?? 0) ? "extra" : "main") as
      | "main"
      | "extra",
    ...monsterStats(data),
  }));
};

function loadRuntime(router: BrowserRouter): Promise<AgentRuntime> {
  if (cachedRuntime) return Promise.resolve(cachedRuntime);
  return (runtimePromise ??= import("./runtime")
    .then(
      ({ createAgentRuntime }) => (cachedRuntime = createAgentRuntime(router)),
    )
    .catch((err) => {
      runtimePromise = undefined;
      throw err;
    }));
}

/** 仅在桌面 Chrome 且外观壳已挂载后预热重型 Agent 运行时。 */
export function preloadAgentRuntime(): Promise<AgentRuntime | undefined> {
  return activeRouter && supportsAgent()
    ? loadRuntime(activeRouter).catch(() => undefined)
    : Promise.resolve(undefined);
}

/** 极简同步外观代理壳：页面第 0 毫秒即挂齐全部方法，重型对局连接逻辑全部懒加载。 */
export function createAgent(router: BrowserRouter) {
  activeRouter = router;
  const onRouteReturnShallow = () => {
    if (trainingStore.session || roomStore.deferDeckUpload) {
      disconnectSession();
      resetUniverse();
    }
    deckDraftStore.resume();
  };
  let path = router.state.location.pathname;
  router.subscribe(({ location: next }) => {
    if (
      opponentBusy() &&
      (next.search ||
        next.hash ||
        (!["/waitroom", "/duel"].includes(next.pathname) &&
          (lobbyPath(next.pathname) !== "/match" ||
            lobbyPath(path) !== "/match")))
    )
      leaveOpponent();
    if (path === next.pathname) return;
    path = next.pathname;
    if (!ROUTES.includes(lobbyPath(path))) return;
    if (cachedRuntime) {
      cachedRuntime.onRouteReturn();
      return;
    }
    onRouteReturnShallow();
  });

  if (typeof window.requestIdleCallback === "function")
    window.requestIdleCallback(() => void preloadAgentRuntime(), {
      timeout: 1000,
    });
  else window.setTimeout(() => void preloadAgentRuntime(), 100);

  const routeReady = () => {
    const s = router.state;
    return (
      s.initialized &&
      s.navigation.state === "idle" &&
      !s.errors &&
      s.location.pathname === location.pathname
    );
  };
  const idle = () => !opponentBusy() && routeReady() && idlePage();
  const lobby = () => idle() && lobbyPath() !== "/for-agent";
  const canSelectShallow = () => {
    const { loading, saving } = deckDraftStore.state;
    return (
      !deckDraftStore.edited &&
      !loading &&
      !saving &&
      !deckLibraryStore.selectingId
    );
  };
  let boot: AbortController | undefined;

  async function withRuntime<T>(
    invoke: (rt: AgentRuntime) => Promise<T>,
    options: {
      allowGuide?: boolean;
      requireCanSelectBeforeLoad?: boolean;
    } = {},
  ): Promise<T | null> {
    if (cachedRuntime) return invoke(cachedRuntime);
    const { allowGuide = false, requireCanSelectBeforeLoad = false } = options;
    if (
      boot ||
      !(allowGuide ? idle : lobby)() ||
      (requireCanSelectBeforeLoad && !canSelectShallow())
    )
      return null;
    const initialHref = location.href;
    const initialUser = accountStore.user;
    const ctrl = (boot = new AbortController());
    const cancel = () => ctrl.abort();
    const opts = { capture: true, signal: ctrl.signal };
    window.addEventListener(
      "keydown",
      (e) => {
        if (
          MODIFIER_KEYS.includes(e.key) ||
          ((e.metaKey || e.altKey) && e.key === "Tab") ||
          (e.metaKey && e.code === "Backquote")
        )
          return;
        cancel();
      },
      opts,
    );
    for (const ev of TAKEOVER_EVENTS) window.addEventListener(ev, cancel, opts);
    try {
      const rt = await loadRuntime(router);
      if (
        ctrl.signal.aborted ||
        location.href !== initialHref ||
        accountStore.user !== initialUser
      )
        return null;
      ctrl.abort();
      boot = undefined;
      return await invoke(rt);
    } catch {
      return null;
    } finally {
      if (boot === ctrl) {
        ctrl.abort();
        boot = undefined;
      }
    }
  }

  configureOpponent(
    () => !boot && !cachedRuntime?.busy() && routeReady() && idlePage(),
    () => void router.navigate("/match", { replace: true }),
  );
  return Object.freeze({
    opponent,
    help: (): string[] => {
      if (cachedRuntime) return cachedRuntime.help();
      return getAgentHelpSections();
    },
    listRoutes: () => [...ROUTES],
    navigate: (target: string) =>
      ROUTES.includes(target)
        ? withRuntime((rt) => rt.navigate(target), {
            allowGuide: true,
            requireCanSelectBeforeLoad: true,
          })
        : Promise.resolve(null),
    status: () =>
      cachedRuntime
        ? cachedRuntime.status()
        : {
            page: location.pathname,
            loaded: routeReady() && initStore.ready,
            deckName: opponentBusy() ? null : selectedLocal()?.deckName ?? null,
            connection: connectionStore.phase,
            canNavigate: idle() && canSelectShallow() && !boot,
            canEdit: initStore.ready && lobby() && canSelectShallow() && !boot,
            duel: !!window.neosDuelAgent,
            result: getDuelAgentResult(),
          },
    listDecks: async () => {
      if (cachedRuntime) return cachedRuntime.listDecks();
      if (!lobby()) return null;
      try {
        return await (await loadRuntime(router)).listDecks();
      } catch {
        return null;
      }
    },
    getDeck: (name: string): IDeck | null => {
      if (cachedRuntime) return cachedRuntime.getDeck(name);
      if (!lobby()) return null;
      const d = deckStore.get(name);
      return d
        ? {
            deckName: d.deckName,
            main: [...d.main],
            extra: [...d.extra],
            side: [...d.side],
          }
        : null;
    },
    searchCards: (query: string | number) =>
      cachedRuntime
        ? cachedRuntime.searchCards(query)
        : lobby() && initStore.ready
        ? searchLocal(query)
        : [],
    buildDeck: (input: IDeck) => withRuntime((rt) => rt.buildDeck(input)),
    selectDeck: (name: string) => withRuntime((rt) => rt.selectDeck(name)),
    listBots: () =>
      cachedRuntime ? cachedRuntime.listBots() : listAIBotMetas(),
    joinRoom: (options: RoomOptions) =>
      withRuntime((rt) => rt.joinRoom(options)),
    waitForAction: (roomId: string) =>
      cachedRuntime
        ? cachedRuntime.waitForAction(roomId)
        : Promise.resolve(null),
    ready: (id: string): Receipt => cachedRuntime?.ready(id) ?? "rejected",
    start: (id: string): Receipt => cachedRuntime?.start(id) ?? "rejected",
    chooseHand: (id: string, hand: string): Receipt =>
      cachedRuntime?.chooseHand(id, hand) ?? "rejected",
    chooseTurn: (id: string, turn: string): Receipt =>
      cachedRuntime?.chooseTurn(id, turn) ?? "rejected",
    stop: () => {
      boot?.abort();
      boot = undefined;
      stopOpponent();
      cachedRuntime?.stop();
      stopDuelAgent();
    },
  });
}
