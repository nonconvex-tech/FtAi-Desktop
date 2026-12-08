import { describe, expect, it } from "vitest";
import channels from "../apps/browser-extension/channels.json";
import { classifyWebStoreResponse, type WebStoreRequestOutcome } from "../apps/electron/main/browser/external/web-store-probe";

// 应用商店探测只针对正式档扩展；别的扩展 ID 用开发档的
const id = channels.production.extensionId;
const otherId = channels.dev.extensionId;

// 应用商店更新服务对已发布条目的回应：据实测回应截短，保留判定用到的结构与属性
const REACHABLE_BODY = `<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0" server="prod"><daystart elapsed_days="7277" elapsed_seconds="44000"/><app appid="cdppicojcgejabligdihhmadlglgmnil" cohort="1::" cohortname="" status="ok"><updatecheck _esbAllowlist="false" codebase="https://clients2.googleusercontent.com/crx/blobs/AAA/CDPPICOJCGEJABLIGDIHHMADLGLGMNIL_1_0_0_0.crx" fp="1.32b6" hash_sha256="32b6" protected="0" size="38230" status="ok" version="1.0.0"/></app></gupdate>`;
// 条目没有发布时的回应：据实测回应截短，保留判定用到的结构与属性
const UNPUBLISHED_BODY = `<?xml version="1.0" encoding="UTF-8"?><gupdate xmlns="http://www.google.com/update2/response" protocol="2.0" server="prod"><daystart elapsed_days="7274" elapsed_seconds="77593"/><app appid="cdppicojcgejabligdihhmadlglgmnil" status="error-unknownApplication"/></gupdate>`;

const response = (status: number, body: string): WebStoreRequestOutcome => ({ kind: "response", status, body });
const classify = (outcome: WebStoreRequestOutcome) => classifyWebStoreResponse(outcome, id);
/** 把样本里 updatecheck 的状态换成别的值，app 的状态保持 ok。 */
const withUpdatecheckStatus = (status: string) => REACHABLE_BODY.replace('size="38230" status="ok"', `size="38230" status="${status}"`);

describe("应用商店更新服务的回应判定", () => {
  it("200，本扩展的 app 与 updatecheck 状态都是 ok → 能访问", () => {
    expect(classify(response(200, REACHABLE_BODY))).toBe("reachable");
  });

  it("200，本扩展的 app 状态是 error-unknownApplication → 条目未发布", () => {
    expect(classify(response(200, UNPUBLISHED_BODY))).toBe("unpublished");
  });

  it.each([
    ["超时", "timeout"],
    ["连不上", "network"],
  ] as const)("请求失败（%s）→ 访问不了", (_label, reason) => {
    expect(classify({ kind: "failed", reason })).toBe("unreachable");
  });

  // 正文是能访问的样本，只有状态码不对：判定必须看状态码
  it.each([500, 403, 404, 503])("HTTP %s → 访问不了", (status) => {
    expect(classify(response(status, REACHABLE_BODY))).toBe("unreachable");
  });

  it.each([
    ["不是这种 XML", "<!doctype html><html><body>blocked</body></html>"],
    ["是 JSON", JSON.stringify({ appid: id, status: "ok" })],
    ["为空", ""],
    ["在 updatecheck 中间截断", REACHABLE_BODY.slice(0, REACHABLE_BODY.indexOf("<updatecheck") + 20)],
    ["只缺结尾的闭合标签", REACHABLE_BODY.slice(0, REACHABLE_BODY.indexOf("</gupdate>"))],
    // 本扩展的 app 与 updatecheck 状态都是 ok，但缺了 gupdate 外层：不是更新服务的回应
    ["没有 gupdate 外层", REACHABLE_BODY.slice(REACHABLE_BODY.indexOf("<app "), REACHABLE_BODY.indexOf("</app>") + "</app>".length)],
  ])("200 但正文%s → 访问不了", (_label, body) => {
    expect(classify(response(200, body))).toBe("unreachable");
  });

  it.each(["error-internal", "noupdate"])("200，app 状态 ok 但 updatecheck 状态是 %s → 访问不了", (status) => {
    expect(classify(response(200, withUpdatecheckStatus(status)))).toBe("unreachable");
  });

  it.each([
    ["能访问的样本", REACHABLE_BODY],
    ["条目未发布的样本", UNPUBLISHED_BODY],
  ])("200，正文里只有别的扩展 ID 的 app（%s）→ 访问不了", (_label, body) => {
    expect(classify(response(200, body.replace(`appid="${id}"`, `appid="${otherId}"`)))).toBe("unreachable");
  });
});
