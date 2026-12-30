import { useMemo } from "react";

import type { CardSelectionProcess } from "@/stores/cardSelectionProcess";
import type { CardSelectionOption } from "@/stores/cardSelectionTypes";

/** Keep option callbacks stable and bound to the question that rendered them. */
export function useDisplayedSelectionControls(
  process: CardSelectionProcess<CardSelectionOption>,
  requestId: number,
  request: object | undefined,
) {
  return useMemo(
    () => process.controls(requestId),
    [process, requestId, request],
  );
}
