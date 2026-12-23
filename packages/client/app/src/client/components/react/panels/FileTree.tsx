import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import {
  IconCopy,
  IconFilePlus,
  IconFolderOpen,
  IconFolderPlus,
  IconPencil,
  IconRefresh,
  IconTrash,
} from "@tabler/icons-react";
import {
  fileTreeRows,
  type FileTree as FileTreeModel,
  type FileTreeRow,
} from "@/stores/react/file-tree";
import type { WorkspaceDirEntry } from "@/services/workspace-files.service";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import { useShell } from "@/composables/react/useShell";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import { Button } from "../ui/Button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import { Input } from "../ui/Input";
import { LoadingRow } from "../ui/LoadingRow";
import { Placeholder } from "../ui/Placeholder";
import { Spinner } from "../ui/Spinner";
import { FileTreeResults, FileTreeSearchBox } from "./FileTreeSearch";
import { RowTooltipArea } from "./RowTooltipArea";
import { TreeColumn } from "./TreeColumn";
import { FileMark, FileName, FolderMark, TreeRow, treeIndent } from "./TreeRow";

interface FileTreeProps {
  cwd: string;
  /** 所在标签是否可见。 */
  visible: boolean;
  /** 当前文件；打开树或换文件时定位到它。 */
  selected: string;
  /** 高亮的行，可能是点中的文件夹，由文件面板持有。 */
  highlight: string;
  onSelect(path: string, line?: number): void;
  onPickFolder(path: string): void;
  onOpen(): void;
}

/**
 * 工作区全量文件树（对齐 Claude Desktop 极简形态）：顶部只有一个搜索框，直接输入筛选文件名，`?` 开头搜内容；
 * 新建、改名、移入回收站等都在右键菜单里。
 */
export const FileTree = memo(function FileTree({
  open,
  side,
  onCollapse,
  ...props
}: FileTreeProps & { open: boolean; side: "left" | "right"; onCollapse(): void }) {
  const workbench = useApplication().workbench!,
    { t } = useCoreMessages(),
    { cwd, visible } = props,
    [tree, setTree] = useState<FileTreeModel | null>(null);
  useLayoutEffect(() => {
    const tree = workbench.tree(cwd);
    setTree(tree);
    return () => tree.dispose();
  }, [workbench, cwd]);
  return (
    <TreeColumn
      open={open}
      side={side}
      visible={visible}
      hideWhenNarrow
      label={t("sidePanel.fileTree.open")}
      className={side === "left" ? "col-start-1 row-start-2" : "col-start-3 row-start-2"}
      onCollapse={onCollapse}
    >
      {(shown) => tree && <FileTreeView {...props} tree={tree} shown={shown && visible} />}
    </TreeColumn>
  );
});

/** 正在输入的名字：新建时插在目录 `dir` 的开头，改名时替换 `path` 那一行。 */
type Naming =
  | { kind: "newFile" | "newFolder"; dir: string; depth: number }
  | { kind: "rename"; path: string; name: string; depth: number };

const NAME_PLACEHOLDER: Record<Naming["kind"], string> = {
  newFile: "sidePanel.fileTree.newFilePlaceholder",
  newFolder: "sidePanel.fileTree.newFolderPlaceholder",
  rename: "sidePanel.fileTree.renamePlaceholder",
};

