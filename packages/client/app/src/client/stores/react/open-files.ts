import { createStore } from "zustand/vanilla";
import type {
  fileViewerService,
  FileViewSnapshot,
} from "@/services/file-viewer.service";
import type { CheckedTextRead } from "@/types/host/files";
import { isDocumentPreviewPath } from "@/lib/document-preview";
import { logger } from "@/lib/logger";
import { filePathKey } from "@/lib/path-display";
import { formatTextFile, parseTextFile, type TextFormat } from "@/lib/text-format";
import { isPathWithin, remapWorktreeCwd } from "@/lib/workspace";

/** 停止输入多久后自动保存（同 Claude Desktop）。 */
export const AUTO_SAVE_DELAY_MS = 1000;

type FileService = Pick<typeof fileViewerService, "read" | "readChecked" | "writeChecked">;
type Schedule = (run: () => void, ms: number) => () => void;

/** 保存没成功的原因：磁盘上被别处改过、文件已不在、写入失败。 */
export type SaveProblem =
  | { kind: "conflict" }
  | { kind: "missing" }
  | { kind: "failed"; reason: string };

/** 改动还没写进磁盘的原因：`pending` 稍后自动保存，`manual` 只能由用户按「保存」，其余是保存没成功、等用户决定。 */
export type UnsavedReason = "pending" | "manual" | SaveProblem["kind"];

export interface OpenFileState {
  path: string;
  snapshot: FileViewSnapshot | null;
  loading: boolean;
  error: boolean;
  /** 编辑中的文本，换行统一为 `\n`；不能在线编辑的文件为 null。 */
  text: string | null;
  /** 与磁盘一致的那份文本；和 `text` 不同就是有改动没保存。 */
  savedText: string | null;
  /** 受保护的配置文件，或含无法解码的字符：不自动保存。 */
  manualSave: boolean;
  hasReplacementChars: boolean;
  /** 能看但超过在线编辑的体积上限。 */
  tooLargeToEdit: boolean;
  saving: boolean;
  problem: SaveProblem | null;
}

/**
 * 一个打开的文件。编辑、保存、冲突都以它为准，与有几个标签开着它、编辑器是否挂载无关；
 * 编辑器只显示 `text` 并上报输入，写入的成败始终有人接。
 */
