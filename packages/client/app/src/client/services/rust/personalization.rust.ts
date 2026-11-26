/**
 * 个性化：Rust 宿主的核心插件 personalization（宿主协议 `ftaiPersonalization.*`，apps/rust-host/plugins/personalization）。
 * 回复风格存在 `FTAI_HOST_HOME/personalization.json`，个人说明是 `FTAI_HOST_HOME/AGENTS.md`。失败抛 `RustHostError`，
 * 错误码是 `ftai-personalization/*`。
 */
import type { Personalization, UserInstructions } from "@/types/host/personalization";
import { rustRequest } from "./rust-client";

export const ftaiPersonalization = {
  get: (): Promise<Personalization> => rustRequest("ftaiPersonalization.get"),
  set: (settings: Personalization): Promise<Personalization> => rustRequest("ftaiPersonalization.set", { settings }),
  instructions: (): Promise<UserInstructions> => rustRequest("ftaiPersonalization.instructions"),
  setInstructions: (content: string): Promise<UserInstructions> =>
    rustRequest("ftaiPersonalization.setInstructions", { content }),
};
