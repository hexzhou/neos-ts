import path from "node:path";

import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Route,
  test as base,
} from "@playwright/test";

import {
  isLocalFixtureUrl,
  offlineRequest,
} from "../../scripts/ci/fixture-network.mjs";

const changelog = path.join(__dirname, "fixtures/replays/idChangelog.json");

async function guardOfflineContext(context: BrowserContext) {
  // Test-specific page routes run before this fallback. Requests without a
  // fixture never use the network, including requests made by worker scripts.
  await context.route("**/*", (route) => {
    const action = offlineRequest(route.request().url());
    if (action === "local") return route.continue();
    if (action === "changelog")
      return route.fulfill({
        path: changelog,
        contentType: "application/json",
      });
    return route.abort("blockedbyclient");
  });
  await context.routeWebSocket(
    (url) => !isLocalFixtureUrl(url.href),
    (route) => route.close({ code: 1000, reason: "No WebSocket fixture" }),
  );
}

export const test = base.extend<{ offlineNetwork: void }>({
  serviceWorkers: "block",
  offlineNetwork: [
    async ({ context }, use) => {
      await guardOfflineContext(context);
      await use();
    },
    { auto: true },
  ],
});

export async function newOfflineContext(
  browser: Browser,
  options: BrowserContextOptions,
) {
  const context = await browser.newContext({
    ...options,
    serviceWorkers: "block",
  });
  await guardOfflineContext(context);
  return context;
}

export function continueLocalRoute(route: Route) {
  return isLocalFixtureUrl(route.request().url())
    ? route.continue()
    : route.fallback();
}

export function fetchLocalRoute(route: Route) {
  const url = route.request().url();
  if (!isLocalFixtureUrl(url)) throw Error("Offline tests must mock " + url);
  return route.fetch({ maxRedirects: 0 });
}
