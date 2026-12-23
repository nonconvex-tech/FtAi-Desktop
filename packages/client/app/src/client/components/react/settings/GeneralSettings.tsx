import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useStore } from "zustand";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { logger } from "@/lib/logger";
import { isLocalePreference } from "@/i18n/locale";
import { normalizeTheme } from "@/types/appearance";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import {
  IconDeviceDesktop,
  IconLanguage,
  IconMoon,
  IconSunHigh,
} from "@tabler/icons-react";
import { useShell } from "@/composables/react/useShell";
import { Switch } from "../ui/Switch";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { SegmentedControl } from "../ui/SegmentedControl";
import { UPSTREAM_SOURCES } from "@/lib/licenses/upstream-sources";
import { settingsDetailOf } from "@/lib/shell-place";

const appearanceOptions = [
  {
    value: "auto",
    labelKey: "settings.general.appearance.system",
    icon: <IconDeviceDesktop />,
  },
  {
    value: "light",
    labelKey: "settings.general.appearance.light",
    icon: <IconSunHigh />,
  },
  {
    value: "dark",
    labelKey: "settings.general.appearance.dark",
    icon: <IconMoon />,
  },
];
const languageOptions = [
  {
    value: "system",
    labelKey: "settings.general.language.system",
    icon: <IconLanguage />,
  },
  { value: "zh-CN", labelKey: "settings.general.language.zhCN" },
  { value: "en-US", labelKey: "settings.general.language.enUS" },
];

const LICENSE_CHUNK_CHAR_LIMIT = 24_000;
const INITIAL_LICENSE_CHUNKS = 4;
const LICENSE_CHUNK_BATCH = 4;
const LICENSE_CHUNK_STYLE: CSSProperties = {
  contentVisibility: "auto",
  containIntrinsicBlockSize: "auto 480px",
};

function buildUpstreamNoticeHeader(): string {
  return [
    `The following software may be included in this product: ${UPSTREAM_SOURCES.map((source) => `${source.name} (${source.commit})`).join(", ")}.`,
    "The address bar autocomplete logic in this application is a TypeScript port of the upstream files listed below, which are distributed under the Mozilla Public License 2.0.",
    ...UPSTREAM_SOURCES.flatMap((source) => [
      "",
      `${source.name} (${source.commit})`,
      source.url,
      ...source.files.map((file) => `  ${file}`),
    ]),
  ].join("\n");
}

function splitLongTextByLines(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text.length - cursor <= maxChars) {
      parts.push(text.slice(cursor));
      break;
    }
    const boundary = text.lastIndexOf("\n", cursor + maxChars);
    if (boundary > cursor) {
      parts.push(text.slice(cursor, boundary));
      cursor = boundary + 1;
    } else {
      parts.push(text.slice(cursor, cursor + maxChars));
      cursor += maxChars;
    }
  }
  return parts;
}

/** 按条段与字符上限切分超长开源许可文本，避免一次性向单个 `<pre>` 挂载数兆字节阻塞主线程。 */
export function splitLicenseDocumentChunks(
  header: string,
  mplText: string,
  thirdPartyText: string,
  maxChunkChars = LICENSE_CHUNK_CHAR_LIMIT,
): string[] {
  const chunks: string[] = [header];
  const mpl = mplText.trim();
  if (mpl) {
    const pieces = splitLongTextByLines(mpl, maxChunkChars);
    chunks.push(`\n${pieces[0]}`);
    for (let i = 1; i < pieces.length; i++) chunks.push(pieces[i]!);
  }
  const notices = thirdPartyText.trim();
  if (!notices) return chunks;

  const separator = "\n\n---\n\n";
  const sections = notices.split(separator);
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    chunks.push(buffer);
    buffer = "";
  };
  for (let i = 0; i < sections.length; i++) {
    const section = sections[i]!;
    const prefixed = i === 0 ? `\n---\n\n${section}` : `${separator}${section}`;
    if (buffer && buffer.length + prefixed.length > maxChunkChars) {
      flush();
    }
    if (!buffer) {
      const pieceText = `\n---\n\n${section}`;
      if (pieceText.length > maxChunkChars) {
        const pieces = splitLongTextByLines(pieceText, maxChunkChars);
        for (const piece of pieces) chunks.push(piece);
      } else {
        buffer = pieceText;
      }
    } else {
      buffer += prefixed;
    }
  }
  flush();
  return chunks;
}

