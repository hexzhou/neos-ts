export interface ChainTopology {
  code: number;
  cardUuid?: string;
  targets?: readonly string[];
}

export function changesChainTopology(
  path: readonly (string | symbol)[],
): boolean {
  const field = path[2];
  return (
    field === undefined ||
    field === "code" ||
    field === "cardUuid" ||
    field === "targets"
  );
}

/** Status flashes do not create a new set of links on the board. */
export function readChainTopology(
  previous: readonly ChainTopology[],
  next: readonly ChainTopology[],
): readonly ChainTopology[] {
  if (
    previous.length === next.length &&
    next.every((chain, index) => {
      const old = previous[index];
      return (
        old.code === chain.code &&
        old.cardUuid === chain.cardUuid &&
        old.targets === chain.targets
      );
    })
  )
    return previous;
  return next.map(({ code, cardUuid, targets }) => ({
    code,
    cardUuid,
    targets,
  }));
}
