import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildGraphFile, checkBuildArtifacts } from "./ci/build-artifacts.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.resolve(root, process.argv[2] ?? "dist");
const inputs = path.join(root, "src/assets/1103");
if (
  !["index.html", buildGraphFile].every((file) =>
    existsSync(path.join(dist, file)),
  )
) {
  console.error(
    "Missing production index or build graph in " +
      dist +
      ". Run npm run build first.",
  );
  process.exitCode = 1;
} else {
  const read = (file) => readFileSync(path.join(dist, file));
  const errors = checkBuildArtifacts({
    html: read("index.html").toString(),
    chunks: JSON.parse(read(buildGraphFile).toString()),
    files: readdirSync(dist, { withFileTypes: true, recursive: true })
      .filter((item) => item.isFile())
      .map((item) =>
        path
          .relative(dist, path.join(item.parentPath, item.name))
          .split(path.sep)
          .join("/"),
      ),
    databases: readdirSync(inputs)
      .filter((name) => name.endsWith(".cdb"))
      .map((name) => ({ name, size: statSync(path.join(inputs, name)).size })),
    read,
  });
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else
    console.log("Production entry, SQLite WebAssembly and 1103 assets passed.");
}
