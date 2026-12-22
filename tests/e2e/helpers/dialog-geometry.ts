import { expect, type Locator } from "@playwright/test";

export async function expectDialogScroll(
  dialog: Locator,
  owner: "body" | "list" | "none",
  expectedScroller?: Locator,
) {
  const body = dialog.locator(".neos-modal-body");
  const expected = await expectedScroller?.elementHandle();
  await expect
    .poll(() =>
      body.evaluate((root, expected) => {
        const scrollers: Element[] = [];
        const clipped: string[] = [];
        for (const node of [root, ...root.querySelectorAll("*")]) {
          if (node.scrollHeight <= node.clientHeight + 1) continue;
          const { overflowY, textOverflow, whiteSpace } =
            getComputedStyle(node);
          if (node.clientHeight && ["auto", "scroll"].includes(overflowY))
            scrollers.push(node);
          if (
            (node === root || node.parentElement === root) &&
            ["hidden", "clip"].includes(overflowY) &&
            !(textOverflow === "ellipsis" && whiteSpace === "nowrap")
          )
            clipped.push(node.className);
        }
        // 只滚动实际列表，避免 scrollIntoView 连带滚动被裁切的祖先。
        if (scrollers.length === 1) {
          const target = scrollers[0];
          target.scrollTop = target.scrollHeight;
        }
        return {
          clipped,
          owners: scrollers.map((node) => (node === root ? "body" : "list")),
          matches: !expected || scrollers[0] === expected,
          scrolled: scrollers.every((node) => node.scrollTop > 0),
          bodyScrolled: root.scrollTop > 0,
        };
      }, expected),
    )
    .toEqual({
      clipped: [],
      owners: owner === "none" ? [] : [owner],
      matches: true,
      scrolled: true,
      bodyScrolled: owner === "body",
    });
  const actions = dialog.locator(".neos-modal-footer button");
  await expect(actions.first()).toBeVisible();
  for (const button of await actions.all())
    await expect(button).toBeInViewport({ ratio: 0.99 });
}
