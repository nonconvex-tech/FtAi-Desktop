import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import {
  IconAlertTriangle,
  IconCode,
  IconEye,
  IconFileUnknown,
  IconFolderOpen,
  IconPencil,
  IconSearch,
  IconTable,
} from "@tabler/icons-react";
import {
  buildLocalMediaUrl,
  classifyUnsupportedPreviewKind,
  type UnsupportedPreviewKind,
} from "@shared/local-media";
import type { PanelTab } from "@/stores/react/panel-state";
import { shownText, type OpenFile } from "@/stores/react/open-files";
import type { ReadingPosition } from "@/stores/react/workbench";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import { isCsvPreviewPath } from "@/lib/csv";
import { isDocumentPreviewPath } from "@/lib/document-preview";
import { displayFileName } from "@/lib/path-display";
import { Markdown } from "../chat/Markdown";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { LoadingRow } from "../ui/LoadingRow";
import { Spinner } from "../ui/Spinner";
import { StatusDot } from "../ui/StatusDot";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { CodeEditor, type CodeEditorHandle } from "./CodeEditor";
import { CsvPreview } from "./CsvPreview";
import { DocumentPreview } from "./DocumentPreview";
import { FileFallbackActions } from "./FileFallbackActions";
import { FileInfo } from "./FileInfo";
import { FileOptionsMenu, FileToolbar } from "./FileToolbar";
import { keepScroll } from "./keep-scroll";
import { AudioPreview, ImagePreview, VideoPreview, formatFileSize } from "./MediaPreview";

type FileTab = Extract<PanelTab, { kind: "file" }>;

/** 既能预览又能看源码的格式，以及切回预览的按钮。 */
const PREVIEWS = {
  markdown: {
    label: "sidePanel.file.viewPreview",
    text: "sidePanel.file.previewAction",
    Icon: IconEye,
  },
  csv: {
    label: "sidePanel.file.csv.viewTable",
    text: "sidePanel.file.csv.viewTable",
    Icon: IconTable,
  },
} as const;

const UNSUPPORTED: Record<UnsupportedPreviewKind, string> = {
  video: "sidePanel.file.unsupportedVideo",
  audio: "sidePanel.file.unsupportedAudio",
  image: "sidePanel.file.unsupportedImage",
  archive: "sidePanel.file.unsupportedArchive",
  binary: "sidePanel.file.binary",
};

interface FileViewProps {
  tab: FileTab;
  visible: boolean;
  cwd?: string;
  /** 路径类操作的对象，见 FileOptionsMenu。 */
  target: string;
  treeToggle: ReactNode;
  onShowInTree(): void;
}

/** 一个文件的工具栏与内容。由 FilePanel 按路径重建，视图切换等状态随之回到默认，不逐项清。 */
export function FileView(props: FileViewProps) {
  const files = useApplication().workbench!.files,
    { path } = props.tab,
    [file, setFile] = useState<OpenFile | null>(null);
  // 取得与释放成对放在 Effect 里；在绘制前完成，不会先闪一帧空白
  useLayoutEffect(() => {
    const file = files.open(path);
    setFile(file);
    return () => file.release();
  }, [files, path]);
  return file && <OpenedFile {...props} file={file} />;
}

