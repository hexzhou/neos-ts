import { randomUUID } from "node:crypto";

import react from "@vitejs/plugin-react";
import path from "path";
import { defineConfig, type Plugin } from "vite";
import arraybuffer from "vite-plugin-arraybuffer";
import sassDts from "vite-plugin-sass-dts";
import svgr from "vite-plugin-svgr";
import tsconfigPaths from "vite-tsconfig-paths";
import ydkLoader from "vite-ydk-loader";

import { buildGraph } from "./scripts/ci/build-artifacts.mjs";
import { latestScripts } from "./scripts/mycard-replay-scripts.mjs";

// Register the emitted manifest before distributing this exact browser build.
const release = "neos-" + randomUUID();
function replayScripts(): Plugin {
  let bundle: Awaited<ReturnType<typeof latestScripts>> | undefined;
  let fileName: string;
  return {
    name: "mycard-replay-scripts",
    async config(_, { command }) {
      if (command === "build") bundle = await latestScripts();
      fileName =
        "assets/" + (bundle?.hash ?? release) + "/script-zip/script.zip";
      return {
        define: {
          "import.meta.env.NEOS_REPLAY_SCRIPT": JSON.stringify(fileName),
        },
      };
    },
    generateBundle() {
      if (bundle)
        this.emitFile({ type: "asset", fileName, source: bundle.source });
    },
    configureServer(server) {
      // Keep server startup and diagnostic runs independent of remote resources.
      let pending: ReturnType<typeof latestScripts> | undefined;
      server.middlewares.use(
        server.config.base + fileName,
        (_req, res, next) => {
          (pending ??= latestScripts())
            .then(({ source }) => {
              res.setHeader("Content-Type", "application/zip");
              res.setHeader("Content-Length", source.length);
              res.end(source);
            })
            .catch((error: unknown) => {
              pending = undefined;
              next(error);
            });
        },
      );
    },
  };
}

function browserOcgCore(): Plugin {
  const id = "\0neos-ocgcore-node-module";
  return {
    name: "neos-ocgcore-browser",
    enforce: "pre",
    resolveId(source, importer) {
      // The Emscripten module only imports this from its Node branch. Provide
      // a browser stub here; Node replay tools still use the real module.
      if (
        source === "module" &&
        importer?.replaceAll("\\", "/").includes("/koishipro-core.js/") &&
        importer.endsWith("/libocgcore.mjs")
      )
        return id;
      return undefined;
    },
    load(source) {
      return source === id
        ? 'export function createRequire() { throw Error("The OCG core Node entry point is unavailable in the browser"); }'
        : undefined;
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  cacheDir: path.resolve(__dirname, ".vite-cache"),
  // 开发服务器和构建使用同一份子模块资源，保持场地图 URL 与现有部署兼容。
  define: {
    "import.meta.env.NEOS_DIAGNOSTICS_RELEASE": JSON.stringify(release),
  },
  publicDir: path.resolve(__dirname, "./neos-filed/artwork/public"),
  // 录像演算也通过资源代理加载脚本，需要解析共享模块中的 @/config。
  worker: { format: "es", plugins: [browserOcgCore(), tsconfigPaths()] },
  // 只从主入口扫描预打包依赖，显式纳入 pixi.js 消除开发态首次进入决斗盘时的数百个 ESM 子模块瀑布请求。
  optimizeDeps: {
    entries: ["index.html"],
    include: ["koishipro-core.js", "pixi.js"],
  },
  plugins: [
    browserOcgCore(),
    buildGraph(__dirname),
    replayScripts(),
    {
      name: "home-screen-manifest",
      // The manifest's start URL and scope resolve against the player origin, even in CDN builds.
      transformIndexHtml() {
        return [
          {
            tag: "link",
            attrs: { rel: "manifest", href: "/neos-assets/manifest.json" },
          },
        ];
      },
    },
    {
      name: "diagnostics-release",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "diagnostics-release.json",
          source: JSON.stringify({ release }),
        });
      },
    },
    react(),
    svgr(),
    ydkLoader(),
    arraybuffer(),
    tsconfigPaths(),
    sassDts({
      enabledMode: ["development"],
      sourceDir: path.resolve(__dirname, "./src"),
    }),
  ],
  resolve: {
    alias: {
      // 预打包会改变内核模块的位置，显式打包其配套 WASM 并提供加载地址。
      "koishipro-core-assets": path.resolve(
        __dirname,
        "node_modules/koishipro-core.js/dist/vendor/wasm_esm",
      ),
    },
    extensions: [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json", ".ydk"],
  },
  build: {
    // The on-demand PixiJS chunk is currently about 525 kB. The build graph
    // separately rejects lazy engine code in the entry, regardless of size.
    chunkSizeWarningLimit: 540,
    rollupOptions: {
      output: {
        // 按稳定依赖边界拆分严格无环的 vendor chunk，确保首屏应用入口轻量且路由懒加载生效。
        manualChunks(id) {
          if (
            id.includes("commonjsHelpers") ||
            /node_modules\/(@babel\/runtime|react|react-dom|scheduler|react-router|react-router-dom|@remix-run\/router)\//.test(
              id,
            )
          ) {
            return "vendor-react";
          }
          if (!id.includes("node_modules/")) return;
          if (
            /node_modules\/(rc-[^/]+|@rc-component\/[^/]+|@ant-design\/[^/]+|@ctrl\/tinycolor|resize-observer-polyfill|dom-align|classnames|compute-scroll-into-view|scroll-into-view-if-needed)\//.test(
              id,
            )
          ) {
            return "vendor-ui";
          }
          if (/node_modules\/(i18next|react-i18next)\//.test(id)) {
            return "vendor-i18n";
          }
          if (/node_modules\/sql\.js\//.test(id)) {
            // 冷启动时主线程只向 Worker 传递 WASM 地址，不能连带加载引擎。
            if (id.endsWith(".wasm?url")) return;
            return "vendor-sqlite";
          }
          if (/node_modules\/(ygopro-[^/]+|@cjser\/lzma1)\//.test(id)) {
            return "vendor-protocol";
          }
          if (
            /node_modules\/(lodash-es|fuse\.js|valtio|proxy-compare|idb-keyval|eventemitter3|uuid|cookies-ts)\//.test(
              id,
            )
          ) {
            return "vendor-utils";
          }
          return undefined;
        },
      },
    },
  },
});
