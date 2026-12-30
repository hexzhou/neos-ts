import { useLayoutEffect } from "react";

/** 路由卸载后样式表仍会保留。只在页面切换时更新根节点，避免按后代变化重算布局。 */
export function useRootClass(name: string | undefined) {
  useLayoutEffect(() => {
    const root = document.getElementById("root");
    if (!root || !name) return;
    root.classList.add(name);
    return () => root.classList.remove(name);
  }, [name]);
}