function licenseAssetUrl(file: string): string {
  const path = `/assets/licenses/${file}`;
  if (
    typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
  ) {
    return new URL(path, window.location.origin).toString();
  }
  return path;
}

async function fetchLicenseAsset(
  file: string,
  signal: AbortSignal,
): Promise<string | null> {
  if (typeof fetch !== "function") return null;
  try {
    const response = await fetch(licenseAssetUrl(file), { signal });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

function LicensesDetail({ onBack }: { onBack: () => void }) {
  const { t } = useCoreMessages();
  const [chunks, setChunks] = useState<readonly string[]>(() => [
    buildUpstreamNoticeHeader(),
  ]);
  const [visibleCount, setVisibleCount] = useState(INITIAL_LICENSE_CHUNKS);
  const sentinelRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    void Promise.all([
      fetchLicenseAsset("mpl-2.0.txt", controller.signal),
      fetchLicenseAsset("third-party-notices.txt", controller.signal),
    ]).then(([mplText, noticesText]) => {
      if (cancelled || (!mplText && !noticesText)) return;
      setChunks(
        splitLicenseDocumentChunks(
          buildUpstreamNoticeHeader(),
          mplText ?? "",
          noticesText ?? "",
        ),
      );
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  const hasMore = visibleCount < chunks.length;
  useEffect(() => {
    if (!hasMore || typeof IntersectionObserver === "undefined") return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisibleCount((count) =>
          Math.min(chunks.length, count + LICENSE_CHUNK_BATCH),
        );
      },
      { rootMargin: "600px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, chunks.length, visibleCount]);

  return (
    <SettingsPage
      back
      onBack={onBack}
      title={t("settings.licenses.title")}
      description={t("settings.licenses.description")}
    >
      <SettingsGroup variant="plain">
        <pre
          className="rounded-2xl border border-(--code-block-border) bg-(--code-block-bg) p-4 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
          aria-label={t("settings.licenses.title")}
        >
          {chunks.slice(0, visibleCount).map((chunk, index) => (
            <span
              key={index}
              data-license-chunk={index}
              className="block"
              style={LICENSE_CHUNK_STYLE}
            >
              {chunk}
            </span>
          ))}
          {hasMore && (
            <span
              ref={sentinelRef}
              data-license-sentinel
              aria-hidden="true"
              className="block h-px"
            />
          )}
        </pre>
      </SettingsGroup>
    </SettingsPage>
  );
}

export function GeneralSettings() {
  const app = useApplication(),
    { foundation } = app,
    messages = useCoreMessages(),
    { t } = messages,
    shell = useShell();
  const { theme, sidebarTranslucent, debugMode } = useStore(
    foundation.preferences.store,
  );
  const activity = useStore(app.activity.store);
  const detail = useStore(shell.store, settingsDetailOf);
  const queueMode = useStore(
    app.workspace.store,
    (state) => state.queueModeEnabled,
  );
  const showContext = useStore(
    app.composer.store,
    (state) => state.showContextUsage,
  );
  function save(request: Promise<void>) {
    void request.catch((error) => {
      logger.warn("[react:settings] saving preference failed", error);
      foundation.notices.showNotice("error", t("shell.preferenceSaveFailed"));
    });
  }
  if (detail === "licenses")
    return <LicensesDetail onBack={() => shell.setSettingsDetail(null)} />;
  function setLocale(value: string) {
    if (!isLocalePreference(value)) return;
    // 偏好即时应用、顺序保存；失败统一经 save 提示。
    save(foundation.preferences.setLocale(value));
  }
  return (
    <SettingsPage
      title={t("settings.general.title")}
      description={t("settings.general.description")}
    >
      <SettingsGroup title={t("settings.general.appearanceGroup")}>
        <SettingsRow
          title={t("settings.general.appearance.title")}
          description={t("settings.general.appearance.description")}
          action={
            <SegmentedControl
              role="radiogroup"
              equalWidth
              value={theme}
              onValueChange={(value) =>
                foundation.preferences.setTheme(normalizeTheme(value))
              }
              options={appearanceOptions.map(({ labelKey, ...option }) => ({ ...option, label: t(labelKey) }))}
              label={t("settings.general.appearance.title")}
            />
          }
        />
        <SettingsRow
          title={t("settings.general.sidebarTranslucent.title")}
          description={t("settings.general.sidebarTranslucent.description")}
          action={
            <Switch
              checked={sidebarTranslucent}
              onCheckedChange={(value) =>
                save(foundation.preferences.setSidebarTranslucent(value))
              }
              aria-label={t("settings.general.sidebarTranslucent.title")}
            />
          }
        />
        <SettingsRow
          title={t("settings.general.language.title")}
          description={t("settings.general.language.description")}
          action={
            <SegmentedControl
              role="radiogroup"
              equalWidth
              value={messages.getSnapshot().preference}
              onValueChange={setLocale}
              options={languageOptions.map(({ labelKey, ...option }) => ({ ...option, label: t(labelKey) }))}
              label={t("settings.general.language.title")}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.general.conversationGroup")}>
        <SettingsRow
          title={t("settings.general.followUpBehavior.title")}
          description={t("settings.general.followUpBehavior.description")}
          action={
            <SegmentedControl
              role="radiogroup"
              equalWidth
              value={queueMode ? "queue" : "steer"}
              options={["queue", "steer"].map((value) => ({
                value,
                label: t(`settings.general.followUpBehavior.${value}`),
              }))}
              label={t("settings.general.followUpBehavior.title")}
              onValueChange={(value) =>
                app.workspace.setQueueMode(value === "queue")
              }
            />
          }
        />
        <SettingsRow
          title={t("settings.general.contextUsage.title")}
          description={t("settings.general.contextUsage.description")}
          action={
            <Switch
              checked={showContext}
              onCheckedChange={(value) =>
                save(app.composer.setShowContextUsage(value))
              }
              aria-label={t("settings.general.contextUsage.title")}
            />
          }
        />
        <SettingsRow
          title={t("settings.general.debugMode.title")}
          description={t("settings.general.debugMode.description")}
          action={
            <Switch
              checked={debugMode}
              onCheckedChange={(value) =>
                save(foundation.preferences.setDebugMode(value))
              }
              aria-label={t("settings.general.debugMode.title")}
            />
          }
        />
      </SettingsGroup>
      <SettingsGroup title={t("settings.general.privacyGroup")}>
        <SettingsRow
          title={t("settings.general.activity.title")}
          description={t("settings.general.activity.description")}
          action={activity.status === "loadFailed" ? (
            <Button variant="outline" size="lg" onClick={() => void app.activity.load()}>
              {t("common.retry")}
            </Button>
          ) : (
            <Switch
              checked={activity.enabled}
              disabled={activity.status === "loading" || activity.status === "saving"}
              onCheckedChange={(value) => void app.activity.setEnabled(value)}
              aria-label={t("settings.general.activity.title")}
            />
          )}
        >
          {(activity.status === "loadFailed" || activity.status === "saveFailed") && (
            <Notice
              tone="danger"
              title={t(activity.status === "loadFailed" ? "settings.general.activity.loadFailed" : "settings.general.activity.saveFailed")}
            />
          )}
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title={t("settings.general.aboutGroup")}>
        <SettingsRow
          title={t("settings.licenses.title")}
          description={t("settings.licenses.description")}
          action={
            <Button
              variant="outline"
              size="md"
              onClick={() => shell.setSettingsDetail("licenses")}
            >
              {t("common.view")}
            </Button>
          }
        />
      </SettingsGroup>
    </SettingsPage>
  );
}
