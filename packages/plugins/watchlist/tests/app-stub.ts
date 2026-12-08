/**
 * 应用公开入口（`@ftai/plugin-sdk/app`）在单测里的替身，由 setup.ts 换上：日志记进 `logs`，图表词表与应用的取值一致。
 * 要看日志的用例直接引用本模块，拿到的与被替身的是同一份。
 */
export const logs: Array<{ level: string; scope: string; message: string; details: unknown[] }> = []

function record(level: string, scope: string) {
  return (message: string, ...details: unknown[]) => { logs.push({ level, scope, message, details }) }
}

export function createLogger(scope: string) {
  return { debug: record('debug', scope), info: record('info', scope), warn: record('warn', scope), error: record('error', scope) }
}

export const stockChartOptions = {
  candlePanes: ['VOL', 'AMOUNT', 'MACD', 'RSI', 'KDJ', 'WR', 'CCI', 'OBV', 'DMI', 'DMA'],
  intradayPanes: ['volumeRatio', 'MACD', 'RSI', 'KDJ'],
  maIndicators: ['MA5', 'MA10', 'MA20', 'MA30', 'MA60', 'MA250'],
  emaIndicators: ['EMA5', 'EMA10', 'EMA20', 'EMA60', 'EMA250'],
  volumeRatioBaseDays: 5,
}

/** 偏好替身：存在内存里，用例之间不共享时自行清空。 */
export const preferenceValues = new Map<string, unknown>()
export function preferences(featureId: string) {
  return {
    get: async (key: string, fallback: unknown) => preferenceValues.has(`${featureId}:${key}`) ? preferenceValues.get(`${featureId}:${key}`) : fallback,
    set: async (key: string, value: unknown) => { preferenceValues.set(`${featureId}:${key}`, value) },
  }
}
