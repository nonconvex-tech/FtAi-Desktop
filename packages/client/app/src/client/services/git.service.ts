import type {
  BlockedFileStat,
  GitComparisonEmptyReason,
  GitComparisonScope,
  GitComparisonStatusPage as HostComparisonStatusPage,
  GitDiff,
  GitDiffScope,
  GitProbe,
  GitStatusScope,
  GitUnavailableReason,
} from "@/types/host/git";
import { translate } from "@/i18n";
import { ftaiGit } from "@/services/rust/git.rust";
import { RustHostError } from "@/services/rust/rust-client";

export type {
  BlockedFileStat,
  GitChangeEntry,
  GitCommitOption,
  GitComparisonEntry,
  GitComparisonOptions,
  GitComparisonScope,
  GitFileContent,
  GitFileVersions,
  GitStatusPage as GitWorkspaceStatusPage,
} from "@/types/host/git";

/** 可用性探测结果；`reason` 是本地化文案，原因本身保留在 `reasonCode`。 */
export type GitWorkspaceAvailability = Omit<GitProbe, "reason"> & {
  reason: string | null;
  reasonCode: GitUnavailableReason | null;
};

/** 比对分页；没有可比对象时 `message` 是本地化的原因。 */
export type GitComparisonStatusPage = Omit<HostComparisonStatusPage, "emptyReason"> & { message: string | null };

/** 变更操作的结果：本地化的成功提示。 */
export interface GitMutationResult {
  message: string;
}

const UNAVAILABLE_KEYS: Record<GitUnavailableReason, string> = {
  "cwd-missing": "changes.git.backend.cwdMissing",
  "protected-cwd": "changes.git.backend.protectedCwd",
  "not-initialized": "changes.git.backend.notInitialized",
};

const EMPTY_COMPARISON_KEYS: Record<GitComparisonEmptyReason, string> = {
  "no-commits": "changes.git.backend.noCommits",
  "no-base-branch": "changes.git.backend.noBaseBranch",
};

/** 宿主的失败按错误码本地化；git 自己的报错原样显示（与旧版一致，不逐类翻译）。 */
function failureText(error: RustHostError): string {
  const details = (error.details ?? {}) as { reference?: string; path?: string; detail?: string };
  switch (error.code) {
    case "ftai-git/cwd-missing":
      return translate("changes.git.backend.cwdMissing");
    case "ftai-git/protected-cwd":
      return translate("changes.git.backend.protectedCwd");
    case "ftai-git/not-repository":
      return translate("changes.git.backend.notRepository");
    case "ftai-git/untracked-discard":
      return translate("changes.git.backend.untrackedDiscard");
    case "ftai-git/commit-message-required":
      return translate("changes.git.backend.commitMessageRequired");
    case "ftai-git/branch-name-required":
      return translate("changes.git.backend.branchNameRequired");
    case "ftai-git/reference-not-found":
      return translate("changes.git.backend.referenceNotFound", { reference: details.reference });
    case "ftai-git/path-outside-repository":
      return translate("changes.git.backend.diagnosticFailed", { detail: details.path });
    case "ftai-git/untracked-unreadable":
      return translate("changes.git.backend.diagnosticFailed", { detail: details.detail });
    case "ftai-git/command-failed":
    case "ftai-git/checkout-failed":
      return details.detail || translate("changes.git.operationFailed");
    default:
      // 宿主断开等传输失败
      return error.message || translate("changes.git.operationFailed");
  }
}

async function call<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof RustHostError) throw new Error(failureText(error));
    throw error;
  }
}

/** 变更操作成功后给出对应的提示。 */
async function mutation(pending: Promise<void>, key: string): Promise<GitMutationResult> {
  await call(pending);
  return { message: translate(key) };
}

/** 未跟踪的二进制文件显示占位文案；截断的 diff 末尾追加截断提示。 */
function diffText(diff: GitDiff, path: string): string {
  if (diff.kind === "binary") return translate("changes.git.backend.binaryFile", { path });
  return diff.truncated ? `${diff.text}\n${translate("changes.git.backend.diffTruncated")}\n` : diff.text;
}

/** checkout 被本地未提交改动阻塞：携带受影响文件列表，供前端弹窗展示 */
export class GitCheckoutBlockedError extends Error {
  constructor(public readonly files: BlockedFileStat[]) {
    super("git_checkout_blocked");
    this.name = "GitCheckoutBlockedError";
  }
}

