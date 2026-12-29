/** 不登录提交反馈的约定（服务端 `POST /api/v1/desktop/feedback/anonymous`）：送出的状态与各种回应的含义。发送见 feedback.ts。 */
import { redact } from "@shared/errors";
import type { LifelineFeedback } from "@shared/ipc/lifeline";
import type { LifelineSituation } from "./scene";

/** 服务端对诊断包与状态的上限。 */
export const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;
const MAX_STATE_BYTES = 8 * 1024;
const MAX_DETAIL_CHARS = 1_500;

/** 随反馈发出的当前状态。技术细节只留末尾，放不下时不带。 */
export function describeSituation({ host, page }: LifelineSituation): string {
  const detailOf = (status: LifelineSituation["host"] | LifelineSituation["page"]): string | undefined =>
    "detail" in status ? redact(status.detail).slice(-MAX_DETAIL_CHARS) : undefined;
  const kinds = { host: host.kind, page: page.kind, safeMode: host.kind === "ready" && host.safeMode !== null };
  const full = JSON.stringify({ ...kinds, hostDetail: detailOf(host), pageDetail: detailOf(page) });
  return Buffer.byteLength(full) <= MAX_STATE_BYTES ? full : JSON.stringify(kinds);
}

/** 服务器的回应对应哪一种结果；认不出的为 undefined。 */
export function outcomeOf(status: number, body: unknown, retryAfter: string | null): LifelineFeedback | undefined {
  const { reference, code } = (body && typeof body === "object" ? body : {}) as { reference?: unknown; code?: unknown };
  if (status === 201 && typeof reference === "string") return { state: "sent", reference };
  if (status === 429) return { state: "failed", reason: "tooMany", retryAfterMinutes: Math.max(1, Math.ceil((Number(retryAfter) || 60) / 60)) };
  switch (code) {
    case "FEEDBACK_ANONYMOUS_DISABLED":
      return { state: "failed", reason: "closed" };
    case "FEEDBACK_CONTACT_EMAIL_INVALID":
      return { state: "failed", reason: "email" };
    case "FEEDBACK_CONTENT_TOO_LONG":
    case "SENSITIVE_WORDS_BLOCKED":
      return { state: "failed", reason: "content" };
    default:
      return undefined;
  }
}
