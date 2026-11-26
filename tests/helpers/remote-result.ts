/** 宿主 remote 调用的结果（`RemoteResult`），给模拟宿主插件的测试用。 */
export const ok = <T>(value: T) => Promise.resolve({ ok: true as const, value });

export const fail = (code: string, details: unknown = {}) => Promise.resolve({ ok: false as const, error: { code, message: code, details } });
