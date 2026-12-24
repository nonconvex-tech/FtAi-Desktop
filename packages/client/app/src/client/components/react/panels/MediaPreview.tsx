import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import {
  IconCopy,
  IconDots,
  IconMaximize,
  IconMinimize,
  IconMusic,
  IconPictureInPicture,
  IconPlayerPauseFilled,
  IconPlayerPlayFilled,
  IconVideoOff,
  IconVolume,
  IconVolumeOff,
} from "@tabler/icons-react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import { cn } from "@/lib/utils";
import { Button } from "../ui/Button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
import { Slider } from "../ui/Slider";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/Popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";
import { PortalContainerContext, usePortalContainer } from "../ui/PortalContainer";
import { FileFallbackActions } from "./FileFallbackActions";
import { EmptyState } from "../ui/EmptyState";

const PLAYBACK_RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** 把秒数格式化为 `M:SS` 或 `H:MM:SS`，非法或负数按 `0:00` 处理。 */
export function formatMediaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  const paddedSecs = String(secs).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSecs}`;
  }
  return `${minutes}:${paddedSecs}`;
}

/** 按 MB/KB 换算（MB 保留 1 位小数、KB 取整），单位交给 Intl 按语言排版。 */
export function formatFileSize(
  bytes: number,
  n: ReturnType<typeof useCoreMessages>["n"],
): string {
  if (bytes >= 1024 * 1024) {
    return n(Math.round((bytes / 1024 / 1024) * 10) / 10, {
      style: "unit",
      unit: "megabyte",
      unitDisplay: "short",
    });
  }
  if (bytes >= 1024) {
    return n(Math.round(bytes / 1024), {
      style: "unit",
      unit: "kilobyte",
      unitDisplay: "short",
    });
  }
  return n(bytes, { style: "unit", unit: "byte", unitDisplay: "short" });
}

/**
 * 音频与视频播放器共用的播放状态与操作。状态全部来自媒体元素自身事件；
 * 换源由调用方用 `key` 重建组件，不在这里手动复位。
 */
function useMediaPlayback<T extends HTMLMediaElement>() {
  const ref = useRef<T | null>(null);
  const scrubRef = useRef<{ pointerId: number; wasPlaying: boolean } | null>(null);
  const lastVolumeRef = useRef(1);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loadFailed, setLoadFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);

  const silent = muted || volume === 0;

  const play = useCallback(() => {
    const media = ref.current;
    if (!media) return;
    setActionFailed(false);
    void media.play().catch(() => setActionFailed(true));
  }, []);

  const togglePlay = useCallback(() => {
    const media = ref.current;
    if (!media) return;
    if (media.paused) play();
    else media.pause();
  }, [play]);

  const toggleMute = useCallback(() => {
    const media = ref.current;
    if (!media) return;
    if (media.muted || media.volume === 0) {
      media.muted = false;
      media.volume = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1;
    } else {
      if (media.volume > 0) lastVolumeRef.current = media.volume;
      media.muted = true;
    }
  }, []);

  const changeVolume = useCallback((next: number) => {
    const media = ref.current;
    if (!media) return;
    media.volume = next;
    media.muted = next === 0;
  }, []);

  const changeRate = useCallback((rate: number) => {
    if (ref.current) ref.current.playbackRate = rate;
  }, []);

  const seekTo = useCallback((next: number) => {
    const media = ref.current;
    if (!media) return;
    media.currentTime = next;
    setCurrentTime(next);
  }, []);

  // 拖动进度条期间先暂停，松手后再恢复原播放状态，避免拖拽时卡顿爆音（对齐 Codex）。
  // 指针被取消或丢失捕获同样要恢复，否则播放会停住。
  const seekProps = {
    onPointerDownCapture: (event: PointerEvent<HTMLSpanElement>) => {
      const media = ref.current;
      if (!media || duration <= 0 || event.button !== 0 || scrubRef.current) return;
      scrubRef.current = { pointerId: event.pointerId, wasPlaying: !media.paused };
      if (!media.paused) media.pause();
    },
    onPointerUp: endScrub,
    onPointerCancel: endScrub,
    onLostPointerCapture: endScrub,
    onValueChange: ([next]: number[]) => {
      if (next !== undefined) seekTo(next);
    },
  };
  function endScrub(event: PointerEvent<HTMLSpanElement>) {
    const scrub = scrubRef.current;
    if (!scrub || scrub.pointerId !== event.pointerId) return;
    scrubRef.current = null;
    if (scrub.wasPlaying) play();
  }

  // 元素事件到 React 状态的唯一通道。
  const mediaProps = {
    onLoadedMetadata: (event: SyntheticEvent<HTMLMediaElement>) => {
      if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration);
    },
    onDurationChange: (event: SyntheticEvent<HTMLMediaElement>) => {
      if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration);
    },
    onTimeUpdate: (event: SyntheticEvent<HTMLMediaElement>) =>
      setCurrentTime(event.currentTarget.currentTime),
    onPlay: () => setPlaying(true),
    onPause: () => setPlaying(false),
    onEnded: () => setPlaying(false),
    onVolumeChange: (event: SyntheticEvent<HTMLMediaElement>) => {
      const media = event.currentTarget;
      setVolume(media.volume);
      setMuted(media.muted);
      if (!media.muted && media.volume > 0) lastVolumeRef.current = media.volume;
    },
    onRateChange: (event: SyntheticEvent<HTMLMediaElement>) =>
      setPlaybackRate(event.currentTarget.playbackRate),
    onError: () => setLoadFailed(true),
  };

  return {
    ref,
    mediaProps,
    seekProps,
    playing,
    currentTime,
    duration,
    volume,
    muted,
    silent,
    playbackRate,
    loadFailed,
    actionFailed,
    setActionFailed,
    togglePlay,
    toggleMute,
    changeVolume,
    changeRate,
    seekTo,
  };
}

type MediaPlayback = ReturnType<typeof useMediaPlayback>;

/** 播放控制栏：播放/暂停、进度、时长、音量、倍速菜单；`menuExtra` 追加菜单项，`trailing` 追加右侧按钮。 */
function MediaControls({
  playback,
  menuExtra,
  trailing,
  className,
}: {
  playback: MediaPlayback;
  menuExtra?: ReactNode;
  trailing?: ReactNode;
  className?: string;
}) {
  const { t } = useCoreMessages();
  const { playing, silent, duration, currentTime } = playback;
  const playLabel = t(playing ? "sidePanel.media.pause" : "sidePanel.media.play");
  const volumeLabel = t("sidePanel.media.volume");
  const muteLabel = t(silent ? "sidePanel.media.unmute" : "sidePanel.media.mute");
  const optionsLabel = t("sidePanel.media.options");
  const VolumeIcon = silent ? IconVolumeOff : IconVolume;

  return (
    <div
      data-video-controls
      className={cn("flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 select-none", className)}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={playLabel} onClick={playback.togglePlay}>
            {playing ? (
              <IconPlayerPauseFilled aria-hidden="true" />
            ) : (
              <IconPlayerPlayFilled aria-hidden="true" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{playLabel}</TooltipContent>
      </Tooltip>

      <span className="flex min-w-14 flex-1 items-center">
        <Slider
          aria-label={t("sidePanel.media.seek")}
          disabled={duration <= 0}
          min={0}
          max={duration || 1}
          step={0.1}
          value={[Math.min(currentTime, duration || 0)]}
          {...playback.seekProps}
        />
      </span>

      <span
        data-media-time
        className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums"
      >
        {`${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}`}
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        <Popover>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={volumeLabel}>
                  <VolumeIcon aria-hidden="true" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">{volumeLabel}</TooltipContent>
          </Tooltip>
          <PopoverContent side="top" align="end" className="flex w-40 items-center gap-2 p-2">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={muteLabel}
              aria-pressed={silent}
              onClick={playback.toggleMute}
            >
              <VolumeIcon aria-hidden="true" />
            </Button>
            <Slider
              aria-label={volumeLabel}
              min={0}
              max={1}
              step={0.01}
              value={[playback.muted ? 0 : playback.volume]}
              onValueChange={([next]) => {
                if (next !== undefined) playback.changeVolume(next);
              }}
            />
          </PopoverContent>
        </Popover>

        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={optionsLabel}>
                  <IconDots aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">{optionsLabel}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent side="top" align="end" className="w-44">
            <DropdownMenuLabel>{t("sidePanel.media.speed")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={String(playback.playbackRate)}
              onValueChange={(value) => playback.changeRate(Number(value))}
            >
              {PLAYBACK_RATES.map((rate) => (
                <DropdownMenuRadioItem
                  key={rate}
                  value={String(rate)}
                >
                  {rate === 1 ? t("sidePanel.media.speedNormal") : `${rate}×`}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {menuExtra && (
              <>
                <DropdownMenuSeparator />
                {menuExtra}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>

        {trailing}
      </div>
    </div>
  );
}

/**
 * 侧栏自定义视频播放器（对齐 Codex `MarkdownVideoPlayer`）：
 * - 自定义控制栏：播放/暂停、支持拖动暂挂与松手续播的进度条、时长显示、音量弹层、倍速与画中画菜单、全屏；
 * - 快捷键：`Space`/`Enter` 播放暂停、`ArrowLeft`/`ArrowRight` 快退/快进 5 秒；
 * - 竖屏（如 1080×1920）与横屏均在视口内 `object-contain` 完整展示，不撑爆侧栏；
 * - 解码失败（如浏览器不支持的编码）时优雅降级到系统默认应用打开 + Finder 定位。
 */
export const VideoPreview = memo(function VideoPreview({
  path,
  src,
  name,
  sizeBytes,
}: {
  path: string;
  src: string;
  name: string;
  sizeBytes?: number;
}) {
  const { t, n } = useCoreMessages();
  const parentPortal = usePortalContainer();
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const playback = useMediaPlayback<HTMLVideoElement>();
  const { ref: videoRef, duration, currentTime, setActionFailed } = playback;

  const [fullscreen, setFullscreen] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);

  // 同步文档全屏状态，确保全屏时浮层挂入全屏节点且图标一致
  useEffect(() => {
    if (!stageEl) return;
    const doc = stageEl.ownerDocument;
    const onFullscreenChange = () => {
      setFullscreen(doc.fullscreenElement === stageEl);
    };
    doc.addEventListener("fullscreenchange", onFullscreenChange);
    return () => doc.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [stageEl]);

  const toggleFullscreen = useCallback(() => {
    if (!stageEl) return;
    const doc = stageEl.ownerDocument;
    setActionFailed(false);
    const task =
      doc.fullscreenElement === stageEl
        ? doc.exitFullscreen()
        : stageEl.requestFullscreen?.();
    if (task) {
      void task.catch(() => setActionFailed(true));
    }
  }, [stageEl, setActionFailed]);

  const togglePictureInPicture = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const doc = video.ownerDocument;
    setActionFailed(false);
    const task =
      doc.pictureInPictureElement === video
        ? doc.exitPictureInPicture?.()
        : video.requestPictureInPicture?.();
    if (task) {
      void task.catch(() => setActionFailed(true));
    }
  }, [videoRef, setActionFailed]);

  const handleStageKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    // 避免劫持内部按钮或滑块自己的键盘事件
    if (target && target !== event.currentTarget && target.tagName !== "VIDEO") return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      playback.togglePlay();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (duration <= 0) return;
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 5 : -5;
      playback.seekTo(Math.max(0, Math.min(duration, currentTime + delta)));
    } else if (event.key === "m" || event.key === "M") {
      event.preventDefault();
      playback.toggleMute();
    }
  };

  if (playback.loadFailed) {
    return (
      <EmptyState
        fill
        icon={<IconVideoOff />}
        title={t("sidePanel.media.videoPlaybackFailed")}
        description={t("sidePanel.media.openExternalHint")}
        action={
          <FileFallbackActions path={path} openLabel={t("sidePanel.file.openExternal")} />
        }
      />
    );
  }

  const playLabel = t(playback.playing ? "sidePanel.media.pause" : "sidePanel.media.play");
  const fullscreenLabel = t(
    fullscreen ? "sidePanel.media.exitFullscreen" : "sidePanel.media.fullscreen",
  );
  const FullscreenIcon = fullscreen ? IconMinimize : IconMaximize;
  const canFullscreen = Boolean(stageEl?.ownerDocument.fullscreenEnabled);
  const canPip = Boolean(stageEl?.ownerDocument.pictureInPictureEnabled);
  const portalContainer = fullscreen && stageEl ? stageEl : parentPortal;

  return (
    <PortalContainerContext.Provider value={portalContainer}>
      <div
        data-media-preview="video"
        className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-hidden p-4"
      >
        <div
          ref={setStageEl}
          tabIndex={0}
          onKeyDown={handleStageKeyDown}
          className={cn(
            "focus-ring flex min-h-0 flex-col overflow-hidden",
            fullscreen
              ? "h-full w-full bg-background"
              : "max-h-full w-full max-w-4xl rounded-surface border border-border/70 bg-card shadow-xs",
          )}
        >
          {/* 视频画面区：点击播放/暂停，双击切换全屏，暂停时居中显示播放按钮 */}
          <div
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
            onClick={playback.togglePlay}
            onDoubleClick={canFullscreen ? toggleFullscreen : undefined}
          >
            <video
              ref={videoRef}
              src={src}
              playsInline
              preload="metadata"
              aria-label={name}
              className="block max-h-full max-w-full object-contain"
              {...playback.mediaProps}
              onLoadedMetadata={(event) => {
                playback.mediaProps.onLoadedMetadata(event);
                const video = event.currentTarget;
                if (video.videoWidth > 0 && video.videoHeight > 0) {
                  setDimensions({ width: video.videoWidth, height: video.videoHeight });
                }
              }}
            />
            {!playback.playing && (
              <button
                type="button"
                aria-label={playLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  playback.togglePlay();
                }}
                className="focus-ring absolute inset-0 m-auto flex size-12 items-center justify-center rounded-full bg-background/85 text-foreground shadow-md backdrop-blur-xs hover:bg-background"
              >
                <IconPlayerPlayFilled className="size-5" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* 自定义播放控制栏：紧凑单行排布，极窄栏时自动折行 */}
          <MediaControls
            playback={playback}
            className="border-t border-border/60 bg-background px-2 py-1.5"
            menuExtra={
              canPip && (
                <DropdownMenuItem onSelect={togglePictureInPicture}>
                  <IconPictureInPicture aria-hidden="true" />
                  {t("sidePanel.media.pictureInPicture")}
                </DropdownMenuItem>
              )
            }
            trailing={
              canFullscreen && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={fullscreenLabel}
                      onClick={toggleFullscreen}
                    >
                      <FullscreenIcon aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{fullscreenLabel}</TooltipContent>
                </Tooltip>
              )
            }
          />

          {playback.actionFailed && (
            <p role="status" className="border-t border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
              {t("sidePanel.media.actionFailed")}
            </p>
          )}
        </div>

        {/* 精简元信息（分辨率 / 大小），不挤占视频画幅 */}
        {!fullscreen && (dimensions || (sizeBytes !== undefined && sizeBytes > 0)) && (
          <p className="mt-2 shrink-0 text-xs text-muted-foreground tabular-nums">
            {[
              dimensions ? `${dimensions.width} × ${dimensions.height}` : null,
              sizeBytes !== undefined && sizeBytes > 0 ? formatFileSize(sizeBytes, n) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
      </div>
    </PortalContainerContext.Provider>
  );
});

/**
 * 侧栏自定义音频播放器（对齐 Codex 音频预览卡片）：
 * 提供播放/暂停、进度拖动、时长、音量与倍速控制；失败时回退到外部应用打开与 Finder 定位。
 */
export const AudioPreview = memo(function AudioPreview({
  path,
  src,
  name,
  sizeBytes,
}: {
  path: string;
  src: string;
  name: string;
  sizeBytes?: number;
}) {
  const { t, n } = useCoreMessages();
  const playback = useMediaPlayback<HTMLAudioElement>();

  if (playback.loadFailed) {
    return (
      <EmptyState
        fill
        icon={<IconMusic />}
        title={t("sidePanel.media.audioPlaybackFailed")}
        description={t("sidePanel.media.openExternalHint")}
        action={
          <FileFallbackActions path={path} openLabel={t("sidePanel.file.openExternal")} />
        }
      />
    );
  }

  return (
    <div
      data-media-preview="audio"
      className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6"
    >
      <div className="w-full max-w-md rounded-surface border border-border/70 bg-card p-4 shadow-xs">
        <div className="mb-4 flex items-center gap-3">
          <IconMusic className="size-5 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground" title={name}>
              {name}
            </p>
            {sizeBytes !== undefined && sizeBytes > 0 && (
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {formatFileSize(sizeBytes, n)}
              </p>
            )}
          </div>
        </div>

        <audio
          ref={playback.ref}
          src={src}
          preload="metadata"
          aria-label={name}
          {...playback.mediaProps}
        />

        <MediaControls playback={playback} />

        {playback.actionFailed && (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {t("sidePanel.media.actionFailed")}
          </p>
        )}
      </div>
    </div>
  );
});

/** 图片预览：右键可复制。 */
export function ImagePreview({ src, name }: { src: string; name: string }) {
  const { t } = useCoreMessages(),
    { copyImage } = useFileActions();
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto">
      <div className="flex min-h-full items-center justify-center p-4">
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <img src={src} alt={name} className="max-w-full rounded-md border border-border/60" />
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={() => void copyImage(src)}>
              <IconCopy aria-hidden="true" />
              {t("sidePanel.file.copyImage")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    </div>
  );
}
