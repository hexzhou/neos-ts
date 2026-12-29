const { memberName } = require("../ci/estree.cjs");

module.exports = {
  meta: {
    messages: {
      fixture:
        "Use the offline Playwright test fixture so unmatched requests cannot access the network.",
      network:
        "Use route.fallback(), continueLocalRoute(), fetchLocalRoute() or newOfflineContext() to preserve the offline network guard.",
    },
  },
  create(context) {
    const services = context.getSourceCode().parserServices;
    const checker = services?.program?.getTypeChecker();
    function isPlaywrightObject(node, name) {
      const native = services?.esTreeNodeToTSNodeMap?.get(node);
      if (!native || !checker) return false;
      const symbol = checker.getTypeAtLocation(native).getSymbol();
      return (
        symbol?.name === name &&
        symbol
          .getDeclarations()
          ?.some((decl) =>
            /[/\\]playwright[^/\\]*[/\\]/.test(decl.getSourceFile().fileName),
          )
      );
    }
    return {
      ImportDeclaration(node) {
        if (
          node.source.value === "@playwright/test" &&
          node.importKind !== "type" &&
          node.specifiers.some(
            (item) =>
              item.type !== "ImportSpecifier" ||
              (item.importKind !== "type" && item.imported.name === "test"),
          )
        ) {
          context.report({ node, messageId: "fixture" });
        }
      },
      CallExpression(node) {
        const name = memberName(node.callee);
        if (
          ((name === "continue" || name === "fetch") &&
            isPlaywrightObject(node.callee.object, "Route")) ||
          (name === "connectToServer" &&
            isPlaywrightObject(node.callee.object, "WebSocketRoute")) ||
          ((name === "newContext" || name === "newPage") &&
            isPlaywrightObject(node.callee.object, "Browser"))
        ) {
          context.report({ node, messageId: "network" });
        }
      },
    };
  },
};
