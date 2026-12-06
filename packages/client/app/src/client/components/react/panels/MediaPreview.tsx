import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import {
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
import { Button } from "../ui/Button";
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
import { FileEmptyState, FileFallbackActions } from "./FileEmptyState";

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

function formatMediaSize(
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
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scrubRef = useRef<{ pointerId: number; wasPlaying: boolean } | null>(null);
  const lastVolumeRef = useRef(1);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [fullscreen, setFullscreen] = useState(false);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [actionFailed, setActionFailed] = useState(false);

  // 切换视频源或刷新版本时复位播放状态
  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setDimensions(null);
    setLoadFailed(false);
    setActionFailed(false);
    scrubRef.current = null;
  }, [src]);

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

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    setActionFailed(false);
    if (video.paused) {
      void video.play().catch(() => setActionFailed(true));
    } else {
      video.pause();
    }
  }, []);

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      video.volume = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1;
    } else {
      if (video.volume > 0) lastVolumeRef.current = video.volume;
      video.muted = true;
    }
  }, []);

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
  }, [stageEl]);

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
  }, []);

  const handleSeekStart = useCallback(
    (event: PointerEvent<HTMLSpanElement>) => {
      const video = videoRef.current;
      if (!video || duration <= 0 || event.button !== 0 || scrubRef.current) return;
      // 拖动进度条期间先暂停，松手后再恢复原播放状态，避免拖拽音频卡顿爆音（对齐 Codex）
      scrubRef.current = { pointerId: event.pointerId, wasPlaying: !video.paused };
      if (!video.paused) video.pause();
    },
    [duration],
  );

  const handleSeekEnd = useCallback((event: PointerEvent<HTMLSpanElement>) => {
    const scrub = scrubRef.current;
    if (!scrub || scrub.pointerId !== event.pointerId) return;
    scrubRef.current = null;
    const video = videoRef.current;
    if (scrub.wasPlaying && video) {
      setActionFailed(false);
      void video.play().catch(() => setActionFailed(true));
    }
  }, []);

  const handleSeekChange = useCallback(([next]: number[]) => {
    const video = videoRef.current;
    if (!video || next === undefined) return;
    video.currentTime = next;
    setCurrentTime(next);
  }, []);

  const handleStageKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      // 避免劫持内部按钮或滑块自己的键盘事件
      if (target && target !== event.currentTarget && target.tagName !== "VIDEO") return;
      const video = videoRef.current;
      if (!video) return;
      if (event.key === " " || event.key === "Enter") {
        event.preventDefault();
        togglePlay();
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        if (duration <= 0) return;
        event.preventDefault();
        const delta = event.key === "ArrowRight" ? 5 : -5;
        const next = Math.max(0, Math.min(duration, video.currentTime + delta));
        video.currentTime = next;
        setCurrentTime(next);
      } else if (event.key === "m" || event.key === "M") {
        event.preventDefault();
        toggleMute();
      }
    },
    [duration, toggleMute, togglePlay],
  );

  if (loadFailed) {
    return (
      <FileEmptyState>
        <IconVideoOff className="size-6 text-muted-foreground/50" aria-hidden="true" />
        <p className="font-medium text-foreground">
          {t("sidePanel.media.videoPlaybackFailed")}
        </p>
        <p>{t("sidePanel.media.openExternalHint")}</p>
        <FileFallbackActions path={path} openLabel={t("sidePanel.file.openExternal")} />
      </FileEmptyState>
    );
  }

  const timeLabel = `${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}`;
  const playLabel = t(playing ? "sidePanel.media.pause" : "sidePanel.media.play");
  const fullscreenLabel = t(
    fullscreen ? "sidePanel.media.exitFullscreen" : "sidePanel.media.fullscreen",
  );
  const volumeLabel = t("sidePanel.media.volume");
  const muteLabel = t(
    muted || volume === 0 ? "sidePanel.media.unmute" : "sidePanel.media.mute",
  );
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
          className={
            "soft-ring flex min-h-0 flex-col overflow-hidden focus-visible:soft-ring-active "
            + (fullscreen
              ? "h-full w-full bg-background"
              : "max-h-full w-full max-w-4xl rounded-surface border border-border/70 bg-card shadow-xs")
          }
        >
          {/* 视频画面区：点击播放/暂停，双击切换全屏，暂停时居中显示播放按钮 */}
          <div
            className="relative flex min-h-0 flex-1 cursor-pointer items-center justify-center overflow-hidden bg-black"
            onClick={togglePlay}
            onDoubleClick={canFullscreen ? toggleFullscreen : undefined}
          >
            <video
              ref={videoRef}
              src={src}
              playsInline
              preload="metadata"
              aria-label={name}
              className="block max-h-full max-w-full object-contain"
              onLoadedMetadata={(event) => {
                const video = event.currentTarget;
                if (Number.isFinite(video.duration)) setDuration(video.duration);
                if (video.videoWidth > 0 && video.videoHeight > 0) {
                  setDimensions({ width: video.videoWidth, height: video.videoHeight });
                }
              }}
              onDurationChange={(event) => {
                const next = event.currentTarget.duration;
                if (Number.isFinite(next)) setDuration(next);
              }}
              onTimeUpdate={(event) => {
                setCurrentTime(event.currentTarget.currentTime);
              }}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onVolumeChange={(event) => {
                const video = event.currentTarget;
                setVolume(video.volume);
                setMuted(video.muted);
                if (!video.muted && video.volume > 0) lastVolumeRef.current = video.volume;
              }}
              onRateChange={(event) => setPlaybackRate(event.currentTarget.playbackRate)}
              onError={() => setLoadFailed(true)}
            />
            {!playing && (
              <button
                type="button"
                aria-label={playLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  togglePlay();
                }}
                className="soft-ring absolute top-1/2 left-1/2 flex size-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-background/85 text-foreground shadow-md backdrop-blur-xs transition-transform hover:scale-105 hover:bg-background focus-visible:soft-ring-active"
              >
                <IconPlayerPlayFilled className="size-5 translate-x-0.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* 自定义播放控制栏：紧凑单行排布，极窄栏时自动折行，含播放/拖动/时长/音量/倍速/画中画/全屏 */}
          <div
            data-video-controls
            className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-t border-border/60 bg-background px-2 py-1.5 select-none"
          >
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={playLabel}
                  onClick={togglePlay}
                >
                  {playing ? (
                    <IconPlayerPauseFilled className="size-3.5" aria-hidden="true" />
                  ) : (
                    <IconPlayerPlayFilled className="size-3.5" aria-hidden="true" />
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
                onPointerDownCapture={handleSeekStart}
                onPointerUp={handleSeekEnd}
                onPointerCancel={handleSeekEnd}
                onLostPointerCapture={handleSeekEnd}
                onValueChange={handleSeekChange}
              />
            </span>

            <span
              data-media-time
              className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums"
            >
              {timeLabel}
            </span>

            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              {/* 音量弹层 */}
              <Popover>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                      <Button variant="ghost" size="icon-xs" aria-label={volumeLabel}>
                        {muted || volume === 0 ? (
                          <IconVolumeOff className="size-3.5" aria-hidden="true" />
                        ) : (
                          <IconVolume className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    </PopoverTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="top">{volumeLabel}</TooltipContent>
                </Tooltip>
                <PopoverContent
                  side="top"
                  align="end"
                  className="flex w-40 items-center gap-2 p-2"
                >
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={muteLabel}
                    aria-pressed={muted || volume === 0}
                    onClick={toggleMute}
                  >
                    {muted || volume === 0 ? (
                      <IconVolumeOff className="size-3.5" aria-hidden="true" />
                    ) : (
                      <IconVolume className="size-3.5" aria-hidden="true" />
                    )}
                  </Button>
                  <Slider
                    aria-label={volumeLabel}
                    min={0}
                    max={1}
                    step={0.01}
                    value={[muted ? 0 : volume]}
                    onValueChange={([next]) => {
                      const video = videoRef.current;
                      if (!video || next === undefined) return;
                      video.volume = next;
                      video.muted = next === 0;
                    }}
                  />
                </PopoverContent>
              </Popover>

              {/* 播放速度与画中画菜单 */}
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("sidePanel.media.options")}
                      >
                        <IconDots className="size-3.5" aria-hidden="true" />
                      </Button>
                    </DropdownMenuTrigger>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t("sidePanel.media.options")}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent side="top" align="end" className="w-44">
                  <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
                    {t("sidePanel.media.speed")}
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={String(playbackRate)}
                    onValueChange={(value) => {
                      const video = videoRef.current;
                      if (video) video.playbackRate = Number(value);
                    }}
                  >
                    {PLAYBACK_RATES.map((rate) => (
                      <DropdownMenuRadioItem
                        key={rate}
                        value={String(rate)}
                        indicator="check"
                        indicatorPosition="right"
                      >
                        {rate === 1 ? t("sidePanel.media.speedNormal") : `${rate}×`}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                  {canPip && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={togglePictureInPicture}>
                        <IconPictureInPicture aria-hidden="true" />
                        {t("sidePanel.media.pictureInPicture")}
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>

              {/* 全屏切换 */}
              {canFullscreen && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={fullscreenLabel}
                      onClick={toggleFullscreen}
                    >
                      {fullscreen ? (
                        <IconMinimize className="size-3.5" aria-hidden="true" />
                      ) : (
                        <IconMaximize className="size-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{fullscreenLabel}</TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>

          {actionFailed && (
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
              sizeBytes !== undefined && sizeBytes > 0 ? formatMediaSize(sizeBytes, n) : null,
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
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const scrubRef = useRef<{ pointerId: number; wasPlaying: boolean } | null>(null);
  const lastVolumeRef = useRef(1);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setLoadFailed(false);
    scrubRef.current = null;
  }, [src]);

  const togglePlay = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) {
      void audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  }, []);

  const toggleMute = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.muted || audio.volume === 0) {
      audio.muted = false;
      audio.volume = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1;
    } else {
      if (audio.volume > 0) lastVolumeRef.current = audio.volume;
      audio.muted = true;
    }
  }, []);

  if (loadFailed) {
    return (
      <FileEmptyState>
        <IconMusic className="size-6 text-muted-foreground/50" aria-hidden="true" />
        <p className="font-medium text-foreground">
          {t("sidePanel.media.audioPlaybackFailed")}
        </p>
        <p>{t("sidePanel.media.openExternalHint")}</p>
        <FileFallbackActions path={path} openLabel={t("sidePanel.file.openExternal")} />
      </FileEmptyState>
    );
  }

  const playLabel = t(playing ? "sidePanel.media.pause" : "sidePanel.media.play");
  const volumeLabel = t("sidePanel.media.volume");
  const muteLabel = t(
    muted || volume === 0 ? "sidePanel.media.unmute" : "sidePanel.media.mute",
  );
  const timeLabel = `${formatMediaTime(currentTime)} / ${formatMediaTime(duration)}`;

  return (
    <div
      data-media-preview="audio"
      className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6"
    >
      <div className="w-full max-w-md rounded-surface border border-border/70 bg-card p-4 shadow-xs">
        <div className="mb-4 flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-primary">
            <IconMusic className="size-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground" title={name}>
              {name}
            </p>
            {sizeBytes !== undefined && sizeBytes > 0 && (
              <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                {formatMediaSize(sizeBytes, n)}
              </p>
            )}
          </div>
        </div>

        <audio
          ref={audioRef}
          src={src}
          preload="metadata"
          aria-label={name}
          onLoadedMetadata={(event) => {
            const next = event.currentTarget.duration;
            if (Number.isFinite(next)) setDuration(next);
          }}
          onDurationChange={(event) => {
            const next = event.currentTarget.duration;
            if (Number.isFinite(next)) setDuration(next);
          }}
          onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onVolumeChange={(event) => {
            const audio = event.currentTarget;
            setVolume(audio.volume);
            setMuted(audio.muted);
            if (!audio.muted && audio.volume > 0) lastVolumeRef.current = audio.volume;
          }}
          onRateChange={(event) => setPlaybackRate(event.currentTarget.playbackRate)}
          onError={() => setLoadFailed(true)}
        />

        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 select-none">
          <Button variant="ghost" size="icon-xs" aria-label={playLabel} onClick={togglePlay}>
            {playing ? (
              <IconPlayerPauseFilled className="size-3.5" aria-hidden="true" />
            ) : (
              <IconPlayerPlayFilled className="size-3.5" aria-hidden="true" />
            )}
          </Button>

          <span className="flex min-w-14 flex-1 items-center">
            <Slider
              aria-label={t("sidePanel.media.seek")}
              disabled={duration <= 0}
              min={0}
              max={duration || 1}
              step={0.1}
              value={[Math.min(currentTime, duration || 0)]}
              onPointerDownCapture={(event) => {
                const audio = audioRef.current;
                if (!audio || duration <= 0 || event.button !== 0 || scrubRef.current) return;
                scrubRef.current = { pointerId: event.pointerId, wasPlaying: !audio.paused };
                if (!audio.paused) audio.pause();
              }}
              onPointerUp={(event) => {
                const scrub = scrubRef.current;
                if (!scrub || scrub.pointerId !== event.pointerId) return;
                scrubRef.current = null;
                if (scrub.wasPlaying) void audioRef.current?.play().catch(() => {});
              }}
              onPointerCancel={(event) => {
                const scrub = scrubRef.current;
                if (!scrub || scrub.pointerId !== event.pointerId) return;
                scrubRef.current = null;
              }}
              onValueChange={([next]) => {
                const audio = audioRef.current;
                if (!audio || next === undefined) return;
                audio.currentTime = next;
                setCurrentTime(next);
              }}
            />
          </span>

          <span
            data-media-time
            className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums"
          >
            {timeLabel}
          </span>

          <Popover>
            <PopoverTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label={volumeLabel}>
                {muted || volume === 0 ? (
                  <IconVolumeOff className="size-3.5" aria-hidden="true" />
                ) : (
                  <IconVolume className="size-3.5" aria-hidden="true" />
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" className="flex w-40 items-center gap-2 p-2">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={muteLabel}
                aria-pressed={muted || volume === 0}
                onClick={toggleMute}
              >
                {muted || volume === 0 ? (
                  <IconVolumeOff className="size-3.5" aria-hidden="true" />
                ) : (
                  <IconVolume className="size-3.5" aria-hidden="true" />
                )}
              </Button>
              <Slider
                aria-label={volumeLabel}
                min={0}
                max={1}
                step={0.01}
                value={[muted ? 0 : volume]}
                onValueChange={([next]) => {
                  const audio = audioRef.current;
                  if (!audio || next === undefined) return;
                  audio.volume = next;
                  audio.muted = next === 0;
                }}
              />
            </PopoverContent>
          </Popover>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("sidePanel.media.options")}
              >
                <IconDots className="size-3.5" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="end" className="w-40">
              <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
                {t("sidePanel.media.speed")}
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={String(playbackRate)}
                onValueChange={(value) => {
                  const audio = audioRef.current;
                  if (audio) audio.playbackRate = Number(value);
                }}
              >
                {PLAYBACK_RATES.map((rate) => (
                  <DropdownMenuRadioItem
                    key={rate}
                    value={String(rate)}
                    indicator="check"
                    indicatorPosition="right"
                  >
                    {rate === 1 ? t("sidePanel.media.speedNormal") : `${rate}×`}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </div>
  );
});
