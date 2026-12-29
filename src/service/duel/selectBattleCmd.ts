import type { ygopro } from "@/api";
import type { Container } from "@/container";

import { openActiveActions } from "./activeActions";
import { publishAgentPrompt } from "./agent/bridge";

export default (
  container: Container,
  message: ygopro.StocGameMessage.MsgSelectBattleCmd,
) => {
  container.context.matStore.clearAttack();
  openActiveActions(container, { source: "battle", message });
  publishAgentPrompt(container, "battle", message.player);
};
