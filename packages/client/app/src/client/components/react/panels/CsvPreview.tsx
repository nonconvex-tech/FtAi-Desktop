import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  IconAlertTriangle,
  IconCopy,
  IconTable,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { logger } from "@/lib/logger";
import {
  CSV_ASYNC_PARSE_THRESHOLD,
  CSV_PREVIEW_MAX_COLUMNS,
  csvDelimiterForPath,
  parseCsv,
  parseCsvAsync,
  type CsvParseResult,
} from "@/lib/csv";
import { cn } from "@/lib/utils";
import type { ReadingPosition } from "@/stores/react/workbench";
import { Button } from "../ui/Button";
import { LoadingRow } from "../ui/LoadingRow";
import { EmptyState } from "../ui/EmptyState";
import { Notice } from "../ui/Notice";
import { keepScroll } from "./keep-scroll";

/** 固定行高让虚拟滚动只需按滚动位移换算可见行，不必逐行测量。 */
const ROW_HEIGHT = 32;
const HEADER_HEIGHT = 34;
const ROW_NUMBER_WIDTH = 56;
const OVERSCAN_ROWS = 8;
/** 无真实布局高度（如 jsdom 或首次挂载瞬间）时按这个高度估算可见行数。 */
const FALLBACK_VIEWPORT_HEIGHT = 600;
/** 列宽估算只取表头与前若干行，避免大文件每列都扫全表。 */
const WIDTH_SAMPLE_ROWS = 200;
const MIN_COLUMN_WIDTH = 88;
const MAX_COLUMN_WIDTH = 320;
/** 列宽 = 展示字符数 × 每格宽度 + 单元格左右内边距。 */
const CHAR_WIDTH = 7;
const CELL_PADDING = 28;

type ParseState =
  | { status: "loading" }
  | { status: "ready"; result: CsvParseResult }
  | { status: "error" };

interface CellPosition {
  /** 数据行下标（不含表头，0 起）。 */
  row: number;
  /** 列下标（0 起）。 */
  col: number;
}

/** 粗略按中日韩字符占两格估算展示宽度，只用于列宽，不参与解析。 */
function cellDisplayWidth(value: string): number {
  let width = 0;
  for (const char of value.slice(0, 64)) {
    width += (char.codePointAt(0) ?? 0) > 0x2e80 ? 2 : 1;
  }
  return width;
}

/**
 * CSV / TSV 表格预览：首行表头吸顶、行号固定左侧、行级虚拟滚动。
 * 表格只读；需要在源码视图里修改时由调用方切换，保存后 text 变化会重新解析。
 */
