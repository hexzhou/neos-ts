const activePresentations = new Set<() => void>();

export function registerPresentationSettlement(finish: () => void) {
  activePresentations.add(finish);
  return () => {
    activePresentations.delete(finish);
  };
}

/** Complete only visuals and waits; protocol continuations still run normally. */
export function settleInFlightPresentation() {
  activePresentations.forEach((finish) => finish());
}