function createOpenFile(files: FileService, path: string, schedule: Schedule) {
  const store = createStore<OpenFileState>(() => ({
    path,
    snapshot: null,
    loading: !isDocumentPreviewPath(path),
    error: false,
    text: null,
    savedText: null,
    manualSave: false,
    hasReplacementChars: false,
    tooLargeToEdit: false,
    saving: false,
    problem: null,
  }));
  // 与 savedText 配套：写入时据此确认磁盘上还是当初那份，并还原换行与 BOM
  let hash: string | null = null,
    format: TextFormat = { bom: "", lineBreak: "\n" },
    writing: Promise<void> | null = null,
    writes = 0,
    reads = 0,
    discarding = false,
    cancelTimer: (() => void) | undefined;

  function unsaved(): UnsavedReason | null {
    const { text, savedText, manualSave, problem } = store.getState();
    if (text === savedText) return null;
    return problem?.kind ?? (manualSave ? "manual" : "pending");
  }

  function stopTimer() {
    cancelTimer?.();
    cancelTimer = undefined;
  }

  function scheduleSave() {
    stopTimer();
    if (unsaved() === "pending") cancelTimer = schedule(() => void save(), AUTO_SAVE_DELAY_MS);
  }

  /** 读取磁盘。文档预览自己取内容，不走这里。 */
  async function load(): Promise<void> {
    const { path } = store.getState();
    if (isDocumentPreviewPath(path)) return;
    const read = ++reads;
    store.setState({ loading: true, error: false });
    // 写入期间读到的可能是旧内容，等写完再读
    while (writing) await writing;
    const seen = writes;
    try {
      const snapshot = await files.read(path);
      // 非 UTF-8 的 CSV/TSV 只读展示，避免按 UTF-8 保存时改写原编码
      const readable =
        snapshot.isFile &&
        !snapshot.tooLarge &&
        snapshot.text !== null &&
        (snapshot.textEncoding ?? "utf-8") === "utf-8";
      const checked = readable ? await files.readChecked(path).catch(() => null) : null;
      if (read !== reads) return;
      // 读的过程中保存过：手里的内容已经过时，重读
      if (seen !== writes || writing) return load();
      receive(snapshot, checked);
    } catch (error) {
      if (read !== reads) return;
      logger.warn("[react:open-files] read failed", { path, error });
      // 有改动时留着编辑器，不能用出错页盖掉
      discarding = false;
      store.setState({ error: !unsaved(), loading: false });
    }
  }

  function receive(snapshot: FileViewSnapshot, checked: CheckedTextRead | null) {
    if (unsaved() && !discarding) {
      // 有没保存的改动：文本不动，只核对磁盘上还是不是当初那份
      store.setState((state) => ({
        loading: false,
        manualSave: checked?.savesOnlyOnPress ?? state.manualSave,
        problem: !snapshot.exists
          ? { kind: "missing" }
          : checked?.hash !== hash
            ? { kind: "conflict" }
            : state.problem?.kind === "failed"
              ? state.problem
              : null,
      }));
      scheduleSave();
      return;
    }
    discarding = false;
    const editable = checked && !checked.tooLarge && !checked.binary ? checked.text : null;
    const parsed = editable === null ? null : parseTextFile(editable);
    hash = checked?.hash ?? null;
    if (parsed) format = parsed.format;
    store.setState({
      snapshot,
      loading: false,
      error: false,
      text: parsed?.text ?? null,
      savedText: parsed?.text ?? null,
      manualSave: checked?.savesOnlyOnPress ?? false,
      hasReplacementChars: checked?.hasReplacementChars ?? false,
      tooLargeToEdit: checked?.tooLarge ?? false,
      problem: null,
    });
  }

  /** 写入一次。`force` 不核对磁盘，只在用户确认覆盖或重建时用。 */
  async function save(force = false): Promise<void> {
    stopTimer();
    // 同时只有一次写入：后来的等前一次写完，核对用的哈希才是对的
    while (writing) await writing;
    const { text, savedText } = store.getState();
    if (text === null || (text === savedText && !force)) return;
    writing = write(text, force ? null : hash);
    await writing;
  }

  async function write(text: string, expected: string | null) {
    store.setState({ saving: true });
    let problem: SaveProblem | null;
    try {
      const result = await files.writeChecked(
        store.getState().path,
        formatTextFile(text, format),
        expected,
      );
      if (result.status === "ok") {
        problem = null;
        hash = result.hash;
        store.setState(({ snapshot }) => ({
          savedText: text,
          snapshot: snapshot && { ...snapshot, sizeBytes: result.sizeBytes },
        }));
      } else {
        problem =
          result.status === "denied"
            ? { kind: "failed", reason: result.reason }
            : { kind: result.status };
      }
    } catch (error) {
      problem = { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
    writes += 1;
    writing = null;
    store.setState({ saving: false, problem });
    // 写的途中又有输入，接着排下一次
    scheduleSave();
  }

  return {
    store,
    load,
    save,
    unsaved,
    stopTimer,
    edit(text: string) {
      const current = store.getState().text;
      if (current === null || current === text) return;
      store.setState({ text });
      scheduleSave();
    },
    /** 失去焦点时立即写，不等停顿；手动保存与等用户决定的不动。 */
    saveIfPending() {
      if (unsaved() === "pending") void save();
    },
    /** 把会自动保存的改动写完；返回时要么已保存，要么留下了没保存的原因。 */
    async settle() {
      while (writing || unsaved() === "pending") await (writing ?? save());
    },
    /** 放弃改动，换成磁盘上现在的内容；读到之前留着原来的文本。 */
    async discard() {
      stopTimer();
      discarding = true;
      await load();
    },
    moveTo(path: string) {
      store.setState({ path });
    },
    /** 显示的文本对应的文件原文，评论据此认领同一份源码。只读文件的写法没有拆出来，直接用读到的原文。 */
    source(text: string) {
      const { text: editing, snapshot } = store.getState();
      return editing === null ? (snapshot?.text ?? "") : formatTextFile(text, format);
    },
  };
}
type OpenFileEntry = ReturnType<typeof createOpenFile>;

/** 界面上显示的文本：可编辑的取编辑中的，只读的取读到的；换行统一成 `\n`。没有文本时为 null。 */
export function shownText({ text, snapshot }: OpenFileState): string | null {
  return text ?? snapshot?.text?.replace(/\r\n?/g, "\n") ?? null;
}

const defaultSchedule: Schedule = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

/**
 * 应用里打开着的文件，同一个文件只有一份。面板打开时取得、收起时释放；没有面板用了、也没有改动要保存才回收，
 * 因此切会话、面板被淘汰都不丢改动。
 */
export function createOpenFiles(files: FileService, schedule: Schedule = defaultSchedule) {
  const entries = new Map<string, { file: OpenFileEntry; holders: number }>();
  const at = (path: string) => entries.get(filePathKey(path))?.file;
  /** 有没有文件的内容还没写进磁盘，含标签已经不在、改动还留着的；静默更新据此推迟重启。 */
  const store = createStore(() => ({ unsaved: false }));
  function syncUnsaved() {
    const unsaved = [...entries.values()].some(({ file }) => file.unsaved() !== null);
    if (unsaved !== store.getState().unsaved) store.setState({ unsaved });
  }
  function create(path: string) {
    const file = createOpenFile(files, path, schedule);
    file.store.subscribe(syncUnsaved);
    return { file, holders: 0 };
  }

  return {
    store,
    /** 取得一个文件并读取最新内容；已经打开的共用同一份。 */
    open(path: string) {
      const key = filePathKey(path);
      const entry = entries.get(key) ?? create(path);
      entries.set(key, entry);
      entry.holders += 1;
      void entry.file.load();
      let released = false;
      return {
        ...entry.file,
        release() {
          if (released) return;
          released = true;
          entry.holders -= 1;
          void entry.file.settle().then(() => {
            if (entry.holders || entry.file.unsaved()) return;
            // 期间可能改过名，按现在的路径找；同一路径也可能已经换成新的一份
            const current = filePathKey(entry.file.store.getState().path);
            if (entries.get(current) === entry) entries.delete(current);
          });
        },
      };
    },
    unsaved: (path: string) => at(path)?.unsaved() ?? null,
    settle: async (path: string) => at(path)?.settle(),
    save: async (path: string) => at(path)?.save(),
    /** 用户确认不保存：扔掉这份改动，再打开时从磁盘读。 */
    forget(path: string) {
      at(path)?.stopTimer();
      entries.delete(filePathKey(path));
      syncUnsaved();
    },
    /**
     * 改名或移动文件、文件夹。先写完会自动保存的改动，免得之后写回旧路径；
     * 只能手动保存或保存没成功的改动跟到新路径上。
     */
    async rename(from: string, run: () => Promise<string>) {
      const inside = [...entries].filter(([, { file }]) =>
        isPathWithin(from, file.store.getState().path),
      );
      await Promise.all(inside.map(([, { file }]) => file.settle()));
      const to = await run();
      for (const [key, entry] of inside) {
        if (entries.get(key) !== entry) continue;
        const moved = remapWorktreeCwd(from, to, entry.file.store.getState().path);
        entries.delete(key);
        entries.set(filePathKey(moved), entry);
        entry.file.moveTo(moved);
      }
      return to;
    },
    /** 页面即将卸载，等不到结果：把会自动保存的改动立即发出去。 */
    flush() {
      for (const { file } of entries.values()) file.saveIfPending();
    },
    dispose() {
      this.flush();
      for (const { file } of entries.values()) file.stopTimer();
      entries.clear();
    },
  };
}
export type OpenFile = ReturnType<ReturnType<typeof createOpenFiles>["open"]>;