export function CsvPreview({
  path,
  text,
  visible,
  reading,
  onShowSource,
}: {
  path: string;
  text: string;
  visible: boolean;
  reading: ReadingPosition;
  onShowSource?: () => void;
}) {
  const app = useApplication(),
    { t, n } = useCoreMessages(),
    [activated, setActivated] = useState(visible),
    [state, setState] = useState<ParseState>({ status: "loading" }),
    [selected, setSelected] = useState<CellPosition | null>(null),
    [scrollTop, setScrollTop] = useState(0),
    [viewportHeight, setViewportHeight] = useState(0),
    scrollRef = useRef<HTMLDivElement>(null),
    frameRef = useRef<number | null>(null);

  useEffect(() => {
    if (visible && !activated) setActivated(true);
  }, [visible, activated]);

  // 文件第一次可见才解析，隐藏标签不占 CPU；换文件/保存或中止时丢弃旧结果。
  useEffect(() => {
    if (!activated) return;
    const controller = new AbortController();
    setState({ status: "loading" });
    setSelected(null);
    const failed = (error: unknown) => {
      if (controller.signal.aborted) return;
      logger.warn("[react:csv] parse failed", { path, error });
      setState({ status: "error" });
    };
    const options = { delimiter: csvDelimiterForPath(path) };
    if (text.length <= CSV_ASYNC_PARSE_THRESHOLD) {
      try {
        setState({ status: "ready", result: parseCsv(text, options) });
      } catch (error) {
        failed(error);
      }
      return () => controller.abort();
    }
    void parseCsvAsync(text, { ...options, signal: controller.signal }).then(
      (result) => {
        if (!controller.signal.aborted) setState({ status: "ready", result });
      },
      failed,
    );
    return () => controller.abort();
  }, [activated, path, text]);

  const ready = state.status === "ready" ? state.result : null;
  const rows = useMemo(() => ready?.rows ?? [], [ready]);
  const header = rows[0] ?? [];
  const dataRows = useMemo(() => (rows.length > 1 ? rows.slice(1) : []), [rows]);
  const totalColumns = useMemo(
    () => rows.reduce((max, row) => Math.max(max, row.length), 0),
    [rows],
  );
  const columnCount = Math.min(totalColumns, CSV_PREVIEW_MAX_COLUMNS);
  const columnIndexes = useMemo(
    () => Array.from({ length: columnCount }, (_, index) => index),
    [columnCount],
  );

  const columnWidths = useMemo(() => {
    const sample = rows.slice(0, WIDTH_SAMPLE_ROWS + 1);
    return Array.from({ length: columnCount }, (_, column) => {
      let max = 0;
      for (const row of sample) {
        max = Math.max(max, cellDisplayWidth(row[column] ?? ""));
        if (max * CHAR_WIDTH + CELL_PADDING >= MAX_COLUMN_WIDTH) break;
      }
      return Math.min(
        MAX_COLUMN_WIDTH,
        Math.max(MIN_COLUMN_WIDTH, max * CHAR_WIDTH + CELL_PADDING),
      );
    });
  }, [rows, columnCount]);

  const totalWidth =
    ROW_NUMBER_WIDTH + columnWidths.reduce((sum, width) => sum + width, 0);

  // 异步重新解析会重建滚动容器，每次都从记下的位置接着
  useLayoutEffect(() => {
    if (state.status === "ready" && scrollRef.current) return keepScroll(scrollRef.current, reading);
  }, [state.status, reading]);

  // 容器可见高度决定虚拟窗口；隐藏标签不测量，回到可见时重新量。
  // 滚动容器重建后，虚拟窗口也在这里与它的位置对齐。
  useEffect(() => {
    if (state.status !== "ready" || !visible) return;
    const node = scrollRef.current;
    if (!node) return;
    setScrollTop(node.scrollTop);
    const measure = () => setViewportHeight(node.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [state.status, visible, columnCount]);

  const onScroll = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null;
      setScrollTop(node.scrollTop);
    });
  }, []);

  useEffect(
    () => () => {
      if (frameRef.current !== null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    },
    [],
  );

  const effectiveHeight = viewportHeight > 0 ? viewportHeight : FALLBACK_VIEWPORT_HEIGHT;
  const firstVisible = Math.floor(Math.max(0, scrollTop - HEADER_HEIGHT) / ROW_HEIGHT);
  const startRow = Math.max(0, firstVisible - OVERSCAN_ROWS);
  const endRow = Math.min(
    dataRows.length,
    startRow + Math.ceil(effectiveHeight / ROW_HEIGHT) + OVERSCAN_ROWS * 2,
  );
  const topSpacerHeight = startRow * ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(0, dataRows.length - endRow) * ROW_HEIGHT;

  const selectedValue =
    selected === null ? "" : (rows[selected.row + 1]?.[selected.col] ?? "");

  const copyCell = useCallback(() => {
    if (selected === null) return;
    const value = rows[selected.row + 1]?.[selected.col] ?? "";
    void app.content.copy(value).then(
      () =>
        app.foundation.notices.showNotice(
          "success",
          t("sidePanel.file.csv.cellCopied"),
        ),
      () =>
        app.foundation.notices.showNotice(
          "error",
          t("sidePanel.file.csv.copyFailed"),
        ),
    );
  }, [app, rows, selected, t]);

  if (state.status === "loading") {
    return (
      <LoadingRow fill label={t("sidePanel.file.csv.loading")} />
    );
  }

  if (state.status === "error") {
    return (
      <EmptyState
        fill
        tone="destructive"
        icon={<IconAlertTriangle />}
        title={t("sidePanel.file.csv.parseFailed")}
        action={
          onShowSource && (
            <Button variant="outline" size="sm" onClick={onShowSource}>
              {t("sidePanel.file.viewSource")}
            </Button>
          )
        }
      />
    );
  }

  if (rows.length === 0) {
    return (
      <EmptyState fill icon={<IconTable />} title={t("sidePanel.file.csv.empty")} />
    );
  }

  const notices: string[] = [];
  for (const warning of state.result.warnings) {
    if (warning.code === "unterminatedQuote") {
      notices.push(t("sidePanel.file.csv.unterminatedQuote"));
    } else if (warning.code === "rowsTruncated") {
      notices.push(
        t("sidePanel.file.csv.rowsTruncated", { count: n(warning.maxRows) }),
      );
    }
  }
  if (totalColumns > CSV_PREVIEW_MAX_COLUMNS) {
    notices.push(
      t("sidePanel.file.csv.columnsTruncated", {
        count: n(CSV_PREVIEW_MAX_COLUMNS),
      }),
    );
  }

  const spacerStyle = (height: number): CSSProperties => ({ height });
  const selectionSummary =
    selected === null
      ? null
      : t("sidePanel.file.csv.selectedCell", {
          row: n(selected.row + 2),
          column: n(selected.col + 1),
        });

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {notices.length > 0 && (
        <Notice
          tone="warning"
          className="m-2 shrink-0"
          title={notices.map((notice, index) => (
            <div key={index}>{notice}</div>
          ))}
          action={
            onShowSource && (
              <Button variant="ghost" size="xs" onClick={onShowSource}>
                {t("sidePanel.file.viewSource")}
              </Button>
            )
          }
        />
      )}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 min-w-0 flex-1 overflow-auto bg-background"
      >
        <table
          aria-label={t("sidePanel.file.csv.tableLabel")}
          className="border-separate border-spacing-0 text-left text-xs text-foreground"
          style={{ width: totalWidth, minWidth: "100%", tableLayout: "fixed" }}
        >
          <colgroup>
            <col style={{ width: ROW_NUMBER_WIDTH }} />
            {columnWidths.map((width, index) => (
              <col key={index} style={{ width }} />
            ))}
          </colgroup>
          <thead>
            <tr style={{ height: HEADER_HEIGHT }}>
              <th
                scope="col"
                className="sticky left-0 top-0 z-30 border-b border-r border-border/60 bg-muted px-2 text-right text-xs font-medium text-muted-foreground"
              >
                #
              </th>
              {columnIndexes.map((column) => (
                <th
                  key={column}
                  scope="col"
                  title={header[column] ?? ""}
                  className="sticky top-0 z-20 overflow-hidden border-b border-r border-border/60 bg-muted px-2.5 text-left text-xs font-medium text-foreground"
                >
                  <span className="block truncate">{header[column] ?? ""}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {topSpacerHeight > 0 && (
              <tr style={spacerStyle(topSpacerHeight)}>
                <td colSpan={columnCount + 1} className="p-0" />
              </tr>
            )}
            {dataRows.slice(startRow, endRow).map((row, offset) => {
              const dataRowIndex = startRow + offset;
              return (
                <tr key={dataRowIndex} style={{ height: ROW_HEIGHT }} className="group">
                  <td className="sticky left-0 z-10 border-b border-r border-border/60 bg-background px-2 text-right tabular-nums text-xs text-muted-foreground group-hover:bg-muted">
                    {n(dataRowIndex + 2)}
                  </td>
                  {columnIndexes.map((column) => {
                    const value = row[column] ?? "";
                    const isSelected =
                      selected?.row === dataRowIndex && selected.col === column;
                    return (
                      <td
                        key={column}
                        title={value}
                        onClick={() => setSelected({ row: dataRowIndex, col: column })}
                        className={cn(
                          "text-selectable cursor-default overflow-hidden border-b border-r border-border/60 px-2.5",
                          isSelected
                            ? "bg-foreground/10"
                            : "bg-background group-hover:bg-muted",
                        )}
                      >
                        <span className="block truncate">{value || "\u00a0"}</span>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {bottomSpacerHeight > 0 && (
              <tr style={spacerStyle(bottomSpacerHeight)}>
                <td colSpan={columnCount + 1} className="p-0" />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <footer className="flex h-8 shrink-0 items-center gap-3 border-t border-border/60 bg-background px-3 text-xs text-muted-foreground">
        <span className="shrink-0 tabular-nums">
          {selectionSummary ??
            t("sidePanel.file.csv.summary", {
              rows: t("sidePanel.file.csv.rowCount", { count: n(rows.length) }, rows.length),
              columns: t(
                "sidePanel.file.csv.columnCount",
                { count: n(columnCount) },
                columnCount,
              ),
            })}
        </span>
        {selected !== null && (
          <>
            <span
              className="min-w-0 flex-1 truncate text-foreground"
              title={selectedValue}
            >
              {selectedValue || "\u00a0"}
            </span>
            <Button
              variant="ghost"
              size="xs"
              className="shrink-0"
              onClick={copyCell}
            >
              <IconCopy aria-hidden="true" />
              {t("sidePanel.file.csv.copyCell")}
            </Button>
          </>
        )}
      </footer>
    </div>
  );
}
