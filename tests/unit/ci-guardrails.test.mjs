import assert from "node:assert/strict";
import { test } from "node:test";

import {
  checkConfig,
  checkGalleryStyles,
  checkLocales,
  checkPalette,
  checkSocketRoutes,
} from "../../scripts/ci/invariants.mjs";
import { checkBuildArtifacts } from "../../scripts/ci/build-artifacts.mjs";

function rejects(result, pattern) {
  assert.match(result.join("\n"), pattern);
}

void test("translations keep every key and interpolation variable", () => {
  const english = {
    Prompt: { title: "{{count}} / {{choice.name}}", close: "Close" },
  };
  const localized = {
    Prompt: { title: "{{ choice.name }}：{{- count, number }}", close: "返回" },
  };
  assert.deepEqual(checkLocales({ English: english, Chinese: localized }), []);
  rejects(
    checkLocales({
      English: english,
      Chinese: { Prompt: { title: "{{counts}} / {{choice.name}}" } },
    }),
    /Chinese.*Prompt.close.*missing/,
  );
  rejects(
    checkLocales({
      English: english,
      Chinese: { Prompt: { title: "{{counts}} / {{choice.name}}" } },
    }),
    /Chinese.*Prompt.title.*count/,
  );
});

void test("wide galleries follow the viewport, and no theme uses a gold left edge", () => {
  assert.deepEqual(
    checkGalleryStyles(
      "/* .gold { border-left: 3px solid var(--gold); } */\n:global(html[data-duel-desktop]) { .actions { width: 140px; } }\n@media (min-width: 1200px) { .new-gallery { max-inline-size: 640px; } }",
      "future.scss",
    ),
    [],
  );
  rejects(
    checkGalleryStyles(
      ":global(html[data-duel-desktop]) { .new-gallery { @media (width > 800px) { width: 40vw; } } }",
      "future.scss",
    ),
    /future.scss.*gallery.*viewport/i,
  );
  rejects(
    checkGalleryStyles(
      ".baked { border-left-color: var( --gold ); }",
      "future.scss",
    ),
    /future.scss.*gold/,
  );
});

void test("the DOM and PixiJS read one selectable-card color", () => {
  const palette = 'export const PLAYABLE_COLOR = "#74f5ba";';
  const matScss = "section.mat { --playable: #74f5ba; }";
  const pixi =
    'import { PLAYABLE_COLOR as color } from "../palette"; draw({ color });';
  assert.deepEqual(checkPalette(palette, matScss, pixi), []);
  rejects(
    checkPalette(palette, matScss.replace("#74f5ba", "#ffd700"), pixi),
    /--playable.*PLAYABLE_COLOR/,
  );
  rejects(
    checkPalette(
      palette,
      matScss,
      pixi.replace("draw({ color })", "draw({ color: 0xffd700 })"),
    ),
    /PixiStage.*PLAYABLE_COLOR/,
  );
});

const config = () => ({
  servers: [{ name: "custom", ip: "game.example", port: "", path: "/neos" }],
  assetsPath: "/neos-assets",
  cdnProxyPath: "",
  loginUrl: "https://login.example/",
  releaseResource: { cdb: "https://cards.example:444/current.cdb" },
  preReleaseResource: { cdb: "https://cards.example:444/preview.cdb" },
  resourceMirrors: { "https://cards.example:444/": "https://mirror.example/" },
  ui: { hint: { maxCount: 1 } },
});

void test("configuration catches deep drift, invalid URLs and absent card mirrors", () => {
  const prod = config();
  prod.cdnProxyPath = "/cdn";
  prod.resourceMirrors["https://cards.example:444/"] = "https://other.example/";
  assert.deepEqual(checkConfig(config(), prod), []);
  prod.ui.hint = { anotherField: 1 };
  prod.loginUrl = "https:login.example";
  prod.resourceMirrors = {};
  rejects(checkConfig(config(), prod), /ui.hint.maxCount.*missing/);
  rejects(checkConfig(config(), prod), /loginUrl.*URL/);
  rejects(checkConfig(config(), prod), /resourceMirrors.*cards.example:444/);
});

