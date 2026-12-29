import { createRequire } from "node:module";
import { compileFunction } from "node:vm";

/** Run an esbuild CommonJS bundle in memory with the fixture's module paths. */
export function loadCjsBundle<T extends object>(
  code: string,
  filename: string,
): T {
  const module = { exports: {} };
  const run = compileFunction(code, ["require", "module", "exports"], {
    filename,
  });
  run(createRequire(filename), module, module.exports);
  return module.exports as T;
}
