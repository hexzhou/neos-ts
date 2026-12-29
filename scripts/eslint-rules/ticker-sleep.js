const { findDefinition, memberName, unwrap } = require("../ci/estree.cjs");

module.exports = {
  meta: {
    messages: {
      sleeping:
        "Keep shared and system Pixi tickers asleep; the duel stage schedules frames on demand.",
    },
  },
  create(context) {
    function globalTicker(target) {
      const node = unwrap(target);
      if (!["shared", "system"].includes(memberName(node))) return false;
      const owner = unwrap(node.object);
      return (
        owner.name === "Ticker" ||
        memberName(owner) === "Ticker" ||
        findDefinition(context, owner.name)?.node.imported?.name === "Ticker"
      );
    }
    return {
      AssignmentExpression(node) {
        const left = unwrap(node.left);
        if (
          memberName(left) === "autoStart" &&
          globalTicker(left.object) &&
          !(node.operator === "=" && unwrap(node.right)?.value === false)
        ) {
          context.report({ node, messageId: "sleeping" });
        }
      },
    };
  },
};
