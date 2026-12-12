// 控制台、弹窗和中继使用同一组取值。旧版本未保存设置时沿用原来的 4 个任务。
export const defaultParallelLimit = 4;
export const maxParallelLimit = 16;

export function isParallelLimit(value) {
  return Number.isInteger(value) && value >= 1 && value <= maxParallelLimit;
}

export function parallelLimitOrDefault(value) {
  return isParallelLimit(value) ? value : defaultParallelLimit;
}
