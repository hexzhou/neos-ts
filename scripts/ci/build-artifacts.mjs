import { posix as path } from "node:path";

export const buildGraphFile = ".ci-build-graph.json";

function portableModuleId(id, root) {
  const name = id.replaceAll("\\", "/");
  const dependencies = name.indexOf("/node_modules/");
  if (dependencies >= 0) return name.slice(dependencies + 1);
  const project = root.replaceAll("\\", "/") + "/";
  if (name.includes(project)) return name.replace(project, "");
  if (path.isAbsolute(name)) return path.basename(name);
  return name;
}

// The Vite plugin records actual Rollup module membership and static imports.
// Chunk or minified variable names alone do not show what the browser downloads.
export function buildGraph(root) {
  return {
    name: "neos-build-graph",
    generateBundle(_options, bundle) {
      const chunks = {};
      for (const [file, item] of Object.entries(bundle)) {
        if (item.type !== "chunk") continue;
        chunks[file] = {
          imports: item.imports,
          modules: item.moduleIds.map((id) => portableModuleId(id, root)),
          assets: [
            ...new Set([
              ...item.referencedFiles,
              ...(item.viteMetadata?.importedAssets ?? []),
            ]),
          ].sort(),
        };
      }
      this.emitFile({
        type: "asset",
        fileName: buildGraphFile,
        source: JSON.stringify(chunks),
      });
    },
  };
}

function entryTags(html) {
  return [
    ...html
      .replace(/<!--[\s\S]*?-->/g, "")
      .matchAll(/<(script|link)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi),
  ].flatMap(([, tag, text]) => {
    const attrs = new Map(
      [
        ...text.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g),
      ].map(([, name, dq, sq, unquoted]) => [
        name.toLowerCase(),
        dq ?? sq ?? unquoted,
      ]),
    );
    if (
      tag.toLowerCase() === "link" &&
      attrs.get("rel")?.toLowerCase().split(/\s+/).includes("modulepreload") &&
      attrs.has("href")
    )
      return [{ preload: true, url: attrs.get("href") }];
    if (
      tag.toLowerCase() === "script" &&
      attrs.get("type")?.toLowerCase() === "module" &&
      attrs.has("src")
    )
      return [{ preload: false, url: attrs.get("src") }];
    return [];
  });
}

const sqlUrl = (module) => /(?:^|\/)sql\.js\/.*\.wasm\?url$/.test(module);
function lazyModule(module) {
  if (sqlUrl(module) || /(?:^|\/)sql\.js\//.test(module)) return "SQLite";
  if (/(?:^|\/)(?:pixi\.js|@pixi|PixiStage)\//.test(module)) return "PixiJS";
  if (/(?:localReplayEngine|format1103|\.cdb(?:\?|$))/i.test(module))
    return "local replay / 1103";
}

export function checkBuildArtifacts({ html, chunks, files, read, databases }) {
  const errors = [];
  const available = new Set(files);
  const entries = entryTags(html);
  if (!entries.some((tag) => !tag.preload))
    errors.push("index.html has no module entry script");
  const initial = new Set();
  function visit(file) {
    if (initial.has(file)) return;
    initial.add(file);
    const chunk = chunks[file];
    if (!chunk || !available.has(file)) {
      errors.push("entry references a missing chunk: " + file);
      return;
    }
    for (const id of chunk.modules) {
      const reason = lazyModule(id);
      if (reason)
        errors.push(
          "entry chunk " + file + " contains lazy " + reason + " module " + id,
        );
    }
    chunk.imports.forEach(visit);
  }
  for (const { preload, url } of entries) {
    let pathname = url;
    try {
      pathname = new URL(url, "https://build.invalid/").pathname;
    } catch {
      // Keep raw pathname when malformed.
    }
    if (
      preload &&
      /sqlite|sql-wasm|pixi|localReplayEngine|format1103|\.cdb/i.test(pathname)
    )
      errors.push("index.html modulepreload loads a lazy resource: " + url);
    const file = Object.keys(chunks).find(
      (key) => pathname.endsWith("/" + key) || pathname === key,
    );
    if (!file)
      errors.push(
        "index.html references a module absent from the build graph: " + url,
      );
    else visit(file);
  }

  const wrapper = Object.entries(chunks).filter(([, chunk]) =>
    chunk.modules.some(sqlUrl),
  );
  if (!wrapper.length)
    errors.push("no standalone sql-wasm URL module was emitted");
  const wasm = files.filter((file) =>
    /(?:^|\/)sql-wasm-[^/]+\.wasm$/.test(file),
  );
  for (const [file, chunk] of wrapper) {
    const contents = available.has(file) && read(file);
    if (!contents || contents.length >= 2048)
      errors.push(file + " must be smaller than 2048 bytes");
    if (
      chunk.modules.some((module) => !sqlUrl(module)) ||
      chunk.imports.length ||
      !contents ||
      !wasm.some((asset) => contents.includes(path.basename(asset)))
    ) {
      errors.push(
        file + " must only export the emitted SQLite WebAssembly URL",
      );
    }
  }
  if (available.has("neos-assets/sql-wasm.wasm"))
    errors.push(
      "neos-assets/sql-wasm.wasm is a duplicate; remove the legacy copy",
    );

  if (!databases.length) errors.push("no 1103 SQLite database inputs found");
  const emitted = [];
  for (const { name, size } of databases) {
    const matches = files.filter(
      (file) =>
        file.startsWith("assets/") &&
        path.extname(file) === ".cdb" &&
        path.basename(file).startsWith(path.basename(name, ".cdb") + "-"),
    );
    if (
      matches.length !== 1 ||
      read(matches[0]).length !== size ||
      !read(matches[0]).subarray(0, 16).equals(Buffer.from("SQLite format 3\0"))
    ) {
      errors.push(
        "1103 database " +
          name +
          " must be emitted as one separate SQLite asset",
      );
    }
    emitted.push(...matches);
  }
  for (const file of initial) {
    if (!available.has(file)) continue;
    const contents = read(file);
    for (const asset of emitted)
      if (
        chunks[file]?.assets?.includes(asset) ||
        contents.includes(path.basename(asset))
      ) {
        errors.push(
          "entry chunk " + file + " references 1103 database " + asset,
        );
      }
  }
  return errors;
}
