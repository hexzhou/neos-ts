/** 仅在桌面版 Chrome 中暴露本地 CDP Agent 接口，移动端保持零加载。 */
export function supportsAgent() {
  return (
    /Chrome\//.test(navigator.userAgent) &&
    !/Mobile|Android/.test(navigator.userAgent)
  );
}
