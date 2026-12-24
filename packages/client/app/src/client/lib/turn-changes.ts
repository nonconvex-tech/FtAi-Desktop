import { structuredPatch } from "diff";
import { bytesToBase64 } from "./base64";
import type { WorkspaceFileContents, WorkspaceFileSide } from "@/types/host/workspace-changes";
import type { Message, TurnChangeSummary } from "@/types";

/** 会话里一轮的改动记录：指定的那一轮，不指定时是最近有改动的一轮。 */
export function findTurnChanges(
  messages: readonly Message[] = [],
  turnId?: string,
): TurnChangeSummary | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const { role, turnChanges } = messages[index]!;
    if (role === "assistant" && turnChanges?.files.length && (!turnId || turnChanges.turnId === turnId))
      return turnChanges;
  }
  return undefined;
}

/** 一个文件两侧可显示的文本；`null` 是这一侧没有文件。任一侧超限或是二进制时只给类型。 */
export type TurnFileTexts =
  | { kind: "text"; before: string | null; after: string | null }
  | { kind: "binary" }
  | { kind: "oversized" };

function textOf(side: WorkspaceFileSide): string | null | undefined {
  if (side.kind === "absent") return null;
  return side.kind === "text" ? side.text : undefined;
}

/**
 * 宿主读出的两侧内容换成界面要的文本。超限优先于二进制：超限的一侧没读过，不知道是不是二进制。
 * @param contents - 两侧内容。
 */
export function turnFileTexts(contents: WorkspaceFileContents): TurnFileTexts {
  const sides = [contents.before, contents.after];
  if (sides.some((side) => side.kind === "oversized")) return { kind: "oversized" };
  const before = textOf(contents.before);
  const after = textOf(contents.after);
  if (before === undefined || after === undefined) return { kind: "binary" };
  return { kind: "text", before, after };
}

/**
 * 记录里的路径换成相对仓库根的路径（补丁要在仓库根应用）。只换工作目录内的相对路径；
 * 工作目录外的文件（记录里是绝对路径）与不在仓库里的工作目录没有对应的仓库路径。
 * @param summary - 这一轮的改动记录。
 * @param path - 记录里的路径。
 * @returns 斜杠分隔的仓库路径，或 undefined。
 */
export function repositoryPath(summary: Pick<TurnChangeSummary, "repositoryPrefix">, path: string): string | undefined {
  if (summary.repositoryPrefix === undefined || path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return undefined;
  return `${summary.repositoryPrefix}${path.replace(/\\/g, "/")}`;
}

/**
 * 一个文件的 git 格式补丁，可以 `git apply`。宿主不记文件权限，新增文件按普通文件（100644）写。
 * @param oldPath - 改动前的仓库路径（改名时与 newPath 不同）。
 * @param newPath - 改动后的仓库路径。
 * @param before - 改动前的文本，null 为新增。
 * @param after - 改动后的文本，null 为删除。
 * @returns 补丁；两侧相同时为空串。
 */
export function turnFilePatch(oldPath: string, newPath: string, before: string | null, after: string | null): string {
  const patch = structuredPatch(oldPath, newPath, before ?? "", after ?? "", undefined, undefined, { context: 3 });
  if (before === after && oldPath === newPath) return "";
  const lines = [`diff --git a/${oldPath} b/${newPath}`];
  if (before === null) lines.push("new file mode 100644");
  if (after === null) lines.push("deleted file mode 100644");
  if (oldPath !== newPath) lines.push(`rename from ${oldPath}`, `rename to ${newPath}`);
  if (patch.hunks.length > 0) {
    lines.push(before === null ? "--- /dev/null" : `--- a/${oldPath}`, after === null ? "+++ /dev/null" : `+++ b/${newPath}`);
    for (const hunk of patch.hunks) {
      lines.push(`@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`, ...hunk.lines);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** 在仓库根应用补丁的 shell 命令（与 git 面板的「复制 git apply 命令」相同）。 */
export function gitApplyCommand(patch: string): string {
  // Windows 剪贴板会统一明文换行，破坏补丁正文里的 CRLF；用单行 base64 原样传递 UTF-8 字节。
  // 只改工作区，不用隐含 --index 的 --3way，避免把未暂存改动变成暂存改动。
  const encoded = bytesToBase64(new TextEncoder().encode(patch));
  return `(cd "$(git rev-parse --show-toplevel)" && printf '%s' '${encoded}' | base64 --decode | git apply)`;
}