void test("each registered socket route runs the shared warmup loader", () => {
  const router =
    'routes([{path:"/match/*",lazy:()=>import("./Lobby")},{path:"/duel",lazy:()=>import("./Board")}]);';
  const warm =
    'import { withSocketRuntime as wrap } from "@/service/onSocketMessage"; export const loader = wrap(() => null);';
  assert.deepEqual(
    checkSocketRoutes(router, () => warm),
    [],
  );
  rejects(
    checkSocketRoutes(
      router.replace('path:"/duel"', 'path:"/duel",loader:()=>null'),
      () => warm,
    ),
    /duel.*static loader/,
  );
  assert.deepEqual(
    checkSocketRoutes(
      warm.split(" export")[0] +
        router.replace('path:"/duel"', 'path:"/duel",loader:wrap(() => null)'),
      (id) => (id === "./Lobby" ? warm : ""),
    ),
    [],
  );
  rejects(
    checkSocketRoutes(router, (path) =>
      path.endsWith("Board") ? "export const loader = () => null;" : warm,
    ),
    /\/duel.*withSocketRuntime/,
  );
  const delegated =
    'import { load as loadBoard } from "./duel/route";' +
    router.replace('()=>import("./Board")', "()=>{ return loadBoard(); }");
  const resolve = (id, from, board) => {
    if (id === "./Lobby") return warm;
    if (id === "./duel/route")
      return 'let pending; export function load() { return pending ??= import("./Board"); }';
    if (id === "./Board" && from === "./duel/route") return board;
  };
  assert.deepEqual(
    checkSocketRoutes(delegated, (id, from) => resolve(id, from, warm)),
    [],
  );
  rejects(
    checkSocketRoutes(delegated, (id, from) =>
      resolve(id, from, "export const loader = () => null;"),
    ),
    /\/duel.*withSocketRuntime/,
  );
  rejects(
    checkSocketRoutes(
      router.replace('path:"/match/*"', 'path:"/lobby"'),
      () => warm,
    ),
    /\/match.*missing/,
  );
});

void test("the emitted entry graph excludes lazy engines, large loader modules and the historical databases", () => {
  const html =
    '<script src="/assets/home.js" type="module"></script><link href="/assets/react.js" crossorigin rel="modulepreload">';
  const chunks = {
    "assets/home.js": {
      imports: ["assets/react.js"],
      modules: ["src/main.tsx"],
    },
    "assets/react.js": {
      imports: [],
      modules: ["node_modules/react/index.js"],
    },
    "assets/sql-wasm-abcd.js": {
      imports: [],
      modules: ["node_modules/sql.js/dist/sql-wasm.wasm?url"],
    },
    "assets/vendor-sqlite-x.js": {
      imports: [],
      modules: ["node_modules/sql.js/dist/sql-wasm-browser.js"],
    },
  };
  const files = new Map([
    ["assets/home.js", Buffer.from('import"./react.js"')],
    ["assets/react.js", Buffer.from("export{}")],
    [
      "assets/sql-wasm-abcd.js",
      Buffer.from('const u="/assets/sql-wasm-a.wasm"; export {u as default};'),
    ],
    ["assets/sql-wasm-a.wasm", Buffer.from([0, 97, 115, 109])],
    ["assets/local-abc.cdb", Buffer.from("SQLite format 3\0")],
  ]);
  const run = (entry = html) =>
    checkBuildArtifacts({
      html: entry,
      chunks,
      files: [...files.keys()],
      read: (path) => files.get(path),
      databases: [{ name: "local.cdb", size: 16 }],
    });
  assert.deepEqual(run(), []);
  rejects(
    run(html + "<link HREF='/assets/pixi-ab.js' REL='modulepreload'>"),
    /modulepreload.*pixi/,
  );
  chunks["assets/react.js"].imports.push("assets/vendor-sqlite-x.js");
  rejects(run(), /entry.*SQLite/i);
  chunks["assets/react.js"].imports.length = 0;
  files.set(
    "assets/home.js",
    Buffer.from('const path = "/assets/local-abc.cdb";'),
  );
  rejects(run(), /entry.*local-abc.cdb/);
  files.set("assets/sql-wasm-abcd.js", Buffer.alloc(2048));
  rejects(run(), /sql-wasm-abcd.js.*2048/);
  files.delete("assets/local-abc.cdb");
  rejects(run(), /1103 database local.cdb.*separate/);
  files.set("neos-assets/sql-wasm.wasm", Buffer.alloc(1));
  rejects(run(), /neos-assets\/sql-wasm.wasm.*duplicate/);
});

void test("offline fixtures permit loopback on any test port and deny remote requests", async () => {
  const { isLocalFixtureUrl, offlineRequest } = await import(
    "../../scripts/ci/fixture-network.mjs"
  );
  for (const url of [
    "http://127.0.0.1:5173/neos",
    "https://[::1]:4173/assets",
    "ws://localhost:9000/room",
  ])
    assert.equal(isLocalFixtureUrl(url), true, url);
  for (const url of [
    "https://cards.example/api/v0/idChangelog.jsonp",
    "wss://room.example/game",
    "https://localhost.example/",
    "invalid",
  ])
    assert.equal(isLocalFixtureUrl(url), false, url);
  assert.equal(offlineRequest("https://future.example/api/v1/data"), "blocked");
  assert.equal(
    offlineRequest("https://cards.example/api/v0/idChangelog.jsonp"),
    "changelog",
  );
  assert.equal(
    offlineRequest("https://127.0.0.1:4173/assets/code.js"),
    "local",
  );
});
