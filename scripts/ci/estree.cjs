function memberName(node) {
  if (node?.type !== "MemberExpression") return undefined;
  return node.computed ? node.property.value : node.property.name;
}

function unwrap(node) {
  while (
    [
      "ChainExpression",
      "TSAsExpression",
      "TSSatisfiesExpression",
      "TSNonNullExpression",
    ].includes(node?.type)
  ) {
    node = node.expression;
  }
  return node;
}

function findDefinition(context, name) {
  for (let scope = context.getScope(); scope; scope = scope.upper) {
    if (scope.set.has(name)) return scope.set.get(name).defs[0];
  }
}

function children(context, node) {
  return (context.getSourceCode().visitorKeys[node.type] ?? []).flatMap(
    (key) => node[key] ?? [],
  );
}

module.exports = { memberName, unwrap, findDefinition, children };
