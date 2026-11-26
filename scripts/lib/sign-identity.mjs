/**
 * 从 `security find-identity -p codesigning` 的输出里挑出开发版小程序的签名证书。
 *
 * 输入是命令的 stdout 原文，输出是引号里的证书名；找不到时返回 undefined。
 * 这里只做文本解析，不调用 security 命令。
 */

/** 一条身份记录：序号、40 位 SHA-1，然后是引号里的证书名。 */
const IDENTITY_LINE = /^\s*\d+\)\s+[0-9A-Fa-f]{40}\s+"([^"]+)"/gm;

/**
 * 只认名字里带 `FtAi CU Dev` 的那一条：钥匙串里通常还有 Apple Development、
 * Developer ID 之类的证书，拿来签开发版会让系统按另一个身份记授权。
 *
 * 精确同名优先，匹配不到才退回子串匹配。钥匙串里新旧证书常并存，旧的 `FtAi CU Dev 2`
 * 可能排在前面；取第一条子串匹配会签错身份，签出来的开发版与 TCC 里已授权的那个应用对不上，
 * 之前授予的辅助功能、屏幕录制权限认不回来。
 */
export function pickSignIdentity(findIdentityOutput) {
  if (typeof findIdentityOutput !== "string") return undefined;

  const names = [...findIdentityOutput.matchAll(IDENTITY_LINE)].map((match) => match[1]);
  return names.find((name) => name === "FtAi CU Dev") ?? names.find((name) => name.includes("FtAi CU Dev"));
}