/** 工作区 git，经 Rust 宿主的核心插件 git。不设等待上限：提交会跑用户的 hooks，大仓库的 status、patch 也可能很慢。 */
export const gitService = {
  async probe(cwd: string): Promise<GitWorkspaceAvailability> {
    const probe = await call(ftaiGit.probe(cwd));
    // 保留原因本身供 UI 区分“目录丢失”等真实失败；展示文案按当前语言本地化。
    return { ...probe, reasonCode: probe.reason, reason: probe.reason ? translate(UNAVAILABLE_KEYS[probe.reason]) : null };
  },
  initialize(cwd: string) {
    return mutation(ftaiGit.initialize(cwd), "changes.git.backend.initialized");
  },
  status(cwd: string) {
    return call(ftaiGit.status(cwd));
  },
  statusPage(cwd: string, scope: GitStatusScope, offset: number, limit: number) {
    return call(ftaiGit.statusPage({ cwd, scope, offset, limit }));
  },
  async diff(cwd: string, path: string, staged: boolean, oldPath?: string | null, hideWhitespace = false) {
    return diffText(await call(ftaiGit.diff({ cwd, path, oldPath, staged, hideWhitespace })), path);
  },
  comparisonOptions(cwd: string) {
    return call(ftaiGit.comparisonOptions(cwd));
  },
  async comparisonStatusPage(cwd: string, scope: GitComparisonScope, reference: string | undefined, offset: number, limit: number): Promise<GitComparisonStatusPage> {
    const { emptyReason, ...page } = await call(ftaiGit.comparisonStatusPage({ cwd, scope, reference, offset, limit }));
    return { ...page, message: emptyReason ? translate(EMPTY_COMPARISON_KEYS[emptyReason]) : null };
  },
  async comparisonDiff(cwd: string, path: string, scope: GitComparisonScope, reference?: string, oldPath?: string | null, hideWhitespace = false) {
    return diffText(await call(ftaiGit.comparisonDiff({ cwd, path, oldPath, scope, reference, hideWhitespace })), path);
  },
  patch(cwd: string, scope: GitDiffScope, reference?: string) {
    return call(ftaiGit.patch({ cwd, scope, reference }));
  },
  fileVersions(cwd: string, path: string, scope: GitDiffScope, reference?: string, oldPath?: string | null) {
    return call(ftaiGit.fileVersions({ cwd, path, scope, reference, oldPath }));
  },
  stage(cwd: string, path: string, oldPath?: string | null) {
    return mutation(ftaiGit.stage({ cwd, path, oldPath }), "changes.git.backend.staged");
  },
  unstage(cwd: string, path: string, oldPath?: string | null) {
    return mutation(ftaiGit.unstage({ cwd, path, oldPath }), "changes.git.backend.unstaged");
  },
  discard(cwd: string, path: string, staged = false) {
    return mutation(ftaiGit.discard({ cwd, path, staged }), "changes.git.backend.discarded");
  },
  stageAll(cwd: string) {
    return mutation(ftaiGit.stageAll(cwd), "changes.git.backend.stagedAll");
  },
  unstageAll(cwd: string) {
    return mutation(ftaiGit.unstageAll(cwd), "changes.git.backend.unstagedAll");
  },
  commit(cwd: string, message: string) {
    return mutation(ftaiGit.commit({ cwd, message }), "changes.git.backend.committed");
  },
  /** 切换分支；被本地改动阻塞时抛 GitCheckoutBlockedError（含受影响文件列表） */
  async checkout(cwd: string, branch: string): Promise<GitMutationResult> {
    try {
      await ftaiGit.checkout({ cwd, branch });
    } catch (error) {
      if (!(error instanceof RustHostError)) throw error;
      if (error.code === "ftai-git/checkout-blocked") throw new GitCheckoutBlockedError((error.details as { files: BlockedFileStat[] }).files);
      // 统一前缀 + git 原始报错（如"分支已被其他 worktree 检出"），不做逐类翻译
      throw new Error(translate("worktree.checkoutFailed", { detail: failureText(error) }));
    }
    return { message: translate("changes.git.backend.checkoutDone") };
  },
  /** 创建并检出新分支（git checkout -b） */
  createBranch(cwd: string, name: string) {
    return mutation(ftaiGit.createBranch({ cwd, name }), "changes.git.backend.branchCreated");
  },
};
