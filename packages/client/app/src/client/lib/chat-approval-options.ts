import type { ApprovalChoice } from "@/types";
import type { BrowserPermissionKind } from "@/types/browser-permission";

export type ApprovalTranslator = (key: string, values?: Record<string, unknown>) => string;

function allowOnce(translate: ApprovalTranslator): ApprovalChoice {
  return { id: "once", decision: "accept", label: translate("chat.approval.allowOnce"), recommended: true };
}

function decline(translate: ApprovalTranslator): ApprovalChoice {
  return { id: "decline", decision: "decline", label: translate("chat.approval.decline") };
}

/** 命令前缀按 shell 的写法显示：只含安全字符的 token 原样，其余加单引号。 */
function renderCommandPrefix(prefix: readonly string[]): string {
  return prefix
    .map((token) => /^[A-Za-z0-9_./:@%+=,-]+$/.test(token) ? token : `'${token.split("'").join(`'\\''`)}'`)
    .join(" ");
}

/**
 * 审批卡的选项：允许这一次、拒绝；命令审批有候选前缀时多一项「始终允许以"…"开头的命令」，
 * 选它同样允许这一次，并把前缀写成命令规则。MCP 工具可以记住时多出「本次对话内允许」「始终允许」（同旧版）。
 */
export function approvalOptions(translate: ApprovalTranslator, commandPrefix?: readonly string[], mcpRemember = false): ApprovalChoice[] {
  const choices: ApprovalChoice[] = [allowOnce(translate)];
  if (commandPrefix !== undefined && commandPrefix.length > 0) {
    choices.push({
      id: "prefix",
      decision: "accept",
      commandPrefixGrant: [...commandPrefix],
      label: translate("chat.approval.alwaysAllowPrefix", { prefix: renderCommandPrefix(commandPrefix) }),
    });
  }
  if (mcpRemember) {
    choices.push(
      { id: "mcp-session", decision: "accept", mcpApprovalGrant: "session", label: translate("chat.approval.allowMcpToolForSession") },
      { id: "mcp-always", decision: "accept", mcpApprovalGrant: "always", label: translate("chat.approval.alwaysAllowMcpTool") },
    );
  }
  choices.push(decline(translate));
  return choices;
}

/**
 * 远程会话的审批卡：只有「允许这一次」与「拒绝」。被控端的审批协议只收这一次的结论，授权范围（本对话内、始终、命令前缀）
 * 要在执行的那台机器上记，控制端记不了，给了也兑现不了。
 */
export function remoteApprovalOptions(translate: ApprovalTranslator): ApprovalChoice[] {
  return [allowOnce(translate), decline(translate)];
}

/**
 * 浏览器权限卡的选项。
 *
 * 站点卡没有「允许一次」：允许后本对话里这个站点上的读写都不再问，一次性授权只会让同一站点反复弹卡；
 * 推荐项（Enter / 主按钮）是「本对话内允许」，与 Codex 一致。
 * 上传卡多一个「允许一次」并作为推荐项：上传的是本机文件，默认只放行这一次。
 */
export function browserPermissionOptions(translate: ApprovalTranslator, kind: BrowserPermissionKind): ApprovalChoice[] {
  const session: ApprovalChoice = {
    id: "session", decision: "accept", browserGrant: "session", label: translate("chat.browserPermission.allowSession"),
  };
  const always: ApprovalChoice = {
    id: "always", decision: "accept", browserGrant: "always",
    label: translate(kind === "access" ? "chat.browserPermission.allowAlwaysSite" : "chat.browserPermission.allowAlwaysUpload"),
  };
  if (kind === "access") return [{ ...session, recommended: true }, always, decline(translate)];
  return [{ ...allowOnce(translate), browserGrant: "once" }, session, always, decline(translate)];
}

/**
 * 开发中插件的安装确认（宿主的 `plugin_dev_*` 工具发起、需要用户本人确认的审批）：允许的是这个对话之后的安装与卸载，
 * 宿主记下后不再问，所以没有「允许一次」，只有「本对话内允许」与拒绝。
 */
export function pluginDevOptions(translate: ApprovalTranslator): ApprovalChoice[] {
  return [
    { id: "pd-session", decision: "accept", label: translate("chat.pluginDev.allowSession"), recommended: true },
    decline(translate),
  ];
}

/**
 * 电脑操控的审批卡：没有「允许一次」。允许一次等于每次动作都再问一遍，而电脑操控一次任务要连发几十次调用，
 * 所以只在「本会话记住」与「始终允许」之间选，推荐「本会话记住」。拒绝单独放在卡片左下角（同其他审批卡）。
 *
 * 文案用电脑操控专属的键（`chat.computerUse.*`），不再借用浏览器卡：浏览器上传卡的「总是允许」
 * 本意是「总是允许上传」，读在电脑操控卡上语义不对。拒绝仍与其他审批卡共用 `chat.approval.decline`。
 * 标题由卡片按工具名给出，应用名在审批的说明里（`Allow FtAi to control …?`）。
 */
export function computerUseOptions(translate: ApprovalTranslator): ApprovalChoice[] {
  return [
    { id: "cu-session", decision: "accept", computerUseGrant: "session", label: translate("chat.computerUse.allowSession"), recommended: true },
    { id: "cu-always", decision: "accept", computerUseGrant: "always", label: translate("chat.computerUse.allowAlways") },
    decline(translate),
  ];
}
