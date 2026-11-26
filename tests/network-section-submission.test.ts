import { test, expect } from "vitest";
import { buildFetchProxySubmission } from "@/components/app/settings/fetch-proxy-submission";
import type { ProxyMode } from "@/services/network-proxy.service";

function manualState(overrides: Partial<{
  mode: ProxyMode;
  url: string;
  username: string;
  noProxy: string;
  password: string;
}> = {}) {
  return {
    mode: "manual" as ProxyMode,
    url: "http://127.0.0.1:7890",
    username: "alice",
    noProxy: "",
    password: "",
    ...overrides,
  };
}

/**
 * spec Story 2 场景 6：填好手动配置 → 切到「跟随系统」并保存 → 再切回「手动配置」，
 * 地址与用户名必须原样还在，不需要重填。`fetch_proxy_set_config` 是整份覆盖写，
 * 唯一能出这个 bug 的地方就是 `buildFetchProxySubmission` 按模式清空了 url/username——
 * 这条测试直接钉死「不管当前模式是什么，都必须原样带上表单里的完整值」。
 */
test("切到 system 保存后再切回 manual，地址与用户名仍在表单里", () => {
  // 步骤 1：用户在「手动配置」下填好了地址与用户名。
  const filled = manualState();

  // 步骤 2：切到「跟随系统」并保存——manual 专属字段此时不生效，但提交体里
  // 必须原样带着它们，不能被模式清空。
  const switchedToSystem = { ...filled, mode: "system" };
  const savedAsSystem = buildFetchProxySubmission(switchedToSystem);
  expect(savedAsSystem.mode).toBe("system");
  expect(savedAsSystem.url, "切到 system 后地址被冲掉了").toBe("http://127.0.0.1:7890");
  expect(savedAsSystem.username, "切到 system 后用户名被冲掉了").toBe("alice");

  // 步骤 3：再切回「手动配置」——表单本身从未清空过这两个字段（组件不按模式
  // 清空 ref），提交体应该继续带着同一份值，不需要用户重填。
  const switchedBackToManual = { ...filled, mode: "manual" };
  const savedAsManualAgain = buildFetchProxySubmission(switchedBackToManual);
  expect(savedAsManualAgain.mode).toBe("manual");
  expect(savedAsManualAgain.url).toBe("http://127.0.0.1:7890");
  expect(savedAsManualAgain.username).toBe("alice");
});

test("off 模式下同样原样带上手动字段，不因模式清空", () => {
  const result = buildFetchProxySubmission(manualState({ mode: "off" }));
  expect(result.mode).toBe("off");
  expect(result.url).toBe("http://127.0.0.1:7890");
  expect(result.username).toBe("alice");
});

/** 密码「不改动」：密码框留空时提交 null，绝不能把已存密码覆盖成空。 */
test("密码框留空提交 null，不覆盖已存密码", () => {
  const result = buildFetchProxySubmission(manualState({ password: "" }));
  expect(result.password).toBe(null);
});

/** 密码「填新密码」：提交新值。 */
test("密码框填了新密码就提交新密码", () => {
  const result = buildFetchProxySubmission(manualState({ password: "s3cret" }));
  expect(result.password).toBe("s3cret");
});

/** 密码「清除」：走 passwordOverride 显式传空串，即使密码框里还留着未提交的文本也以清除为准。 */
test("显式清除密码时提交空串，且优先于密码框里的文本", () => {
  const result = buildFetchProxySubmission(manualState({ password: "typed-but-not-saved" }), "");
  expect(result.password).toBe("");
});

/** 地址/用户名/绕过列表都做 trim，且 trim 后为空的地址与用户名转成 null，与后端约定一致。 */
test("空白字符会被裁剪，裁剪后为空的地址与用户名转成 null", () => {
  const result = buildFetchProxySubmission(
    manualState({ url: "   ", username: "  ", noProxy: "  localhost , 127.0.0.1  " }),
  );
  expect(result.url).toBe(null);
  expect(result.username).toBe(null);
  expect(result.noProxy).toBe("localhost , 127.0.0.1");
});
