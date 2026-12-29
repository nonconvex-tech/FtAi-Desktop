import { memo, useId, useState } from "react";
import { cn } from "@/lib/utils";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useDeviceName, useRemoteDevice } from "@/composables/react/useRemoteDevice";
import { DeviceIcon, DeviceStatusDot } from "../remote/DeviceStatus";

/**
 * 品牌分片点击后播一次动画；无全局监听或计时器，卸载即可释放。
 * 舞台随会话常驻挂载，`visible` 切换淡入上移，隐藏时退出焦点序列。
 * `device` 是新对话所在的远程设备，标题下写明是哪台；在本机时不写。
 */
export const ChatIntro = memo(function ChatIntro({ visible = true, device }: { visible?: boolean; device?: string }) {
  const { t } = useCoreMessages(),
    clip = useId();
  const [playing, setPlaying] = useState(false),
    [pressed, setPressed] = useState(false);
  function play() {
    // 减少动态效果下 CSS 不会派发 animationend，不能进入永远无法结束的播放态。
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      setPlaying(true);
  }
  return (
    <div
      data-chat-intro
      className={cn(
        "react-chat-intro flex min-h-0 w-full flex-col overflow-y-auto pt-6",
        visible && "is-visible",
      )}
      aria-hidden={!visible || undefined}
      {...(visible ? {} : { inert: "" })}
    >
      <div className="react-chat-intro-hero flex min-h-fit flex-1 basis-0 items-end justify-center px-4 pb-6">
        <div className="flex min-h-28 w-full flex-col items-center justify-end gap-5">
          <button
            type="button"
            className={cn(
              "ftai-mark-magnet focus-ring rounded-md",
              playing && "is-playing",
              pressed && "is-pressed",
            )}
            aria-label={t("chat.view.markPlayLabel")}
            onPointerDown={() => {
              if (!playing) setPressed(true);
            }}
            onPointerUp={() => {
              if (pressed) {
                setPressed(false);
                play();
              }
            }}
            onPointerLeave={() => setPressed(false)}
            onPointerCancel={() => setPressed(false)}
            onClick={(event) => {
              if (!playing && event.detail === 0) play();
            }}
          >
            <svg
              className="part part-1"
              viewBox="0 0 24.0702 24"
              aria-hidden="true"
              onAnimationEnd={(event) => {
                if (event.animationName === "react-ftai-cap-jump")
                  setPlaying(false);
              }}
            >
              <defs>
                <clipPath id={clip}>
                  <path d="M19.1579 0H4.91228C2.1993 0 0 2.19289 0 4.89796V19.102C0 21.8071 2.1993 24 4.91228 24H19.1579C21.8709 24 24.0702 21.8071 24.0702 19.102V4.89796C24.0702 2.19289 21.8709 0 19.1579 0Z" />
                </clipPath>
              </defs>
              <path
                clipPath={`url(#${clip})`}
                d="M23.5789 0H0.491228C0.21993 0 0 0.219289 0 0.489796V4.40816C0 4.67868 0.21993 4.89796 0.491228 4.89796H23.5789C23.8503 4.89796 24.0702 4.67868 24.0702 4.40816V0.489796C24.0702 0.219289 23.8503 0 23.5789 0Z"
              />
            </svg>
            <svg
              className="part part-2"
              viewBox="0 0 24.0702 24"
              aria-hidden="true"
            >
              <path
                clipPath={`url(#${clip})`}
                d="M24.0702 9.3338C24.0702 8.88801 23.5215 8.67399 23.2182 9.00147L15.5094 17.3232C15.417 17.423 15.2871 17.48 15.1509 17.4806L10.3653 17.5029C10.2291 17.5035 10.0992 17.5606 10.0068 17.6604L4.89504 23.1779C4.6044 23.4916 4.82754 24 5.25587 24H23.579C23.8503 24 24.0702 23.7807 24.0702 23.5102V9.3338Z"
              />
            </svg>
            <svg
              className="part part-3"
              viewBox="0 0 24.0702 24"
              aria-hidden="true"
            >
              <path
                clipPath={`url(#${clip})`}
                d="M18.8157 8.08163C19.2438 8.08163 19.4671 8.58965 19.1769 8.90346L14.4398 14.0256C14.3468 14.1261 14.2158 14.1833 14.0786 14.1833H9.29548C9.15831 14.1833 9.02737 14.2405 8.93438 14.3411L0.852325 23.0785C0.54909 23.4064 0 23.1925 0 22.7465V8.57143C0 8.30092 0.21993 8.08163 0.491228 8.08163H18.8157Z"
              />
            </svg>
          </button>
          <div className="flex w-full flex-col items-center gap-1.5">
            <div className="react-chat-intro-title">
              {t("chat.view.introTitle")}
            </div>
            {device !== undefined && <IntroDevice device={device} />}
          </div>
        </div>
      </div>
      <div
        aria-hidden="true"
        className="react-chat-intro-spacer shrink-0"
      />
    </div>
  );
});

/** 新对话的目标设备：图标、连接状态与名字。没连上的原因与重试在输入框上方的状态行。 */
function IntroDevice({ device }: { device: string }) {
  const { t } = useCoreMessages(), target = useRemoteDevice({ device }), name = useDeviceName(target);
  return (
    <div
      role="group"
      aria-label={t("sidebar.devicePicker.current", { device: name })}
      className="flex max-w-full items-center gap-1.5 text-sm text-foreground"
      data-intro-device={device}
    >
      <DeviceIcon device={target} className="size-4 shrink-0 text-muted-foreground" />
      <DeviceStatusDot status={target?.status ?? { kind: "connecting" }} />
      <span className="min-w-0 truncate font-medium">{name}</span>
    </div>
  );
}
