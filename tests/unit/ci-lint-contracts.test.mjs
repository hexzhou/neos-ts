import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(import.meta.url);
const lint = new ESLint({ cwd: root, rulePaths: ["scripts/eslint-rules"] });

async function lintExamples(file, bad, good, rules) {
  const [negative] = await lint.lintText(bad, { filePath: file });
  const [positive] = await lint.lintText(good, { filePath: file });
  for (const rule of rules) {
    assert.ok(
      negative.messages.some(
        (item) =>
          item.ruleId === rule &&
          item.severity === 2 &&
          item.message.length > 15,
      ),
      rule +
        " did not reject its negative fixture: " +
        JSON.stringify(negative.messages),
    );
  }
  assert.deepEqual(positive.messages, [], file);
}

void test("typed lint rejects lost promises in the packet queue and async callbacks", async () => {
  const setup =
    "declare function schedule(cb: () => void): void;\ndeclare function applyPacket(): Promise<void>;\n";
  await lintExamples(
    "src/service/duel/draw.ts",
    setup +
      [
        "export async function dispatch() {",
        "  applyPacket();",
        "  void applyPacket();",
        "  schedule(async () => applyPacket());",
        "  await 1;",
        "  for (const index in [0]) console.log(index);",
        '  setTimeout("lost()", 10);',
        "  if (1 == 1) return;",
        "}",
        "",
      ].join("\n"),
    setup +
      [
        "export async function dispatch() {",
        "  await applyPacket();",
        "  schedule(() => {",
        "    applyPacket().catch(console.error);",
        "  });",
        "  for (const index of [0]) console.log(index);",
        '  setTimeout(() => console.log("ready"), 10);',
        "}",
        "",
      ].join("\n"),
    [
      "@typescript-eslint/no-floating-promises",
      "@typescript-eslint/no-misused-promises",
      "@typescript-eslint/await-thenable",
      "@typescript-eslint/no-for-in-array",
      "@typescript-eslint/no-implied-eval",
      "eqeqeq",
    ],
  );
});

void test("bundle layering blocks UI and engine values while allowing types and lazy imports", async () => {
  await lintExamples(
    "src/service/duel/draw.ts",
    [
      'import { Texture } from "pixi.js";',
      'import initSql from "sql.js";',
      'export { default as view } from "../../ui/Duel/Main";',
      "export const engine = [Texture, initSql];",
      "",
    ].join("\n"),
    [
      'import type { Texture } from "pixi.js";',
      'import type { Database } from "sql.js";',
      "",
      "export type Model = Texture | Database;",
      'export const load = () => import("sql.js");',
      "",
    ].join("\n"),
    ["@typescript-eslint/no-restricted-imports", "lazy-engines"],
  );
});

void test("JSX list items, card artwork and shared tickers use their presentation contracts", async () => {
  const setup = [
    'import { Ticker } from "pixi.js";',
    'import { proxy, useSnapshot } from "valtio";',
    "",
    "declare const DeckCard: React.FC;",
    "declare const releaseResource: { img: string };",
    "const state = proxy({ count: 0, read() { return this.count; } });",
    "",
  ].join("\n");
  await lintExamples(
    "src/ui/Duel/PlayMat/PixiStage/PixiDuelCanvas.tsx",
    setup +
      [
        "export function Draw({ cards }: { cards: { id: number; slot: string }[] }) {",
        "  const snap = useSnapshot(state);",
        "  Ticker.shared.autoStart = true;",
        '  const src = releaseResource.img + "/123.jpg";',
        "  return <div onClick={() => console.log(snap.count)}>{state.count}{cards.map((card) => <DeckCard key={card.id} />)}{cards.map(() => <img src={src} />)}</div>;",
        "}",
        "",
      ].join("\n"),
    [
      'import { Ticker } from "pixi.js";',
      'import { proxy, useSnapshot } from "valtio";',
      "",
      "declare const DeckCard: React.FC;",
      "const state = proxy({ count: 0 });",
      "",
      "export function Draw({ cards }: { cards: { id: number; slot: string }[] }) {",
      "  const snap = useSnapshot(state);",
      "  Ticker.system.autoStart = false;",
      "  return (",
      "    <div onClick={() => console.log(state.count)}>",
      "      {snap.count}",
      "      {cards.map((item) => (",
      "        <DeckCard key={item.slot} />",
      "      ))}",
      '      <img src="/assets/logo.svg" />',
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n"),
    [
      "jsx-list-key",
      "managed-card-images",
      "ticker-sleep",
      "valtio/state-snapshot-rule",
      "valtio/avoid-this-in-proxy",
    ],
  );
});

void test("import and export order is enforced everywhere without warnings", async () => {
  await lintExamples(
    "src/service/duel/draw.ts",
    'import path from "node:path";\nimport fs from "node:fs";\n\nexport { path, fs };\n',
    'import fs from "node:fs";\nimport path from "node:path";\n\nexport { fs, path };\n',
    ["simple-import-sort/imports", "simple-import-sort/exports"],
  );
});

void test("new offline specs cannot import unguarded Playwright test or bypass routing", async () => {
  await lintExamples(
    "tests/e2e/classic-server.spec.ts",
    'import { test } from "@playwright/test";\ntest("leak", async ({ page }) => page.route("**/*", (route) => route.continue()));\n',
    'import { test } from "./offline";\n\ntest("fixture", async ({ page }) => {\n  await page.route("**/test-api", (route) => route.fulfill({ json: [] }));\n});\n',
    ["offline-playwright"],
  );
});

void test("TSRS default and fast both reject editing a protocol location in place", () => {
  const scratch = mkdtempSync(path.join(tmpdir(), "neos-ci-types-"));
  const tsrs = path.join(
    path.dirname(require.resolve("tsrs/package.json")),
    "bin",
    "tsrs",
  );
  const protocol = path.join(root, "src/api/ocgcore/protocol.ts");
  const input = path.join(scratch, "fixture.ts");
  const prelude =
    "import { ygopro } from " +
    JSON.stringify(protocol) +
    ";\nconst card = { location: new ygopro.CardLocation() };\n";
  try {
    for (const mode of [[], ["--fast"]]) {
      const run = () =>
        spawnSync(
          process.execPath,
          [
            tsrs,
            ...mode,
            "--ignoreConfig",
            "--noEmit",
            "--strict",
            "--skipLibCheck",
            "--target",
            "es2020",
            "--module",
            "esnext",
            "--allowImportingTsExtensions",
            input,
          ],
          { encoding: "utf8" },
        );
      writeFileSync(
        input,
        prelude + "card.location.zone = ygopro.CardZone.HAND;\n",
      );
      const bad = run();
      assert.notEqual(bad.status, 0);
      assert.match(bad.stdout + bad.stderr, /TS2540.*'zone'.*read-only/);
      writeFileSync(
        input,
        prelude +
          "card.location = new ygopro.CardLocation({ ...card.location, zone: ygopro.CardZone.HAND });\n",
      );
      const good = run();
      assert.equal(good.status, 0, good.stdout + good.stderr);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
