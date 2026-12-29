const path = require("node:path");
const { memberName } = require("../ci/estree.cjs");

module.exports = {
  meta: {
    messages: {
      sqlite:
        "Load sql.js on demand or in the database worker or local replay engine. Import a WebAssembly URL separately from the engine.",
      pixi: "Only PixiStage may statically load pixi.js. Use a type-only import or load the stage on demand.",
    },
  },
  create(context) {
    const file = path
      .relative(context.getCwd(), context.getFilename())
      .split(path.sep)
      .join("/");
    const sqliteAllowed =
      /\.worker\.[cm]?[jt]s$/.test(file) ||
      /^src\/api\/ocgcore\/localReplay[^/]*\.[cm]?[jt]s$/.test(file);
    const pixiAllowed = file.startsWith("src/ui/Duel/PlayMat/PixiStage/");
    function check(node, source) {
      if (typeof source?.value !== "string") return;
      if (
        (node.importKind ?? node.exportKind) === "type" ||
        (node.specifiers?.length &&
          node.specifiers.every(
            (part) => (part.importKind ?? part.exportKind) === "type",
          ))
      )
        return;
      if (
        !sqliteAllowed &&
        /^sql\.js(?:\/|$)/.test(source.value) &&
        !/\.wasm\?url$/.test(source.value)
      ) {
        context.report({ node: source, messageId: "sqlite" });
      }
      if (!pixiAllowed && /^pixi\.js(?:\/|$)/.test(source.value)) {
        context.report({ node: source, messageId: "pixi" });
      }
    }
    return {
      ImportDeclaration: (node) => check(node, node.source),
      ExportNamedDeclaration: (node) => check(node, node.source),
      ExportAllDeclaration: (node) => check(node, node.source),
      TSImportEqualsDeclaration: (node) =>
        check(node, node.moduleReference.expression),
      CallExpression(node) {
        if (
          node.callee.name === "require" ||
          memberName(node.callee) === "require"
        )
          check(node, node.arguments[0]);
      },
    };
  },
};