function FileTreeView({
  tree,
  cwd,
  visible,
  shown,
  selected,
  highlight,
  onSelect,
  onPickFolder,
  onOpen,
}: FileTreeProps & { tree: FileTreeModel; shown: boolean }) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    { copyPath, reveal } = useFileActions(),
    list = useRef<HTMLDivElement>(null),
    searchInput = useRef<HTMLInputElement>(null),
    { dirs, expanded, search } = useStore(tree.store),
    rows = useMemo(() => fileTreeRows({ dirs, expanded }, cwd), [dirs, expanded, cwd]),
    root = dirs.get(cwd),
    [query, setQuery] = useState(""),
    [caseSensitive, setCaseSensitive] = useState(false),
    [naming, setNaming] = useState<Naming | null>(null),
    [trashing, setTrashing] = useState<WorkspaceDirEntry | null>(null),
    // 右键点中的行；点在空白处为 null
    [menuRow, setMenuRow] = useState<FileTreeRow | null>(null);

  useEffect(() => tree.setVisible(shown), [tree, shown]);
  useEffect(() => {
    if (!shown) return;
    if (!selected) return searchInput.current?.focus({ preventScroll: true });
    void tree.reveal(selected).then(() =>
      list.current
        ?.querySelector(`[data-path="${CSS.escape(selected)}"]`)
        ?.scrollIntoView({ block: "nearest" }),
    );
  }, [tree, selected, shown]);

  const content = query.startsWith("?"),
    text = (content ? query.slice(1) : query).trim(),
    // 换了搜索方式但新的还没开始时，不拿旧结果充数
    results = search?.content === content ? search : null;
  useEffect(() => {
    if (!text) return void tree.search(null);
    const timer = setTimeout(
      () => void tree.search({ content, text, caseSensitive }),
      content ? 220 : 160,
    );
    return () => clearTimeout(timer);
  }, [tree, content, text, caseSensitive]);

  // ⇧⌘F / Ctrl+Shift+F：打开文件树并聚焦搜索框，预填 `?` 进入全文搜索（对齐 Claude Desktop）
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== "f")
        return;
      event.preventDefault();
      // 先渲染出打开的树和 `?`，光标才能放到末尾
      flushSync(() => {
        onOpen();
        setQuery((value) => (value.startsWith("?") ? value : `?${value}`));
      });
      const input = searchInput.current;
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(input.value.length, input.value.length);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, onOpen]);

  const activate = useCallback(
    (entry: WorkspaceDirEntry) => {
      if (!entry.isDir) return onSelect(entry.path);
      onPickFolder(entry.path);
      tree.toggle(entry.path);
    },
    [tree, onSelect, onPickFolder],
  );
  function onRowKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const row = (event.target as Element).closest<HTMLElement>("[role=treeitem]");
    if (!row) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key],
      toggles = { ArrowRight: "false", ArrowLeft: "true" }[event.key];
    if (step) {
      const all = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=treeitem]")];
      all[all.indexOf(row) + step]?.focus();
    } else if (toggles && row.getAttribute("aria-expanded") === toggles) {
      tree.toggle(row.dataset.path!);
    } else return;
    event.preventDefault();
  }

  /** 执行一次文件操作并提示结果；返回是否成功。 */
  async function run(action: () => Promise<unknown>, done: string) {
    try {
      await action();
      app.foundation.notices.showNotice("success", t(done));
      return true;
    } catch {
      app.foundation.notices.showNotice("error", t("sidePanel.fileTree.operationFailed"));
      return false;
    }
  }
  function create(kind: "newFile" | "newFolder") {
    if (menuRow) tree.expand(menuRow.entry.path);
    setQuery("");
    setNaming({
      kind,
      dir: menuRow?.entry.path ?? cwd,
      depth: menuRow ? menuRow.depth + 1 : 0,
    });
  }
  function submitName(target: Naming, name: string) {
    if (target.kind === "rename")
      // 打开着的标签跟到新路径，没保存的改动一起过去
      return run(
        () => panels.renameFile(target.path, () => tree.rename(target.path, name)),
        "sidePanel.fileTree.renamed",
      );
    return run(
      async () =>
        target.kind === "newFile"
          ? onSelect(await tree.createFile(target.dir, name))
          : tree.createDir(target.dir, name),
      "sidePanel.fileTree.created",
    );
  }

  const nameInput = naming && (
    <NameInput
      key={naming.kind === "rename" ? naming.path : `${naming.kind}:${naming.dir}`}
      depth={naming.depth}
      initial={naming.kind === "rename" ? naming.name : ""}
      placeholder={t(NAME_PLACEHOLDER[naming.kind])}
      onSubmit={(name) => submitName(naming, name)}
      onClose={() => setNaming(null)}
    />
  );
  const namingIn = (dir: string) => naming?.kind !== "rename" && naming?.dir === dir && nameInput;

  return (
    <>
      <FileTreeSearchBox
        ref={searchInput}
        value={query}
        busy={!!text && (!results || results.status === "searching")}
        caseSensitive={content ? caseSensitive : null}
        onChange={setQuery}
        onCaseSensitiveChange={setCaseSensitive}
      />
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <RowTooltipArea
            ref={list}
            active={shown}
            role="tree"
            className="relative min-h-0 flex-1 overflow-auto px-1.5 py-1"
            onKeyDown={onRowKeyDown}
            onContextMenu={(event) => {
              const path = (event.target as Element).closest<HTMLElement>("[data-path]")?.dataset.path;
              setMenuRow(rows.find((row) => row.entry.path === path) ?? null);
            }}
          >
            {text ? (
              <FileTreeResults search={results} onSelect={onSelect} />
            ) : !root ? (
              <LoadingRow label={t("sidePanel.fileTree.loading")} />
            ) : root === "failed" ? (
              <Placeholder plain tone="destructive">
                {t("sidePanel.fileTree.loadFailed")}
              </Placeholder>
            ) : (
              <>
                {namingIn(cwd)}
                {rows.map(({ entry, depth, expanded }) => (
                  <Fragment key={entry.path}>
                    {naming?.kind === "rename" && naming.path === entry.path ? (
                      nameInput
                    ) : (
                      <EntryRow
                        entry={entry}
                        depth={depth}
                        expanded={expanded}
                        loading={expanded && !dirs.has(entry.path)}
                        selected={entry.path === highlight}
                        onActivate={activate}
                      />
                    )}
                    {namingIn(entry.path)}
                    {expanded && dirs.get(entry.path) === "failed" && (
                      <p
                        className="py-1 pr-2 text-xs text-destructive"
                        style={{ paddingLeft: treeIndent(depth + 1) }}
                      >
                        {t("sidePanel.fileTree.loadFailed")}
                      </p>
                    )}
                  </Fragment>
                ))}
                {!rows.length && !naming && (
                  <Placeholder plain>{t("sidePanel.fileTree.empty")}</Placeholder>
                )}
              </>
            )}
          </RowTooltipArea>
        </ContextMenuTrigger>
        <ContextMenuContent
          onCloseAutoFocus={(event) => {
            // 焦点已经在输入框里：菜单收起时抢回去会触发失焦，输入框随即关掉
            if (naming) event.preventDefault();
          }}
        >
          {(!menuRow || menuRow.entry.isDir) && (
            <>
              <ContextMenuItem onSelect={() => create("newFile")}>
                <IconFilePlus />
                {t("sidePanel.fileTree.newFile")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => create("newFolder")}>
                <IconFolderPlus />
                {t("sidePanel.fileTree.newFolder")}
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          )}
          {menuRow ? (
            <>
              <ContextMenuItem
                onSelect={() =>
                  setNaming({
                    kind: "rename",
                    path: menuRow.entry.path,
                    name: menuRow.entry.name,
                    depth: menuRow.depth,
                  })
                }
              >
                <IconPencil />
                {t("sidePanel.fileTree.rename")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => void copyPath(menuRow.entry.path)}>
                <IconCopy />
                {t("sidePanel.file.copyPath")}
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => void reveal(menuRow.entry.path)}>
                <IconFolderOpen />
                {t(revealInFileManagerKey())}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem variant="destructive" onSelect={() => setTrashing(menuRow.entry)}>
                <IconTrash />
                {t("sidePanel.fileTree.delete")}
              </ContextMenuItem>
            </>
          ) : (
            <ContextMenuItem onSelect={() => void tree.refreshAll()}>
              <IconRefresh />
              {t("sidePanel.file.refresh")}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <TrashDialog
        entry={trashing}
        onConfirm={(entry) => run(() => tree.trash(entry.path), "sidePanel.fileTree.deleted")}
        onClose={() => setTrashing(null)}
      />
    </>
  );
}

