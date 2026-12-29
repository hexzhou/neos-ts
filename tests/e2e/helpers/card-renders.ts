import { expect, type Page } from "@playwright/test";

import { fetchLocalRoute } from "../offline";

/** 对实际 Card / HitAnchor 渲染计数，探针只存在于测试返回的模块中。 */
export async function trackCardRenders(page: Page) {
  await page.addInitScript(() => {
    window.__cardRenders = {};
  });
  await page.route(
    /\/src\/ui\/Duel\/PlayMat\/(?:Card\/index|PixiStage\/HitAnchorLayer)\.tsx(?:\?|$)/,
    async (route) => {
      const response = await fetchLocalRoute(route);
      const body = await response.text();
      const anchor = "const snap = useSnapshot(card);";
      expect(body).toContain(anchor);
      await route.fulfill({
        response,
        body: body.replaceAll(
          anchor,
          `${anchor}\nwindow.__cardRenders[card.uuid] = (window.__cardRenders[card.uuid] ?? 0) + 1;`,
        ),
      });
    },
  );
}