function OpenedFile({
  file,
  tab,
  visible,
  cwd,
  target,
  treeToggle,
  onShowInTree,
}: FileViewProps & { file: OpenFile }) {
  const { path } = tab,
    { t } = useCoreMessages(),
    { copyText } = useFileActions(),
    editor = useRef<CodeEditorHandle>(null),
    [refresh, setRefresh] = useState(0),
    reading = useApplication().workbench!.reading(tab.id, path),
    [source, showSource] = useState(reading.source),
    csv = isCsvPreviewPath(path);
  const setSource = useCallback(
    (source: boolean) => {
      if (reading.source !== source) reading.scroll = undefined;
      reading.source = source;
      showSource(source);
    },
    [reading],
  );
  // 表格行与源码行不一一对应，带行号打开 CSV（搜索结果、行号链接）时直接进源码定位。
  useEffect(() => {
    if (csv && tab.line !== undefined && reading.revealed !== tab.revealSeq) setSource(true);
  }, [csv, reading, tab.line, tab.revealSeq, setSource]);
  // 只取会改变工具栏与内容类型的字段：打字时正文一直在变，不该让整块重绘
  const { snapshot, manualSave, saving, problem, editable, dirty } = useStore(
    file.store,
    useShallow((s) => ({
      snapshot: s.snapshot,
      manualSave: s.manualSave,
      saving: s.saving,
      problem: s.problem,
      editable: s.text !== null,
      dirty: s.text !== s.savedText,
    })),
  );

  const readable = editable || (snapshot?.text ?? null) !== null,
    preview = !readable
      ? null
      : csv
        ? "csv"
        : snapshot?.mimeType === "text/markdown"
          ? "markdown"
          : null,
    previewing = preview !== null && !source,
    // Markdown 与 CSV 默认显示预览，切到源码后才用编辑器
    sourcing = readable && !previewing,
    editing = editable && sourcing,
    toggle =
      preview &&
      (source
        ? PREVIEWS[preview]
        : {
            label: "sidePanel.file.viewSource",
            text: editable ? "sidePanel.file.editAction" : "sidePanel.file.viewSource",
            Icon: editable ? IconPencil : IconCode,
          });

  return (
    <>
      <FileToolbar
        title={
          <>
            <FileInfo
              file={file}
              path={path}
              cwd={cwd}
              editing={editing}
              editor={editor}
              onShowInTree={onShowInTree}
            />
            {/* 受保护文件未保存或保存没成功时在文件名旁露一个极轻圆点；看预览时编辑器里的横幅不在，也靠它提醒 */}
            {((manualSave && dirty) || problem) && (
              <StatusDot tone={problem ? "danger" : "info"} />
            )}
          </>
        }
        actions={
          <>
            {/* 对齐 Claude Desktop：普通文件走 1000ms 静默自动保存、不放保存按钮；仅受保护文件改脏时才出现「取消 / 保存」。 */}
            {editing && manualSave && dirty && (
              <div className="mr-1 flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => editor.current?.discardChanges()}
                >
                  {t("sidePanel.file.cancelEdit")}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  disabled={saving}
                  onClick={() => void file.save()}
                >
                  {saving && <Spinner />}
                  {t("sidePanel.file.saveFile")}
                </Button>
              </div>
            )}
            {toggle && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t(toggle.label)}
                    aria-pressed={source}
                    // 受保护文件或保存没成功的修改要先保存或取消，才能切到预览
                    disabled={editing && dirty && (manualSave || problem !== null)}
                    onClick={() => setSource(!source)}
                  >
                    <toggle.Icon aria-hidden="true" />
                    <span>{t(toggle.text)}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t(toggle.label)}</TooltipContent>
              </Tooltip>
            )}
            {sourcing && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    aria-label={t("sidePanel.file.findInFile")}
                    onClick={() => editor.current?.openFind()}
                  >
                    <IconSearch />
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t("sidePanel.file.findInFile")} (⌘F)</TooltipContent>
              </Tooltip>
            )}
            <FileOptionsMenu
              target={target}
              hasTree={!!cwd}
              onGoToLine={sourcing ? () => editor.current?.openGoToLine() : undefined}
              onCopyText={
                readable
                  ? () => void copyText(shownText(file.store.getState()) ?? "")
                  : undefined
              }
              onRefresh={() => {
                void file.load();
                setRefresh((value) => value + 1);
              }}
            />
            {treeToggle}
          </>
        }
      />
      <div className="relative col-start-2 row-start-2 flex min-h-0 min-w-0 flex-col">
        <FileContent
          file={file}
          tab={tab}
          visible={visible}
          refresh={refresh}
          preview={previewing ? preview : null}
          reading={reading}
          editor={editor}
          onShowSource={() => setSource(true)}
        />
      </div>
    </>
  );
}

