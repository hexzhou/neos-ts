import { sendSelectMultiResponse, sendSelectSingleResponse } from "@/api";
import type { Container } from "@/container";
import { isCurrent } from "@/container/compat";
import { preloadDuelCardCodes } from "@/infra/duelImageWarmup";

import {
  CardSelectionProcess,
  type SelectionCompletion,
} from "./cardSelectionProcess";
import type {
  CardSelectionOption,
  CardSelectionRequest,
} from "./cardSelectionTypes";
import { type DuelScope, uiScope } from "./duelDialogs";

function createSelection(scope: DuelScope) {
  const process = new CardSelectionProcess<CardSelectionOption>(
    scope.events.notifyDuelAction,
  );
  scope.register(() => process.reset());
  return process;
}
export const duelSelection = uiScope.use(createSelection);
export function selectionFor(container: Container) {
  return container.context.scope.use(createSelection);
}
// A synchronous response can open a different prompt before cleanup runs.
export function selectionHintCleanup(
  mat: Container["context"]["matStore"],
  scope = uiScope,
) {
  const owner = scope.version;
  const { esHint, esSelectHint } = mat.hint;
  return () => {
    if (owner !== scope.version) return;
    // A later HINT can arrive before the next question.
    if (mat.hint.esHint === esHint) mat.hint.esHint = undefined;
    if (mat.hint.esSelectHint === esSelectHint)
      mat.hint.esSelectHint = undefined;
  };
}

export function openCardSelection(
  container: Container,
  options: CardSelectionRequest<CardSelectionOption>,
  field?: { refresh(): void; close(): void },
) {
  const { scope } = container.context;
  scope.version++;
  if (!container.context.headless) {
    const preloadCodes: number[] = [];
    for (const item of options.mustSelects) preloadCodes.push(item.meta.id);
    for (const item of options.selectables) preloadCodes.push(item.meta.id);
    if (options.selecteds) {
      for (const item of options.selecteds) preloadCodes.push(item.meta.id);
    }
    preloadDuelCardCodes(preloadCodes, "high");
  }
  const clearHints = selectionHintCleanup(container.context.matStore, scope);
  return selectionFor(container).open(
    options,
    (result) => respondToCardSelection(container, result),
    {
      allowExcess: !field,
      preselect: !field,
      eligible: () =>
        isCurrent(container) &&
        !container.conn.cancelled &&
        !container.conn.isClosed(),
      refresh: field?.refresh,
      close() {
        clearHints();
        field?.close();
      },
    },
  );
}

function respondToCardSelection(
  container: Container,
  result: SelectionCompletion<CardSelectionOption>,
) {
  // reset 没有协议响应；断线后的完成回调也只清理提示，不再发送数据。
  if (!result.response || container.conn.cancelled || container.conn.isClosed())
    return false;
  if (result.response.kind === "single")
    return sendSelectSingleResponse(container.conn, result.response.value);
  return sendSelectMultiResponse(container.conn, result.response.values);
}
