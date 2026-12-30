import { useLayoutEffect, useState } from "react";

/** Keep the contents and focus target through the close transition. */
export function useDuelDrawerPresence(open: boolean) {
  const [present, setPresent] = useState(open);
  useLayoutEffect(() => {
    if (open) setPresent(true);
  }, [open]);
  return { present: open || present, afterOpenChange: setPresent };
}