/** 按文件类型与读取结果选一种显示方式。 */
function FileContent({
  file,
  tab,
  visible,
  refresh,
  preview,
  reading,
  editor,
  onShowSource,
}: {
  file: OpenFile;
  tab: FileTab;
  visible: boolean;
  /** 手动刷新的次数：文档与媒体自己读取内容，靠它重新加载。 */
  refresh: number;
  /** 正在显示的预览；为空时显示源码。 */
  preview: keyof typeof PREVIEWS | null;
  reading: ReadingPosition;
  editor: RefObject<CodeEditorHandle>;
  onShowSource(): void;
}) {
  const { path } = tab,
    { t, n } = useCoreMessages(),
    { snapshot, loading, error, editable, tooLargeToEdit } = useStore(
      file.store,
      useShallow((s) => ({
        snapshot: s.snapshot,
        loading: s.loading,
        error: s.error,
        editable: s.text !== null,
        tooLargeToEdit: s.tooLargeToEdit,
      })),
    );

  // 文档预览排在过大/二进制之前：几十 MB 的 PDF 不走通用读取，否则永远到不了预览。
  if (isDocumentPreviewPath(path))
    return <DocumentPreview key={refresh} path={path} visible={visible} reading={reading} />;
  if (loading && !snapshot) return <LoadingRow fill label={t("sidePanel.file.loading")} />;
  if (error)
    return (
      <EmptyState
        fill
        tone="destructive"
        icon={<IconAlertTriangle />}
        title={t("sidePanel.file.loadFailed")}
      />
    );
  if (!snapshot) return null;
  if (!snapshot.exists)
    return <EmptyState fill icon={<IconFileUnknown />} title={t("sidePanel.file.notFound")} />;

  const openElsewhere = (
    <FileFallbackActions path={path} openLabel={t("sidePanel.file.openExternal")} />
  );
  if (snapshot.isDirectory)
    return (
      <EmptyState
        fill
        icon={<IconFolderOpen />}
        title={t("sidePanel.file.directory")}
        action={openElsewhere}
      />
    );
  if (snapshot.tooLarge)
    return (
      <EmptyState
        fill
        icon={<IconFileUnknown />}
        title={t("sidePanel.file.tooLarge", { size: formatFileSize(snapshot.sizeBytes, n) })}
        action={openElsewhere}
      />
    );

  const media = {
      path,
      src: buildLocalMediaUrl(path, refresh),
      name: displayFileName(path),
      sizeBytes: snapshot.sizeBytes,
    },
    mimeType = snapshot.mimeType ?? "";
  if (mimeType.startsWith("video/")) return <VideoPreview key={refresh} {...media} />;
  if (mimeType.startsWith("audio/")) return <AudioPreview key={refresh} {...media} />;
  if (mimeType.startsWith("image/"))
    return (
      <ImagePreview
        name={media.name}
        src={snapshot.base64 ? `data:${mimeType};base64,${snapshot.base64}` : media.src}
      />
    );

  if (preview)
    return (
      <TextPreview
        file={file}
        path={path}
        format={preview}
        visible={visible}
        reading={reading}
        onShowSource={onShowSource}
      />
    );
  if (editable || snapshot.text !== null)
    return (
      <>
        {tooLargeToEdit && <ReadOnlyNote>{t("sidePanel.file.readOnlyLarge")}</ReadOnlyNote>}
        {snapshot.textEncoding && snapshot.textEncoding !== "utf-8" && (
          <ReadOnlyNote>
            {t("sidePanel.file.csv.readOnlyEncoding", {
              encoding: snapshot.textEncoding.toUpperCase(),
            })}
          </ReadOnlyNote>
        )}
        <CodeEditor
          ref={editor}
          file={file}
          path={path}
          ownerId={tab.ownerId}
          visible={visible}
          line={tab.line}
          revealSeq={tab.revealSeq}
          reading={reading}
        />
      </>
    );
  return (
    <EmptyState
      fill
      icon={<IconFileUnknown />}
      title={t(UNSUPPORTED[classifyUnsupportedPreviewKind(path)])}
      description={t("sidePanel.file.openExternalHint")}
      action={openElsewhere}
    />
  );
}

/** 预览跟着最新改动走，正文只在这里订阅。 */
function TextPreview({
  file,
  path,
  format,
  visible,
  reading,
  onShowSource,
}: {
  file: OpenFile;
  path: string;
  format: keyof typeof PREVIEWS;
  visible: boolean;
  reading: ReadingPosition;
  onShowSource(): void;
}) {
  const text = useStore(file.store, (s) => s.text ?? s.snapshot?.text ?? ""),
    scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => (scroller.current ? keepScroll(scroller.current, reading) : undefined), [reading]);
  if (format === "csv")
    return (
      <CsvPreview
        path={path}
        text={text}
        visible={visible}
        reading={reading}
        onShowSource={onShowSource}
      />
    );
  return (
    <div ref={scroller} className="min-h-0 min-w-0 flex-1 overflow-auto">
      <div className="px-4 py-3">
        {/* 文件内容里的 stock-card 围栏按代码块显示，不渲染行情卡片 */}
        <Markdown
          trusted
          source={text}
          cwd={path.replace(/[\\/][^\\/]*$/, "")}
          stockCards={false}
        />
      </div>
    </div>
  );
}

function ReadOnlyNote({ children }: { children: ReactNode }) {
  return (
    <div className="shrink-0 border-b border-border/60 bg-muted/40 px-3 py-1 text-xs text-muted-foreground">
      {children}
    </div>
  );
}
