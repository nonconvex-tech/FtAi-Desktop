import { describe, expect, it } from "vitest";
import { atBoundary, shouldReport } from "../apps/electron/main/failure-boundary";
import { lifelineFailure, updaterFailure } from "../apps/electron/main/updater/updater-failure";
import { classifiedError, mayDegrade, readAppError, redact, redactEvent, reportingOf, type ErrorCategory } from "../packages/shared/errors";
import policies from "../packages/shared/errors/policy-cases.json";
import redactions from "../packages/shared/errors/redaction-cases.json";
import { IpcError } from "../packages/shared/ipc/result";

describe("失败分类", () => {
  it("上报与降级规则和 Rust 宿主用的是同一张表", () => {
    for (const [category, policy] of Object.entries(policies)) {
      expect(reportingOf(category as ErrorCategory), category).toBe(policy.reporting);
      expect(mayDegrade(category as ErrorCategory), category).toBe(policy.mayDegrade);
    }
  });

  it("超时与服务端错误在生命线上必报，其余抽样", () => {
    expect(shouldReport("timeout", "updater/timeout", 0.99)).toBe(true);
    expect(shouldReport("server", "market/quote", 0.99)).toBe(false);
    expect(shouldReport("server", "market/quote", 0)).toBe(true);
    expect(shouldReport("offline", "updater/offline", 0)).toBe(false);
  });

  it("没分类或类别不认识的错误不当作分类过的", () => {
    expect(readAppError("a", { message: "x" })).toBeUndefined();
    expect(readAppError("a", { category: "toString" })).toBeUndefined();
    expect(readAppError("a", undefined)).toBeUndefined();
  });
});

describe("去掉个人信息", () => {
  it.each(redactions)("$text", ({ text, redacted }) => {
    expect(redact(text)).toBe(redacted);
  });

  it("事件里的自由文本都处理", () => {
    const text = "open /Users/alice/a";
    const event = redactEvent({
      message: text,
      exception: { values: [{ value: text }] },
      breadcrumbs: [{ message: text }],
      extra: { context: text, count: 1 },
    });
    expect(JSON.stringify(event)).not.toContain("alice");
    expect(event.extra?.count).toBe(1);
  });

  it("面包屑的附加数据逐层处理，不是文字的原样留下", () => {
    const event = redactEvent({
      breadcrumbs: [
        { message: "fetch" },
        {
          data: {
            url: "https://bob:pw@example.com/v1/me?token=abc",
            status_code: 500,
            ok: false,
            missing: null,
            arguments: ["open /Users/alice/a", { path: "/home/alice/b", refreshToken: "plain-value" }],
          },
        },
      ],
    });
    expect(event.breadcrumbs?.[1].data).toEqual({
      url: "https://example.com/v1/me",
      status_code: 500,
      ok: false,
      missing: null,
      arguments: ["open ~/a", { path: "~/b", refreshToken: "[redacted]" }],
    });
  });
});

describe("离开主进程的失败", () => {
  it("补全诊断，普通业务失败原样放过，没料到的异常归为 unknown", () => {
    const failure = atBoundary("updater_check", classifiedError("updater/server", "server", ["retry"], { diagnostic: { httpStatus: 503 }, message: "GET https://a.test/x?token=1" }));
    expect(failure).toMatchObject({
      category: "server",
      code: "updater/server",
      userAction: ["retry"],
      diagnostic: { operation: "updater_check", httpStatus: 503, cause: "GET https://a.test/x" },
    });
    expect(failure?.diagnostic.traceId).toMatch(/^[0-9a-f]{16}$/);
    expect(atBoundary("launcher_open", new IpcError("path_not_found"))).toBeUndefined();
    expect(atBoundary("launcher_open", new TypeError("x"))?.category).toBe("unknown");
  });
});

describe("更新失败归因", () => {
  const coded = (code: string, message = code) => Object.assign(new Error(message), { code });
  it.each([
    [new Error("net::ERR_INTERNET_DISCONNECTED"), "offline"],
    [coded("ENOTFOUND", "getaddrinfo ENOTFOUND example.test"), "offline"],
    [new Error("net::ERR_CONNECTION_TIMED_OUT"), "timeout"],
    [new Error("net::ERR_CERT_AUTHORITY_INVALID"), "tls_untrusted"],
    [coded("HTTP_ERROR_503", "503"), "server"],
    [coded("ERR_UPDATER_CHANNEL_FILE_NOT_FOUND"), "server"],
    [coded("ENOSPC", "ENOSPC: no space left on device, write"), "storage"],
    [coded("ERR_UPDATER_INVALID_SIGNATURE"), "security_violation"],
    [coded("ERR_CHECKSUM_MISMATCH", "sha512 checksum mismatch"), "security_violation"],
    [new Error("Code signature at URL file:///x did not pass validation"), "security_violation"],
    [new Error("something else"), "unknown"],
  ])("%s", (error, category) => {
    const failure = updaterFailure(error);
    expect(readAppError(failure.code, failure.details)?.category).toBe(category);
  });

  it.each([
    [new Error("net::ERR_INTERNET_DISCONNECTED"), "offline"],
    [new Error("net::ERR_CONNECTION_TIMED_OUT"), "offline"],
    [new Error("net::ERR_CERT_AUTHORITY_INVALID"), "tls"],
    [coded("HTTP_ERROR_503", "503"), "server"],
    [coded("ENOSPC", "ENOSPC: no space left on device, write"), "diskFull"],
    [coded("EACCES", "EACCES: permission denied, open"), "storage"],
    [coded("ERR_CHECKSUM_MISMATCH", "sha512 checksum mismatch"), "untrusted"],
    [new Error("something else"), "unknown"],
  ])("生命线页说明的原因：%s", (error, reason) => {
    expect(lifelineFailure(updaterFailure(error)).reason).toBe(reason);
  });

  it("展开看的技术细节去掉个人信息", () => {
    const { detail } = lifelineFailure(updaterFailure(new Error("open /Users/alice/Library/a.zip failed")));
    expect(detail).toContain("a.zip");
    expect(detail).not.toContain("alice");
  });
});
