/** 生成带前缀的随机 id */
export function genId(prefix = "") {
  return prefix + Math.random().toString(36).slice(2, 10);
}

/** 当前时间戳（毫秒） */
export function nowMs() {
  return Date.now();
}
