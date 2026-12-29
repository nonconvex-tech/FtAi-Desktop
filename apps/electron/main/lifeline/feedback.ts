/**
 * 不登录提交反馈：从生命线页发出，不依赖引擎、登录与应用的界面（CONSTITUTION.md 第六条）。登录之后的反馈是另一条路，归一方插件
 * `packages/plugins/feedback`。
 *
 * 随反馈发出的只有版本、系统、当前状态与诊断日志，不含对话。诊断日志与用户预览过的是同一份。
 */
import { randomUUID } from "node:crypto";
import { app, net } from "electron";
import { classifiedError } from "@shared/errors";
import type { LifelineFeedback, LifelineFeedbackDraft } from "@shared/ipc/lifeline";
import { getDeviceId } from "../device-id";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";
import { failureText, networkFailure } from "../network-failure";
import { buildDiagnostics, revealDiagnostics } from "./diagnostics";
import type { LifelineSituation } from "./scene";
import { describeSituation, MAX_BUNDLE_BYTES, outcomeOf } from "./submission";

const SUBMIT_PATH = "/api/v1/desktop/feedback/anonymous";
/** 弱网下传完 5 MB 也够；等待期间用户随时能取消。 */
const SUBMIT_TIMEOUT_MS = 120_000;

export interface AnonymousFeedbackOptions {
  situation: () => LifelineSituation;
  changed: () => void;
}

export class AnonymousFeedback {
  status: LifelineFeedback = { state: "editing" };
  /** 给用户看过、要发出去的那一份诊断日志。 */
  private bundle: Promise<Buffer> | undefined;
  /** 内容没改过的重试沿用同一个编号，离开再回来也一样，服务器据此只收一条。 */
  private attempt: { draft: string; id: string } | undefined;
  private sending: AbortController | undefined;

  constructor(private readonly options: AnonymousFeedbackOptions) {}

  /** 打开或离开这一页：上一次的结果不留到下一次。 */
  reset(): void {
    this.sending?.abort();
    this.sending = undefined;
    this.bundle = undefined;
    this.status = { state: "editing" };
  }

  cancel(): void {
    this.sending?.abort();
    this.sending = undefined;
    this.set({ state: "editing" });
  }

  async preview(): Promise<void> {
    await revealDiagnostics(await this.diagnostics());
  }

  async send(draft: LifelineFeedbackDraft): Promise<void> {
    if (this.sending) return;
    const sending = new AbortController();
    this.sending = sending;
    this.set({ state: "sending" });
    const outcome = await this.submit(draft, sending.signal);
    // 等待期间取消了，或离开了这一页
    if (this.sending !== sending) return;
    this.sending = undefined;
    if (outcome.state === "sent") this.attempt = undefined;
    this.set(outcome);
  }

  private async submit(draft: LifelineFeedbackDraft, signal: AbortSignal): Promise<LifelineFeedback> {
    try {
      const response = await net.fetch(`${__FTAI_BASE_URL__.replace(/\/+$/, "")}${SUBMIT_PATH}`, {
        method: "POST",
        body: await this.form(draft),
        signal: AbortSignal.any([signal, AbortSignal.timeout(SUBMIT_TIMEOUT_MS)]),
        // 应用的默认会话里有登录后的 cookie，这里是匿名的
        credentials: "omit",
        cache: "no-store",
      });
      const body: unknown = await response.json().catch(() => undefined);
      const outcome = outcomeOf(response.status, body, response.headers.get("retry-after"));
      if (outcome) return outcome;
      throw classifiedError("feedback/server", "server", ["retry", "export_diagnostics"], {
        message: `unexpected response ${response.status}`,
        diagnostic: { httpStatus: response.status },
      });
    } catch (error) {
      if (signal.aborted) return { state: "editing" };
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const network = timedOut ? "timeout" : networkFailure(failureText(error));
      mainLog("warn", "[Feedback] could not submit:", error);
      atBoundary("feedback.submit", network ? classifiedError(`feedback/${network}`, network, ["retry", "export_diagnostics"], { cause: error }) : error);
      return { state: "failed", reason: network === "offline" ? "offline" : "failed" };
    }
  }

  private async form({ content, email, diagnostics }: LifelineFeedbackDraft): Promise<FormData> {
    const draft = JSON.stringify([content, email, diagnostics]);
    if (this.attempt?.draft !== draft) this.attempt = { draft, id: randomUUID() };
    const form = new FormData();
    for (const [name, value] of Object.entries({
      device_id: getDeviceId(),
      submission_id: this.attempt.id,
      app_version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      content,
      lifeline_state: describeSituation(this.options.situation()),
    })) form.append(name, value);
    if (email.trim()) form.append("contact_email", email);
    if (diagnostics) form.append("bundle", new Blob([new Uint8Array(await this.diagnostics())], { type: "application/zip" }), "diagnostics.zip");
    return form;
  }

  private diagnostics(): Promise<Buffer> {
    if (this.bundle) return this.bundle;
    const bundle = buildDiagnostics(this.options.situation().host, new Date(), {}, MAX_BUNDLE_BYTES);
    this.bundle = bundle;
    // 没做成的不留着，重试时重做
    bundle.catch(() => { if (this.bundle === bundle) this.bundle = undefined; });
    return bundle;
  }

  private set(status: LifelineFeedback): void {
    this.status = status;
    this.options.changed();
  }
}
