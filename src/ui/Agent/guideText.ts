import guidePrompt from "./guide.md?raw";

/** Agent CDP 参考文档完整纯文本（零 React / UI 依赖）。 */
export const AGENT_GUIDE_TEXT = guidePrompt.trim();

let currentGuideText = AGENT_GUIDE_TEXT;

/** 允许页面或外部测试同步更新当前共享帮助文本（runtime 加载前后一致生效）。 */
export function setAgentGuideText(text: string): void {
  currentGuideText = text;
}

/** 按二级标题切分完整帮助章节，每次返回独立数组副本。 */
export function getAgentHelpSections(text = currentGuideText): string[] {
  return text.trim().split(/\n(?=## )/);
}
