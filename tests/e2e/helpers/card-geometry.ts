import { expect, type Locator } from "@playwright/test";

export async function expectCardFace(card: Locator, faceup: boolean) {
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const imgWrap = element.querySelector('[class*="img-wrap"]');
        if (imgWrap) {
          return new DOMMatrix(getComputedStyle(imgWrap).transform).m33;
        }
        const facing = element.getAttribute("data-card-facing");
        return facing === "front" ? 1 : facing === "back" ? -1 : Number.NaN;
      }),
    )
    .toBeCloseTo(faceup ? 1 : -1, 4);
}

export async function expectCardDepth(card: Locator, depth: number) {
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const imgWrap = element.querySelector('[class*="img-wrap"]');
        if (imgWrap) {
          return new DOMMatrix(getComputedStyle(imgWrap).transform).m43 - 0.1;
        }
        const raw = element.getAttribute("data-card-depth");
        return raw === null ? Number.NaN : Number(raw);
      }),
    )
    .toBeCloseTo(depth, 4);
}

export async function expectCardHeight(card: Locator, height: number) {
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const style = getComputedStyle(element);
        const transform = new DOMMatrix(style.transform);
        return parseFloat(style.height) * Math.hypot(transform.a, transform.b);
      }),
    )
    .toBeCloseTo(height, 2);
}

export async function expectReadableInspector(
  inspector: Locator,
  lineHeight: number,
) {
  await expect(inspector.getByTestId("duel-card-name")).toBeInViewport({
    ratio: 0.95,
  });
  const reader = inspector.locator(".neos-drawer-body");
  await expect
    .poll(() =>
      reader.evaluate((body) => {
        const content = body
          .closest(".neos-drawer-content")!
          .getBoundingClientRect();
        const box = body.getBoundingClientRect();
        const style = getComputedStyle(body);
        return (
          Math.min(content.bottom, box.bottom) -
          Math.max(content.top, box.top) -
          parseFloat(style.paddingTop) -
          parseFloat(style.paddingBottom)
        );
      }),
    )
    .toBeGreaterThanOrEqual(lineHeight);
  await reader.evaluate((body) => {
    body.scrollTop = body.scrollHeight;
  });
  await expect(reader.locator("img").last()).toBeInViewport();
  await inspector.locator(".neos-drawer-close").tap({ trial: true });
}
