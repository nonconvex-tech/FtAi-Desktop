import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  IconFileUnknown,
  IconLoader2,
} from "@tabler/icons-react";
import type { DocumentPreview as Preview } from "@/services/document-preview.service";
import { DocumentPreviewError } from "@/services/document-preview.service";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { logger } from "@/lib/logger";
import { FileEmptyState, FileFallbackActions } from "./FileEmptyState";

/** 滚动文档时短暂浮现纯页码指示器的停留时长（毫秒），避免常驻遮挡纸页右上角文字。 */
const PAGE_HUD_HIDE_MS = 1000;

/** 文档始终留在原标签；隐藏只暂停排队，换文件/关标签才取消打开、绘制并关 Worker。 */
export function DocumentPreview({
  path,
  visible,
}: {
  path: string;
  visible: boolean;
}) {
  const app = useApplication(),
    { t, n } = useCoreMessages(),
    host = useRef<HTMLDivElement>(null),
    [hasBeenVisible, setHasBeenVisible] = useState(visible),
    [preview, setPreview] = useState<Preview | null>(null),
    [error, setError] = useState<string | null>(null),
    [width, setWidth] = useState(0),
    [pages, setPages] = useState(new Map<number, string>()),
    [pending, setPending] = useState<ReadonlySet<number>>(new Set()),
    [current, setCurrent] = useState(1),
    [hudVisible, setHudVisible] = useState(false),
    [position, setPosition] = useState<{ top: number; right: number } | null>(
      null,
    );
  const hudTimer = useRef<number | null>(null),
    elements = useRef(new Map<number, HTMLDivElement>()),
    cache = useRef(new Map<number, string>()),
    near = useRef(new Set<number>()),
    inViewport = useRef(new Set<number>()),
    render = useRef(new AbortController()),
    generation = useRef(0),
    scale = useRef(0),
    active = useRef(visible),
    running = useRef(false),
    load = useRef<() => void>(() => {}),
    // 渲染失败的页：保持占位、暂不重排，离开预取范围再进入或切回标签时重试，单批失败不变成整页错误
    failed = useRef(new Set<number>());
  active.current = visible;
  const activated = visible || hasBeenVisible;
  useEffect(() => {
    if (visible && !hasBeenVisible) setHasBeenVisible(true);
  }, [visible, hasBeenVisible]);
  useEffect(() => {
    if (!activated) return;
    const controller = new AbortController();
    let owned: Preview | null = null;
    setPreview(null);
    setError(null);
    failed.current.clear();
    cache.current.clear();
    setPages(new Map());
    setCurrent(1);
    setHudVisible(false);
    if (hudTimer.current !== null) {
      window.clearTimeout(hudTimer.current);
      hudTimer.current = null;
    }
    void app
      .workbench!.document(path, controller.signal)
      .then((value) => {
        owned = value;
        if (controller.signal.aborted) {
          value.close();
          owned = null;
        } else setPreview(value);
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          logger.warn("[react:document] open failed", { path, error });
          setError(
            error instanceof DocumentPreviewError ? error.code : "readFailed",
          );
        }
      });
    return () => {
      controller.abort();
      generation.current++;
      render.current.abort();
      owned?.close();
      owned = null;
      cache.current.clear();
      near.current.clear();
      inViewport.current.clear();
    };
  }, [app, path, activated]);
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const measure = () => {
      if (!active.current) return;
      const rect = node.getBoundingClientRect();
      if (rect.width && rect.height) {
        setWidth(Math.max(1, node.clientWidth - 32));
        setPosition({
          top: rect.top + 6,
          right: Math.max(0, window.innerWidth - rect.right + 6),
        });
      } else setPosition(null);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);
  useEffect(() => {
    if (!visible) {
      setPosition(null);
      setHudVisible(false);
      if (hudTimer.current !== null) {
        window.clearTimeout(hudTimer.current);
        hudTimer.current = null;
      }
    } else {
      const rect = host.current?.getBoundingClientRect();
      if (rect?.width && rect.height)
        setPosition({
          top: rect.top + 8,
          right: Math.max(0, window.innerWidth - rect.right + 10),
        });
    }
  }, [visible, width]);
  useEffect(
    () => () => {
      if (hudTimer.current !== null) window.clearTimeout(hudTimer.current);
    },
    [],
  );
  useEffect(() => {
    if (!preview?.renderable || !width) return;
    const next =
      (width / (preview.pages[0]?.widthPt || 595)) *
      (window.devicePixelRatio || 1);
    const timer = setTimeout(() => {
      if (
        !scale.current ||
        (preview.kind !== "powerpoint" &&
          (next / scale.current > 1.25 || scale.current / next > 1.25))
      ) {
        generation.current++;
        render.current.abort();
        render.current = new AbortController();
        cache.current.clear();
        setPages(new Map());
        setPending(new Set());
        failed.current.clear();
        scale.current = next;
        running.current = false;
      }
      load.current();
    }, 250);
    return () => clearTimeout(timer);
  }, [width, preview]);
  load.current = () => {
    if (
      !preview?.renderable ||
      !active.current ||
      running.current ||
      !scale.current ||
      render.current.signal.aborted
    )
      return;
    const anchor = inViewport.current.size
      ? Math.min(...inViewport.current)
      : near.current.size
        ? Math.min(...near.current)
        : 1;
    const batch = [...near.current]
      .filter((page) => !cache.current.has(page) && !failed.current.has(page))
      .sort(
        (a, b) =>
          Number(b >= anchor) - Number(a >= anchor) ||
          Math.abs(a - anchor) - Math.abs(b - anchor),
      )
      .slice(0, 2);
    if (!batch.length) return;
    const token = generation.current,
      signal = render.current.signal;
    running.current = true;
    setPending(new Set(batch));
    void preview
      .render(batch, scale.current, signal)
      .then((result) => {
        if (signal.aborted || token !== generation.current) return;
        for (const page of result) cache.current.set(page.number, page.content);
        // 保留视口页，淘汰最远页；驻留上限 30 页，不随长文档线性增长。
        const evict = [...cache.current.keys()]
          .filter((page) => !near.current.has(page))
          .sort((a, b) => Math.abs(b - anchor) - Math.abs(a - anchor));
        while (cache.current.size > 30 && evict.length)
          cache.current.delete(evict.shift()!);
        setPages(new Map(cache.current));
      })
      .catch((error) => {
        if (!signal.aborted && token === generation.current) {
          for (const page of batch) failed.current.add(page);
          logger.warn("[react:document] render failed", {
            path,
            batch,
            error: error instanceof DocumentPreviewError ? error.detail : error,
          });
        }
      })
      .finally(() => {
        if (token === generation.current) {
          running.current = false;
          setPending(new Set());
          if (!signal.aborted) load.current();
        }
      });
  };
  useEffect(() => {
    const root = host.current;
    if (!root || !preview?.renderable) return;
    near.current.clear();
    inViewport.current.clear();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const number = Number(
            (entry.target as HTMLElement).dataset.pageNumber,
          );
          if (entry.isIntersecting) {
            near.current.add(number);
            failed.current.delete(number);
          } else near.current.delete(number);
        }
        load.current();
      },
      { root, rootMargin: "800px 0px" },
    );
    const viewport = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const number = Number(
            (entry.target as HTMLElement).dataset.pageNumber,
          );
          if (entry.isIntersecting) inViewport.current.add(number);
          else inViewport.current.delete(number);
        }
        setCurrent(
          inViewport.current.size ? Math.min(...inViewport.current) : 1,
        );
      },
      { root },
    );
    for (const element of elements.current.values()) {
      observer.observe(element);
      viewport.observe(element);
    }
    return () => {
      observer.disconnect();
      viewport.disconnect();
    };
  }, [preview]);
  useEffect(() => {
    if (!visible) return;
    failed.current.clear();
    load.current();
  }, [visible]);
  function showPageHud() {
    if (!preview?.renderable || preview.pages.length <= 1) return;
    setHudVisible(true);
    if (hudTimer.current !== null) window.clearTimeout(hudTimer.current);
    hudTimer.current = window.setTimeout(() => {
      hudTimer.current = null;
      setHudVisible(false);
    }, PAGE_HUD_HIDE_MS);
  }
  return (
    <>
      <div
        ref={host}
        data-document-preview
        className={
          "relative min-h-0 min-w-0 flex-1 overflow-auto" +
          (preview?.renderable ? " document-preview-stage" : "")
        }
        onScroll={showPageHud}
      >
        {error ? (
          <FileEmptyState>
            <IconFileUnknown className="size-6 text-muted-foreground/50" />
            <p>{t("sidePanel.preview.errors." + error)}</p>
            <FileFallbackActions
              path={path}
              openLabel={t("sidePanel.preview.openExternal")}
            />
          </FileEmptyState>
        ) : !preview ? (
          <div
            role="status"
            className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground"
          >
            <IconLoader2 className="size-3.5 animate-spin" />
            {t("sidePanel.preview.loading")}
          </div>
        ) : !preview.renderable ? (
          <FileEmptyState>
            <IconFileUnknown className="size-6 text-muted-foreground/50" />
            <p className="text-sm font-medium text-foreground">
              {t("sidePanel.preview.unsupportedTitle")}
            </p>
            <p>{t("sidePanel.preview.unsupportedHint")}</p>
            <FileFallbackActions
              path={path}
              openLabel={t("sidePanel.preview.openExternal")}
            />
          </FileEmptyState>
        ) : (
          <div className="flex flex-col items-center gap-3 p-4">
            {preview.pages.map((page) => (
              <div
                key={page.number}
                data-page-number={page.number}
                ref={(node) => {
                  if (node) elements.current.set(page.number, node);
                  else elements.current.delete(page.number);
                }}
                className="w-full"
              >
                <div
                  className="relative w-full overflow-hidden document-preview-page"
                  style={{
                    height: Math.max(
                      1,
                      Math.round((width * page.heightPt) / page.widthPt),
                    ),
                  }}
                >
                  {pages.has(page.number) ? (
                    preview.kind === "powerpoint" ? (
                      <iframe
                        srcDoc={pages.get(page.number)}
                        title={t("sidePanel.preview.pageLabel", {
                          number: page.number,
                        })}
                        sandbox="allow-scripts"
                        scrolling="no"
                        className="block h-full w-full border-0"
                      />
                    ) : (
                      <img
                        src={pages.get(page.number)}
                        alt={t("sidePanel.preview.pageLabel", {
                          number: page.number,
                        })}
                        draggable={false}
                        className="block h-full w-full object-contain"
                      />
                    )
                  ) : (
                    // 正在渲染的页显式转圈：幻灯片单张要几秒，只留页码会让人以为预览坏了
                    <div
                      className="flex h-full w-full items-center justify-center gap-1.5 text-2xs text-muted-foreground/60"
                      role={pending.has(page.number) ? "status" : undefined}
                    >
                      {pending.has(page.number) && (
                        <IconLoader2 className="size-3 animate-spin" />
                      )}
                      {t("sidePanel.preview.pageLabel", { number: page.number })}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      {visible &&
        preview?.renderable &&
        preview.pages.length > 1 &&
        position &&
        createPortal(
          <div
            className={
              "preview-pager fixed z-40 flex items-center rounded-full border px-2.5 py-1 text-2xs font-medium tabular-nums shadow-sm" +
              (hudVisible ? " is-visible" : "")
            }
            style={position}
            aria-hidden={!hudVisible}
          >
            {n(current)} / {n(preview.pages.length)}
          </div>,
          document.body,
        )}
    </>
  );
}
