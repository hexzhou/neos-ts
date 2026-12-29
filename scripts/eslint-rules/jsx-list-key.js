const {
  children,
  findDefinition,
  memberName,
  unwrap,
} = require("../ci/estree.cjs");

const functions = new Set([
  "ArrowFunctionExpression",
  "FunctionDeclaration",
  "FunctionExpression",
]);
const keyOf = (opening) =>
  opening.attributes.find((attr) => attr.name?.name === "key");

module.exports = {
  meta: {
    messages: {
      missing:
        "Give each JSX item returned by a list callback a key. Use a keyed Fragment for grouped items.",
      cardId:
        "DeckCard IDs can repeat across card sources or slots. Include a stable source or slot in the key.",
    },
  },
  create(context) {
    function checkResult(result) {
      const node = unwrap(result);
      switch (node?.type) {
        case "JSXElement":
          if (!keyOf(node.openingElement))
            context.report({ node: node.openingElement, messageId: "missing" });
          break;
        case "JSXFragment":
          context.report({ node: node.openingFragment, messageId: "missing" });
          break;
        case "ConditionalExpression":
          checkResult(node.consequent);
          checkResult(node.alternate);
          break;
        case "LogicalExpression":
          if (node.operator !== "&&") checkResult(node.left);
          checkResult(node.right);
          break;
        case "ArrayExpression":
          node.elements.forEach(checkResult);
          break;
      }
    }
    function returns(node) {
      if (node.type === "ReturnStatement") checkResult(node.argument);
      else if (!functions.has(node.type))
        children(context, node).forEach(returns);
    }
    function idOnly(value, seen = new Set()) {
      const node = unwrap(value);
      if (!node || seen.has(node)) return false;
      seen.add(node);
      if (memberName(node) === "id") return true;
      if (node.type === "TemplateLiteral" && node.expressions.length === 1) {
        return idOnly(node.expressions[0], seen);
      }
      if (node.type === "BinaryExpression" && node.operator === "+") {
        return (
          (node.left.type === "Literal" && idOnly(node.right, seen)) ||
          (node.right.type === "Literal" && idOnly(node.left, seen))
        );
      }
      if (node.type !== "Identifier") return false;
      const declaration = findDefinition(context, node.name)?.node;
      return declaration?.id?.type === "ObjectPattern"
        ? declaration.id.properties.some(
            (prop) => prop.key?.name === "id" && prop.value?.name === node.name,
          )
        : idOnly(declaration?.init, seen);
    }
    return {
      CallExpression(node) {
        const name = memberName(node.callee);
        const callback =
          name === "map" || name === "flatMap"
            ? node.arguments[0]
            : name === "from" && node.callee.object.name === "Array"
            ? node.arguments[1]
            : undefined;
        if (!functions.has(callback?.type)) return;
        if (callback.body.type === "BlockStatement") returns(callback.body);
        else checkResult(callback.body);
      },
      JSXOpeningElement(node) {
        const name = node.name.name ?? node.name.property?.name;
        const imported = findDefinition(context, name)?.node.imported?.name;
        if (name !== "DeckCard" && imported !== "DeckCard") return;
        const key = keyOf(node);
        if (idOnly(key?.value?.expression))
          context.report({ node: key, messageId: "cardId" });
      },
    };
  },
};
