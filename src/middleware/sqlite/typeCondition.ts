export type TypeMatch = "any" | "all";

// Each option is one flag. A matching card may also carry other flags.
export function typeCondition(types: number[], match: TypeMatch = "any") {
  return types
    .map((type) => `(type & ${type}) > 0`)
    .join(match === "all" ? " AND " : " OR ");
}

// 单标志用一次掩码比较。复合选项中只需命中任一位，与 SQL 每个子句一致。
export function matchesType(
  value: number | undefined,
  types: number[],
  mask: number,
  slow: boolean,
  all: boolean,
) {
  if (value === undefined) return false;
  if (!slow) return all ? (value & mask) === mask : (value & mask) !== 0;
  // 只在异常标志或复合掩码下逐项检查，不在热循环中分配回调。
  for (let i = 0; i < types.length; i++) {
    if (((value & types[i]) !== 0) !== all) return !all;
  }
  return all;
}
