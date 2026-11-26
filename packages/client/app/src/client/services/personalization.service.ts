/**
 * 个性化：回复风格与个人说明，都由 Rust 宿主的核心插件 personalization 保存（docs/features/personalization.md）。回复风格改了之后，
 * 进行中的对话下一步起生效；个人说明是 `FTAI_HOST_HOME/AGENTS.md`，由工作区说明交给模型。
 */
import type { Personalization, UserInstructions } from "@/types/host/personalization";
import { ftaiPersonalization } from "./rust/personalization.rust";
import { RustHostError } from "./rust/rust-client";

export type { BaseStyle, Personalization, TraitLevel, UserInstructions } from "@/types/host/personalization";

/**
 * 宿主拒绝的原因：`stateUnreadable`（`personalization.json` 读不了，`detail` 是原因）、`instructionsTooLong`
 * （`detail` 是上限字符数）、`instructionsNotFile`（路径是链接或目录）、`failed`（其余失败，连接断开等）。
 */
export type PersonalizationErrorCode = "stateUnreadable" | "instructionsTooLong" | "instructionsNotFile" | "failed";

export class PersonalizationError extends Error {
  constructor(readonly code: PersonalizationErrorCode, readonly detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "PersonalizationError";
  }
}

const CODES: Record<string, PersonalizationErrorCode> = {
  "ftai-personalization/state-unreadable": "stateUnreadable",
  "ftai-personalization/instructions-too-long": "instructionsTooLong",
  "ftai-personalization/instructions-not-file": "instructionsNotFile",
};

/** 宿主的失败（`RustHostError`）翻成 {@link PersonalizationError}，其余（如中止）原样抛。 */
async function rescue<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (!(error instanceof RustHostError)) throw error;
    const details = error.details as { reason?: unknown; maxChars?: unknown } | undefined;
    const detail = typeof details?.reason === "string" ? details.reason : typeof details?.maxChars === "number" ? String(details.maxChars) : "";
    throw new PersonalizationError(CODES[error.code] ?? "failed", detail);
  }
}

export const personalizationService = {
  get: (): Promise<Personalization> => rescue(ftaiPersonalization.get()),
  set: (settings: Personalization): Promise<Personalization> => rescue(ftaiPersonalization.set(settings)),
  instructions: (): Promise<UserInstructions> => rescue(ftaiPersonalization.instructions()),
  setInstructions: (content: string): Promise<UserInstructions> => rescue(ftaiPersonalization.setInstructions(content)),
};
