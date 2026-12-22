import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { IconArrowBackUp } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import {
  CORE_KEYBINDINGS,
  comboFromEvent,
  formatShortcut,
  isValidCombo,
  type KeybindingId,
} from "@/lib/keybinding-utils";
import { isMac } from "@/lib/platform-info";
import { cn } from "@/lib/utils";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Button } from "../ui/Button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

export function KeybindingsSettings() {
  const app = useApplication(),
    shell = useShell(),
    keys = app.foundation.keybindings,
    { t } = useCoreMessages();
  const state = useStore(keys.store),
    commands = useStore(
      shell.features.registry.store,
      (state) => state.commands,
    );
  const [recordingId, setRecording] = useState<KeybindingId | null>(null),
    [problem, setProblem] = useState<
      { kind: "needModifier" } | { kind: "conflict"; id: KeybindingId } | null
    >(null);
  const bindings = [
    ...CORE_KEYBINDINGS.map((binding) => ({
      ...binding,
      label: () => t(binding.labelKey),
    })),
    ...commands.flatMap((command) => {
      const defaultKeys =
        command.shortcut &&
        (isMac ? command.shortcut.mac : command.shortcut.other);
      return defaultKeys && isValidCombo(defaultKeys)
        ? [
            {
              id: command.key,
              category: "general" as const,
              defaultKeys,
              label: command.label,
            },
          ]
        : [];
    }),
  ];
  // 录制中的命令若因插件停用而消失，录制随之结束。
  const recording = bindings.some((binding) => binding.id === recordingId)
    ? recordingId
    : null;
  if (recordingId !== null && recording === null) setRecording(null);
  function save(request: Promise<void>) {
    void request.catch(() =>
      app.foundation.notices.showNotice(
        "error",
        t("shell.preferenceSaveFailed"),
      ),
    );
  }
  useEffect(() => {
    if (!recording) return;
    keys.setRecording(true);
    function stop() {
      setRecording(null);
      setProblem(null);
    }
    function keydown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        stop();
        return;
      }
      if (event.isComposing || event.keyCode === 229) return;
      const combo = comboFromEvent(event);
      if (!combo) return;
      if (!isValidCombo(combo)) {
        setProblem({ kind: "needModifier" });
        return;
      }
      const other = keys.findConflict(combo, recording!);
      if (other) {
        setProblem({ kind: "conflict", id: other });
        return;
      }
      save(keys.setBinding(recording!, combo));
      stop();
    }
    function outside(event: PointerEvent) {
      if (
        !(event.target as Element | null)?.closest?.(
          `[data-keybinding-recorder="${recording}"]`,
        )
      )
        stop();
    }
    window.addEventListener("keydown", keydown, true);
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", stop);
    // 录制临时抢占键盘；离开页面、窗口失焦和 StrictMode 清理都必须归还全局分发器。
    return () => {
      keys.setRecording(false);
      window.removeEventListener("keydown", keydown, true);
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", stop);
    };
  }, [keys, recording]);
  return (
    <SettingsPage
      title={t("settings.keybindings.title")}
      description={t("settings.keybindings.description")}
      action={
        <Button
          variant="outline"
          size="md"
          // 只看当前列出的动作：停用插件遗留的覆盖不算「已改过」。
          disabled={!bindings.some((binding) => state.overrides[binding.id])}
          onClick={() => {
            setRecording(null);
            save(
              keys
                .resetAll()
                .then(() =>
                  app.foundation.notices.showNotice(
                    "success",
                    t("settings.keybindings.resetAllDone"),
                  ),
                ),
            );
          }}
        >
          <IconArrowBackUp />
          {t("settings.keybindings.resetAll")}
        </Button>
      }
    >
      {(["general", "session"] as const).map((category) => (
        <SettingsGroup
          key={category}
          title={t(`settings.keybindings.categories.${category}`)}
        >
          {bindings
            .filter((binding) => binding.category === category)
            .map((binding) => {
              const custom = !!state.overrides[binding.id];
              return (
              <SettingsRow
                key={binding.id}
                title={binding.label()}
                action={
                  <>
                    {recording === binding.id && problem && (
                      <span className="text-xs text-destructive">
                        {problem.kind === "needModifier"
                          ? t("settings.keybindings.needModifier")
                          : t("settings.keybindings.conflict", {
                              name:
                                bindings
                                  .find((item) => item.id === problem.id)
                                  ?.label() ?? problem.id,
                            })}
                      </span>
                    )}
                    <button
                      type="button"
                      data-keybinding-recorder={binding.id}
                      className={cn(
                        "focus-ring inline-flex h-6.5 min-w-15 items-center justify-center rounded-full border px-2.5 font-mono text-xs font-medium",
                        recording === binding.id || custom
                          ? "border-primary/50 bg-(--settings-active-accent-bg) text-(--settings-active-accent-fg)"
                          : "border-(--settings-control-border) bg-(--settings-row-icon-bg) text-foreground hover:border-(--settings-control-border-hover)",
                        recording === binding.id && "soft-ring-active",
                      )}
                      aria-label={binding.label()}
                      onClick={() => {
                        setProblem(null);
                        setRecording(
                          recording === binding.id ? null : binding.id,
                        );
                      }}
                    >
                      {recording === binding.id
                        ? t("settings.keybindings.recording")
                        : formatShortcut(
                            state.effective.get(binding.id) ??
                              binding.defaultKeys,
                          )}
                    </button>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          // 无自定义时只占位不显示，保持各行快捷键列对齐。
                          className={custom ? undefined : "invisible"}
                          disabled={!custom}
                          aria-label={t("settings.keybindings.reset")}
                          onClick={() => {
                            setRecording(null);
                            save(keys.resetBinding(binding.id));
                          }}
                        >
                          <IconArrowBackUp />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {t("settings.keybindings.reset")}
                      </TooltipContent>
                    </Tooltip>
                  </>
                }
              />
              );
            })}
        </SettingsGroup>
      ))}
    </SettingsPage>
  );
}
