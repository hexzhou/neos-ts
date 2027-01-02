import { createBrowserRouter, RouterProvider } from "react-router-dom";

import { supportsAgent } from "@/service/duel/agent/support";

import { createAgent, preloadAgentRuntime } from "./Agent";
import { loadDuelRoute } from "./Duel/route";
import { Component, loader } from "./Layout";
import { RouteError } from "./RouteError";

const agentEnabled = supportsAgent();

const router = createBrowserRouter([
  { path: "/for-agent", lazy: () => import("./Agent/Guide") },
  {
    path: "/",
    Component,
    loader,
    ErrorBoundary: RouteError,
    children: [
      {
        path: "/",
        lazy: () => import("./Start"),
      },
      {
        path: "/match/*",
        lazy: () => {
          if (agentEnabled) void preloadAgentRuntime();
          return import("./Match");
        },
      },
      {
        path: "/replay",
        lazy: () => import("./Replay"),
      },
      {
        path: "/build",
        lazy: async () => {
          // 桌面端进入构筑页时确保 Agent 运行时同步接入 editDeckStore 草稿保护。
          const [mod] = await Promise.all([
            import("./BuildDeck"),
            agentEnabled ? preloadAgentRuntime() : Promise.resolve(),
          ]);
          return mod;
        },
      },
      {
        path: "/waitroom",
        lazy: () => {
          if (agentEnabled) void preloadAgentRuntime();
          return import("./WaitRoom");
        },
      },
      {
        path: "/duel",
        lazy: () => {
          if (agentEnabled) void preloadAgentRuntime();
          return loadDuelRoute();
        },
      },
      {
        path: "/side",
        lazy: () => import("./Side"),
      },
    ],
  },
]);

if (agentEnabled) window.neosAgent = createAgent(router);

export const NeosRouter = () => <RouterProvider router={router} />;