const EntryRow = memo(function EntryRow({
  entry,
  depth,
  expanded,
  loading,
  selected,
  onActivate,
}: FileTreeRow & {
  loading: boolean;
  selected: boolean;
  onActivate(entry: WorkspaceDirEntry): void;
}) {
  return (
    <TreeRow
      depth={depth}
      selected={selected}
      role="treeitem"
      data-path={entry.path}
      data-row-tooltip={entry.name}
      aria-level={depth + 1}
      aria-selected={selected}
      aria-expanded={entry.isDir ? expanded : undefined}
      onClick={() => onActivate(entry)}
    >
      {entry.isDir ? <FolderMark expanded={expanded} /> : <FileMark name={entry.name} />}
      <FileName name={entry.name} />
      {loading && <Spinner />}
    </TreeRow>
  );
});

/** 行内输入名字：回车确认，Esc 或点别处取消；没能执行时留着让用户改。 */
function NameInput({
  depth,
  initial,
  placeholder,
  onSubmit,
  onClose,
}: {
  depth: number;
  initial: string;
  placeholder: string;
  onSubmit(name: string): Promise<boolean>;
  onClose(): void;
}) {
  const input = useRef<HTMLInputElement>(null),
    [value, setValue] = useState(initial),
    [busy, setBusy] = useState(false);
  // 菜单项先执行动作、再关菜单：这时菜单还锁着焦点，下一帧才放开
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  async function submit() {
    const name = value.trim();
    if (busy) return;
    // 只收单段名字，不能借路径跳到别的目录
    if (!name || name === initial || name === "." || name === ".." || /[\\/]/.test(name))
      return onClose();
    setBusy(true);
    if (await onSubmit(name)) onClose();
    else setBusy(false);
  }
  return (
    <div className="my-0.5 pr-1.5" style={{ paddingLeft: treeIndent(depth) }}>
      <Input
        ref={input}
        size="sm"
        type="text"
        value={value}
        readOnly={busy}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          if (event.key === "Enter") void submit();
          else onClose();
        }}
        onBlur={onClose}
        placeholder={placeholder}
      />
    </div>
  );
}

/** 移入系统回收站前的确认；不永久删除。 */
function TrashDialog({
  entry,
  onConfirm,
  onClose,
}: {
  entry: WorkspaceDirEntry | null;
  onConfirm(entry: WorkspaceDirEntry): Promise<boolean>;
  onClose(): void;
}) {
  const { t } = useCoreMessages(),
    [busy, setBusy] = useState(false),
    // 收起动画期间仍显示原来的名字
    name = useRef("");
  if (entry) name.current = entry.name;
  return (
    <Dialog open={!!entry} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{t("sidePanel.fileTree.deleteTitle")}</DialogTitle>
          <DialogDescription>
            {t("sidePanel.fileTree.deleteDescription", { name: name.current })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" size="lg" disabled={busy} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="destructive"
            size="lg"
            disabled={busy}
            onClick={async () => {
              if (!entry) return;
              setBusy(true);
              if (await onConfirm(entry)) onClose();
              setBusy(false);
            }}
          >
            {t("sidePanel.fileTree.deleteConfirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
