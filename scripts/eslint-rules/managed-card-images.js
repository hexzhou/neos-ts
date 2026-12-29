const {
  children,
  findDefinition,
  memberName,
  unwrap,
} = require("../ci/estree.cjs");
const cardRoots = new Set(["releaseResource", "preReleaseResource"]);

module.exports = {
  meta: {
    messages: {
      managed:
        "Render card artwork through YgoCard and the card image registry, which share CORS requests.",
    },
  },
  create(context) {
    function isCardRoot(value, seen) {
      const node = unwrap(value);
      if (cardRoots.has(memberName(node))) return true;
      if (node?.type !== "Identifier" || seen.has(node)) return false;
      if (cardRoots.has(node.name)) return true;
      seen.add(node);
      const def = findDefinition(context, node.name)?.node;
      return (
        isCardRoot(def?.init, seen) ||
        (def?.id?.type === "ObjectPattern" &&
          def.id.properties.some(
            (p) => cardRoots.has(p.key?.name) && p.value?.name === node.name,
          ))
      );
    }
    function usesRoot(value, seen = new Set()) {
      const node = unwrap(value);
      if (!node || seen.has(node)) return false;
      if (memberName(node) === "img" && isCardRoot(node.object, new Set()))
        return true;
      seen.add(node);
      if (node.type === "Identifier") {
        const def = findDefinition(context, node.name)?.node;
        if (usesRoot(def?.init, seen)) return true;
        if (def?.id?.type === "ObjectPattern") {
          for (const { key, value } of def.id.properties) {
            if (
              key?.name === "img" &&
              value?.name === node.name &&
              isCardRoot(def.init, new Set())
            )
              return true;
            if (
              cardRoots.has(key?.name) &&
              value?.type === "ObjectPattern" &&
              value.properties.some(
                (p) => p.key?.name === "img" && p.value?.name === node.name,
              )
            )
              return true;
          }
        }
      }
      return children(context, node).some((child) => usesRoot(child, seen));
    }
    return {
      JSXAttribute(node) {
        if (
          node.parent.name.name === "img" &&
          ["src", "srcSet"].includes(node.name.name) &&
          usesRoot(node.value?.expression)
        ) {
          context.report({ node, messageId: "managed" });
        }
      },
    };
  },
};
