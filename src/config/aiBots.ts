import {
  type AIBotMeta,
  aiBotMetas,
  getAIPassword,
  listAIBotMetas,
} from "./aiBotMeta";
import catalog from "./aiBots.json";

// 与 WindBot 的 bots.json 和对应 YDK 同步；元数据复用轻量 aiBotMeta.ts，卡组表来自 JSON。
export const aiBots = catalog.bots.map((bot, index) => ({
  ...bot,
  ...(aiBotMetas[index] ?? {}),
}));
export type AIBot = (typeof aiBots)[number];

export { type AIBotMeta, aiBotMetas, getAIPassword, listAIBotMetas };
