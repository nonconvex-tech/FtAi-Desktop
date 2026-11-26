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
  const [recording, setRecording] = useState<KeybindingId | null>(null),
    [conflict, setConflict] = useState<KeybindingId | "modifier" | null>(null);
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
      setConflict(null);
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
        setConflict("modifier");
        return;
      }
      const other = keys.findConflict(combo, recording!);
      if (other) {
        setConflict(other);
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
  useEffect(() => {
    if (recording && !bindings.some((binding) => binding.id === recording))
      setRecording(null);
  }, [commands, recording]);
  return (
    <SettingsPage
      title={t("settings.keybindings.title")}
      description={t("settings.keybindings.description")}
      action={
        <Button
          variant="outline"
          size="sm"
          className="h-8 shrink-0 gap-2 px-3"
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
          <IconArrowBackUp className="size-4" />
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
            .map((binding) => (
              <SettingsRow
                key={binding.id}
                title={binding.label()}
                action={
                  <>
                    {recording === binding.id && conflict && (
                      <span className="text-xs text-destructive">
                        {conflict === "modifier"
                          ? t("settings.keybindings.needModifier")
                          : t("settings.keybindings.conflict", {
                              name:
                                bindings
                                  .find((item) => item.id === conflict)
                                  ?.label() ?? conflict,
                            })}
                      </span>
                    )}
                    <button
                      type="button"
                      data-keybinding-recorder={binding.id}
                      className={`soft-ring inline-flex h-7 min-w-16 items-center justify-center rounded-md border px-2 text-xs font-medium focus-visible:soft-ring-active ${recording === binding.id ? "soft-ring-active border-primary/40 bg-primary/10 text-primary" : state.overrides[binding.id] ? "border-primary/30 bg-primary/10 text-primary hover:bg-primary/15" : "border-border/60 bg-accent/40 text-foreground hover:bg-accent/70"}`}
                      aria-label={binding.label()}
                      onClick={() => {
                        setConflict(null);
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
                          size="icon-2xs"
                          className={
                            state.overrides[binding.id]
                              ? "shrink-0 text-muted-foreground hover:text-foreground"
                              : "invisible"
                          }
                          disabled={!state.overrides[binding.id]}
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
            ))}
        </SettingsGroup>
      ))}
    </SettingsPage>
  );
}
