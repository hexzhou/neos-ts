import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkConfig,
  checkGalleryStyles,
  checkLocales,
  checkPalette,
  checkSocketRoutes,
} from "./ci/invariants.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (relative) => readFileSync(path.resolve(root, relative), "utf8");
const json = (file) => JSON.parse(read(file));
const errors = [];
const require = createRequire(import.meta.url);
const packageVersion = json("package.json").devDependencies.tsrs;
const locked = json("package-lock.json").packages;
const installed = require("tsrs/package.json");
const optional = installed.optionalDependencies;
if (
  packageVersion !== installed.version ||
  locked[""].devDependencies.tsrs !== packageVersion ||
  locked["node_modules/tsrs"].version !== packageVersion ||
  Object.keys(locked["node_modules/tsrs"].optionalDependencies ?? {}).length !==
    Object.keys(optional).length
) {
  errors.push(
    "Align the installed TSRS package, package.json and package-lock.json",
  );
}
for (const [name, version] of Object.entries(optional)) {
  const native = locked["node_modules/" + name];
  if (
    version !== packageVersion ||
    locked["node_modules/tsrs"].optionalDependencies?.[name] !== version ||
    native?.version !== version ||
    !native.optional ||
    !native.os?.length ||
    !native.cpu?.length
  ) {
    errors.push(
      "package-lock.json must pin the TSRS native package " +
        name +
        "@" +
        version,
    );
  }
}

const languages = readdirSync(path.join(root, "src/ui/I18N/Source"), {
  withFileTypes: true,
}).filter((entry) => entry.isDirectory());
for (const language of ["Chinese", "English", "Japanese", "Brazilian"]) {
  if (!languages.some((entry) => entry.name === language))
    errors.push("Missing locale " + language);
}
errors.push(
  ...checkLocales(
    Object.fromEntries(
      languages.map(({ name }) => [
        name,
        json("src/ui/I18N/Source/" + name + "/translation.json"),
      ]),
    ),
  ),
);
errors.push(
  ...checkConfig(json("neos.config.json"), json("neos.config.prod.json")),
);

const styles = readdirSync(path.join(root, "src"), {
  recursive: true,
  withFileTypes: true,
}).filter((entry) => entry.isFile() && entry.name.endsWith(".scss"));
for (const entry of styles) {
  const file = path.relative(root, path.join(entry.parentPath, entry.name));
  try {
    errors.push(...checkGalleryStyles(read(file), file));
  } catch (error) {
    errors.push(file + ": " + error.message);
  }
}
const playmat = "src/ui/Duel/PlayMat/";
errors.push(
  ...checkPalette(
    read(playmat + "palette.ts"),
    read(playmat + "Mat/index.module.scss"),
    read(playmat + "PixiStage/stageRenderer.ts"),
  ),
);
const routerFile = "src/ui/NeosRouter.tsx";
const resolveModule = (id, from) =>
  id.startsWith("@/")
    ? "src/" + id.slice(2)
    : path.join(path.dirname(from), id);
errors.push(
  ...checkSocketRoutes(read(routerFile), (id, from) => {
    const base = resolveModule(
      id,
      from ? resolveModule(from, routerFile) : routerFile,
    );
    for (const candidate of [
      base,
      base + ".tsx",
      base + ".ts",
      path.join(base, "index.tsx"),
      path.join(base, "index.ts"),
    ]) {
      if (/\.tsx?$/.test(candidate) && existsSync(path.join(root, candidate)))
        return read(candidate);
    }
  }),
);

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    "Repository invariants passed (" +
      styles.length +
      " stylesheets, " +
      languages.length +
      " locales).",
  );
