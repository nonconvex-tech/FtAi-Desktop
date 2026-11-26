import { RustHostError } from "@/services/rust/rust-client";

/** Rust 宿主协议方法的返回值，给模拟核心插件的测试用。 */
export const ok = <T>(value: T) => Promise.resolve(value);

/** Rust 宿主协议方法的失败：错误码同 0.12 的 remote，配 `mockRejectedValue` 用。同宿主协议，details 可以没有。 */
export const rustError = (code: string, details?: unknown) => new RustHostError(code, code, details);
