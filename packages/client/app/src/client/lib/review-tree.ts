import type { GitChangeEntry } from "@/types/host/git";

/** 审阅状态字母的配色，与文件头一致：新增（A、未跟踪 ?）绿、含删除红、冲突（U）黄，其余蓝。 */
export function reviewStatusTone(code: string): string {
  if (code === "A" || code === "?") return "text-success";
  if (code.includes("D")) return "text-destructive";
  if (code === "U") return "text-warning";
  return "text-info";
}

/** 工作区状态的显示字母：冲突记 U、未跟踪记 A，其余取暂存区或工作区一侧，空白按修改。 */
export function gitStatusCode(entry: GitChangeEntry, staged: boolean): string {
  if (entry.conflicted) return "U";
  if (entry.untracked) return "A";
  return (staged ? entry.indexStatus : entry.worktreeStatus).trim() || "M";
}

/** 只有原始状态字母（比对结果、文件树分页）时的显示字母：未跟踪 ? 记 A，空白按修改。 */
export function reviewStatusCode(code: string): string {
  const value = code.trim();
  return value === "?" ? "A" : value || "M";
}

/** 新增类状态（含未跟踪）没有可恢复的旧版本，不提供丢弃。 */
export function isAdditionCode(code: string): boolean {
  const value = code.toUpperCase();
  return value === "?" || value.includes("A");
}

/**
 * 审阅过滤树只含当前范围的文件与祖先目录，默认全展开，不提供搜索。
 * 工作区外的文件（如 ../ 越界改动）挂不进树，跳过。
 */
export function reviewTreeRows(
  entries: readonly { path: string; code: string }[],
  cwd: string,
  collapsed: ReadonlySet<string>,
) {
  interface Node {
    path: string;
    name: string;
    directory: boolean;
    code?: string;
    children: Map<string, Node>;
  }
  const root = cwd.replace(/\\/g, "/").replace(/\/+$/, ""),
    top = new Map<string, Node>();
  if (!root) return [];
  for (const entry of entries) {
    const path = entry.path.replace(/\\/g, "/");
    if (!path.startsWith(root + "/")) continue;
    let level = top,
      current = root;
    const parts = path.slice(root.length + 1).split("/").filter(Boolean);
    parts.forEach((part, index) => {
      current += "/" + part;
      let node = level.get(current);
      if (!node) {
        node = {
          path: current,
          name: part,
          directory: index < parts.length - 1,
          code: index === parts.length - 1 ? entry.code : undefined,
          children: new Map(),
        };
        level.set(current, node);
      }
      level = node.children;
    });
  }
  const rows: {
    path: string;
    name: string;
    directory: boolean;
    code?: string;
    depth: number;
  }[] = [];
  const walk = (nodes: Map<string, Node>, depth: number) => {
    for (const node of [...nodes.values()].sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    )) {
      rows.push({
        path: node.path,
        name: node.name,
        directory: node.directory,
        code: node.code,
        depth,
      });
      if (node.directory && !collapsed.has(node.path))
        walk(node.children, depth + 1);
    }
  };
  walk(top, 0);
  return rows;
}
