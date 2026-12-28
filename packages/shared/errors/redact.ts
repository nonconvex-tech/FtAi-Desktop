/**
 * 去掉用户目录、网址里的账号与参数、令牌和邮箱，留下能定位问题的部分。与 Rust 宿主的 `crates/remote/src/failure.rs` 同一套规则，
 * 两边共用 `redaction-cases.json` 里的样例。
 */
const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(https?|wss?):\/\/(?:[^/\s"'?#]*@)?([^\s"'?#]*)(?:[?#][^\s"')]*)?/g, "$1://$2"],
  [/\b[a-z]:\\+users\\+[^\\/"':]+/gi, "~"],
  [/\/(?:Users|home)\/[^\\/\s"':]+/g, "~"],
  [
    /([a-z0-9_-]*(?:token|secret|password|cookie|authorization|api[_-]?key))(["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"',;&]+/gi,
    "$1$2[redacted]",
  ],
  [/\bbearer\s+[a-z0-9_.~+/=-]+/gi, "Bearer [redacted]"],
  [/\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+|sk-[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{40,})/g, "[redacted]"],
  [/[A-Za-z0-9_.+-]+@[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z]{2,}/g, "[email]"],
];

export function redact(text: string): string {
  return RULES.reduce((result, [rule, to]) => result.replace(rule, to), text);
}

/** 上报事件里会带自由文本的字段；主进程与渲染进程的 Sentry 事件都是这个形状。 */
interface ReportedEvent {
  message?: string;
  logentry?: { message?: string };
  exception?: { values?: Array<{ value?: string }> };
  breadcrumbs?: Array<{ message?: string }>;
  extra?: Record<string, unknown>;
}

/** 事件离开本机前最后一道（Sentry 的 `beforeSend`）。 */
export function redactEvent<E extends ReportedEvent>(event: E): E {
  if (event.message) event.message = redact(event.message);
  for (const entry of [event.logentry, ...(event.breadcrumbs ?? [])]) {
    if (entry?.message) entry.message = redact(entry.message);
  }
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = redact(exception.value);
  }
  for (const [key, value] of Object.entries(event.extra ?? {})) {
    if (typeof value === "string") event.extra![key] = redact(value);
  }
  return event;
}
