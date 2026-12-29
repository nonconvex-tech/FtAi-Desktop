/**
 * 「问题反馈」这一页。其余各页照状态整页重画，这一页不行：重画会打断正在输入的中文，所以表单只建一次，状态变了只改提示与按钮。
 * 写下的内容在这一页存在期间一直留着，返回再进来也在；发出去之后才清空。
 */
import type { LifelineFeedback, LifelineState } from "@shared/ipc/lifeline";
import type { LifelineCopy } from "./copy";
import { button, el, lifeline, logo } from "./dom";

/** 与登录后的反馈一致。 */
const MAX_CONTENT_CHARS = 4_000;

interface FeedbackPage {
  node: HTMLElement;
  update: (feedback: LifelineFeedback) => void;
  /** 第一次显示时把光标放进输入框。 */
  focus: () => void;
}

function failureText(feedback: LifelineFeedback & { state: "failed" }, { feedback: copy }: LifelineCopy, locale: string): string {
  if (feedback.reason !== "tooMany") return copy.failures[feedback.reason];
  const { retryAfterMinutes: minutes } = feedback;
  const [value, unit] = minutes < 60 ? [minutes, "minute"] : [Math.ceil(minutes / 60), "hour"];
  return copy.failures.tooMany(new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }).format(value));
}

export function createFeedbackPage(copy: LifelineCopy, locale: LifelineState["locale"]): FeedbackPage {
  const text = copy.feedback;
  const content = el("textarea", "");
  content.id = "content";
  content.rows = 6;
  content.maxLength = MAX_CONTENT_CHARS;
  content.placeholder = text.placeholder;
  const email = el("input", "");
  email.id = "email";
  email.type = "email";
  email.autocomplete = "off";
  email.spellcheck = false;
  const diagnostics = el("input", "");
  diagnostics.type = "checkbox";
  diagnostics.checked = true;

  const label = (target: HTMLElement, caption: string): HTMLLabelElement => {
    const node = el("label", "", caption);
    node.htmlFor = target.id;
    return node;
  };
  const draft = () => ({ content: content.value, email: email.value, diagnostics: diagnostics.checked });
  const send = button(text.send, "sendFeedback", () => { lifeline.sendFeedback(draft()); }, "primary");
  const save = button(text.save, "saveFeedback", () => { lifeline.saveFeedback(draft()); });
  const cancel = button(text.cancel, "cancelFeedback", () => { lifeline.act("cancelFeedback"); });
  const back = button(copy.back, "closeFeedback", () => { lifeline.act("closeFeedback"); });
  const preview = button(text.preview, "previewDiagnostics", () => { lifeline.act("previewDiagnostics"); }, "link");
  const status = el("p", "status");
  status.setAttribute("role", "status");

  const title = el("h1", "", text.title);
  const form = el(
    "div",
    "form",
    label(content, text.content),
    content,
    label(email, text.email),
    email,
    el("div", "check", el("label", "", diagnostics, text.diagnostics), preview),
    el("p", "note", text.included),
  );
  const done = el("p", "body");
  const node = el("main", "page", logo(), title, form, done, status, el("div", "buttons", send, save, cancel, back));

  let current: LifelineFeedback = { state: "editing" };
  const refresh = (): void => {
    const { state } = current;
    const sending = state === "sending";
    const sent = state === "sent";
    title.textContent = sent ? text.sent : text.title;
    form.hidden = sent;
    done.hidden = !sent;
    done.textContent = sent ? text.reference(current.state === "sent" ? current.reference : "") : "";
    for (const field of [content, email, diagnostics]) field.disabled = sending;
    status.textContent = current.state === "failed" ? failureText(current, copy, locale) : sending ? text.sending : "";
    status.classList.toggle("failed", state === "failed");
    status.hidden = sent;
    send.hidden = sent || sending;
    send.disabled = content.value.trim() === "";
    send.textContent = state === "failed" ? copy.retry : text.send;
    save.hidden = state !== "failed";
    save.disabled = send.disabled;
    cancel.hidden = !sending;
    back.hidden = sending;
  };
  content.addEventListener("input", refresh);

  return {
    node,
    update: (feedback) => {
      const finished = feedback.state === "sent" && current.state !== "sent";
      const settled = current.state === "sending" && feedback.state !== "sending";
      current = feedback;
      if (finished) {
        content.value = "";
        diagnostics.checked = true;
      }
      refresh();
      // 按下的那个按钮收起来了，焦点落到接下来能用的那个
      if (feedback.state === "sending") cancel.focus();
      else if (settled) (finished ? back : send).focus();
    },
    focus: () => { content.focus(); },
  };
}
