import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconCheck,
  IconChevronDown,
  IconCode,
  IconForms,
  IconPlus,
  IconTrash,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { capabilityError, mcpKey } from "@/stores/react/capabilities";
import type {
  McpServerConfigInput,
  McpServerConfigView,
} from "@/services/mcp.service";
import {
  secretRowsToRecord,
  storedRows,
  type PairRow,
} from "../../app/settings/mcp-edit-rows";
import {
  McpJsonImportError,
  formatMcpFormToJson,
  parseMcpJsonSnippet,
  type ParsedMcpJson,
} from "../../app/settings/mcp-json-import";
import { cn } from "@/lib/utils";
import { SettingsPage } from "../settings/SettingsPage";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsRow } from "../settings/SettingsRow";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { Textarea } from "../ui/Textarea";
import { useCapabilities } from "./common";

const LABEL = "text-sm font-medium leading-none";

/** 新建 MCP 时 JSON 模式的示例占位内容（HTTP 优先）。 */
const JSON_PLACEHOLDER = `{
  "mcpServers": {
    "context7": {
      "url": "https://mcp.context7.com/mcp"
    }
  }
}`;

type EditorMode = "form" | "json";

/** 表单与保存共用的唯一数据源；args 按文本框的换行文本保存，提交时再拆行。 */
type Draft = Omit<ParsedMcpJson, "name" | "args"> & { name: string; args: string };

/** 表单直接编辑的字段；其余字段原样保留。 */
const FORM_FIELDS = [
  "command",
  "args",
  "cwd",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
];
/** 只属于 HTTP 传输的保留字段，stdio 不带。 */
const HTTP_ONLY_FIELDS = ["oauth", "oauth_resource"];

const lines = (value: string) =>
  value
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);

/** 有任一高级字段就让「高级配置」默认展开。 */
const hasAdvanced = (draft: Draft) =>
  Boolean(
    draft.cwd ||
      draft.bearer ||
      draft.env.length ||
      draft.pass.length ||
      draft.headers.length ||
      draft.envHeaders.length,
  );

function draftFromConfig(name: string, base: McpServerConfigView): Draft {
  return {
    name,
    // 新建默认 HTTP；编辑已有服务器时保留其原有协议。
    transport: name && base.url === undefined ? "stdio" : "http",
    command: base.command ?? "",
    args: (base.args ?? []).join("\n"),
    cwd: base.cwd ?? "",
    url: base.url ?? "",
    bearer: base.bearer_token_env_var ?? "",
    env: storedRows(base.env),
    headers: storedRows(base.http_headers),
    // 旧版的 `{ name, source: "local" }` 写法同样只取名字。
    pass: (base.env_vars ?? []).map((item) =>
      typeof item === "string" ? item : item.name,
    ),
    envHeaders: Object.entries(base.env_http_headers ?? {}).map(
      ([key, value]) => ({ key, value }),
    ),
    extra: {},
  };
}

/** 合并保留字段并按传输方式挑出要提交的字段；未在表单展开的超时、工具过滤与审批配置在这里原样带上。 */
function buildConfig(draft: Draft, base: McpServerConfigView): McpServerConfigInput {
  const dropped = [
    ...FORM_FIELDS,
    ...(draft.transport === "stdio" ? HTTP_ONLY_FIELDS : []),
  ];
  const kept = Object.fromEntries(
    Object.entries({ ...base, ...draft.extra }).filter(
      ([key]) => !dropped.includes(key),
    ),
  ) as Partial<McpServerConfigInput>;
  if (draft.transport === "stdio") {
    const args = lines(draft.args);
    const passed = draft.pass.map((item) => item.trim()).filter(Boolean);
    return {
      ...kept,
      command: draft.command.trim(),
      ...(args.length ? { args } : {}),
      ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
      env: secretRowsToRecord(draft.env),
      ...(passed.length ? { env_vars: passed } : {}),
    };
  }
  return {
    ...kept,
    url: draft.url.trim(),
    ...(draft.bearer.trim()
      ? { bearer_token_env_var: draft.bearer.trim() }
      : {}),
    http_headers: secretRowsToRecord(draft.headers),
    env_http_headers: Object.fromEntries(
      draft.envHeaders
        .filter((row) => row.key.trim())
        .map((row) => [row.key.trim(), row.value]),
    ),
  };
}

/**
 * MCP 添加与编辑页：
 * - 优先展示「表单配置」，新建时默认选中 Streamable HTTP 协议；
 * - 第二标签提供「粘贴 JSON」，兼容常见的 `mcpServers` JSON 片段一键解析导入或直接保存；
 * - 每次切到 JSON 都由表单重新生成文本，表单是唯一数据源；
 * - 未在表单展开的超时、工具过滤与审批配置原样保留，已存密钥留空提交 null 以保持原值。
 */
export function McpEditor({
  name: originalName,
  onBack,
  onSaved,
}: {
  name?: string;
  onBack(): void;
  onSaved(name: string): void;
}) {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages();
  const original = useStore(app.composer.store, (state) =>
    state.servers.find(
      (server) =>
        !server.pack && !server.provider && server.name === originalName,
    ),
  );
  // 不随宿主推送重置用户正在修改的表单；保存使用打开时的同一份配置。
  const [base] = useState<McpServerConfigView>(() => original?.config ?? {});
  const stored = useMemo(
    () => ({
      storedEnvKeys: new Set(Object.keys(base.env ?? {})),
      storedHeaderKeys: new Set(Object.keys(base.http_headers ?? {})),
    }),
    [base],
  );
  const [mode, setMode] = useState<EditorMode>("form");
  const [draft, setDraft] = useState(() =>
    draftFromConfig(originalName ?? "", base),
  );
  // 编辑已有配置且包含高级字段时自动展开，新建时默认折叠降低上手负担。
  const [advancedOpen, setAdvancedOpen] = useState(() => hasAdvanced(draft));
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState("");
  const patch = (changes: Partial<Draft>) =>
    setDraft((current) => ({ ...current, ...changes }));

  const state = useStore(cap.store),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const busy = state.busy.has(mcpKey((originalName ?? draft.name).trim()));
  // 编辑页的校验与保存提示是 page 模式。
  const notice = (type: "error" | "success", message: string) =>
    app.foundation.notices.showNotice(type, message, { page: true });

  function switchMode(next: EditorMode) {
    if (next === mode) return;
    setJsonError("");
    if (next === "json") {
      // 已有输入或正在编辑时，把当前表单格式化为标准 JSON 以便微调；全新空白时留空显示占位示例。
      const hasInput = Boolean(
        originalName ||
          draft.name.trim() ||
          draft.url.trim() ||
          draft.command.trim(),
      );
      setJsonText(
        hasInput
          ? formatMcpFormToJson({ ...draft, args: lines(draft.args), base })
          : "",
      );
    }
    setMode(next);
  }

  /** 解析 JSON 文本为新的表单草稿；失败时提示并返回 undefined。 */
  function readJson(): Draft | undefined {
    setJsonError("");
    try {
      const parsed = parseMcpJsonSnippet(jsonText, stored);
      return {
        ...parsed,
        // 编辑已有配置时名字不可改；新建时优先取 JSON 外层键。
        name: originalName ? draft.name : (parsed.name ?? draft.name),
        args: parsed.args.join("\n"),
      };
    } catch (error) {
      const message =
        error instanceof McpJsonImportError
          ? t(`settings.mcpEditor.jsonErrors.${error.code}`, error.params)
          : error instanceof Error
            ? error.message
            : String(error);
      setJsonError(message);
      notice("error", message);
      return undefined;
    }
  }

  function applyJsonToForm() {
    const parsed = readJson();
    if (!parsed) return;
    setDraft(parsed);
    if (hasAdvanced(parsed)) setAdvancedOpen(true);
    setJsonText("");
    setMode("form");
    notice("success", t("settings.mcpEditor.jsonAppliedNotice"));
  }

  /** 返回第一条不通过的校验对应的文案键后缀，全部通过为 null。 */
  function validate(target: Draft, name: string) {
    if (!name) return "nameRequired";
    if (!/^[A-Za-z0-9_-]+$/.test(name)) return "invalidName";
    if (
      !originalName &&
      app.composer.store
        .getState()
        .servers.some(
          (server) => !server.pack && !server.provider && server.name === name,
        )
    )
      return "duplicateName";
    if (target.transport === "stdio" && !target.command.trim())
      return "commandRequired";
    if (target.transport === "http" && !target.url.trim()) return "urlRequired";
    return null;
  }

  async function save() {
    if (busy) return;
    const target = mode === "json" ? readJson() : draft;
    if (!target) return;
    const targetName = target.name.trim();
    const invalid = validate(target, targetName);
    if (invalid) {
      notice("error", t(`settings.mcpEditor.${invalid}`));
      return;
    }

    try {
      await cap.saveMcp(targetName, buildConfig(target, base), !!originalName);
      if (mounted.current) onSaved(targetName);
    } catch (error) {
      if (mounted.current)
        notice(
          "error",
          capabilityError(error, t) || t("settings.mcpEditor.saveFailed"),
        );
    }
  }

  // 未存值时占位符和「KEY」一样是不翻译的示例字面量
  const valuePlaceholder = (row: PairRow) =>
    row.stored !== undefined && row.stored === row.key.trim()
      ? t("settings.mcpEditor.storedValue")
      : "value";

  return (
    <SettingsPage
      back
      onBack={onBack}
      title={t(
        originalName
          ? "settings.mcpEditor.editTitle"
          : "settings.mcpEditor.newTitle",
      )}
      action={
        <SegmentedControl
          role="tablist"
          size="md"
          label={t("settings.mcpEditor.type")}
          value={mode}
          onValueChange={switchMode}
          options={[
            {
              value: "form",
              label: t("settings.mcpEditor.modeForm"),
              icon: <IconForms />,
            },
            {
              value: "json",
              label: t("settings.mcpEditor.modeJson"),
              icon: <IconCode />,
            },
          ]}
        />
      }
      footer={
        <div className="flex items-center gap-2">
          {mode === "json" && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={applyJsonToForm}
            >
              {t("settings.mcpEditor.jsonApplyToForm")}
            </Button>
          )}
          <Button size="sm" disabled={busy} onClick={() => void save()}>
            <IconCheck />
            {t(busy ? "settings.mcpEditor.saving" : "settings.mcpEditor.save")}
          </Button>
        </div>
      }
    >
      {mode === "form" ? (
        <>
          <SettingsGroup variant="form">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label={t("settings.mcpEditor.name")}>
                {(id) => (
                  <Input
                    id={id}
                    value={draft.name}
                    disabled={!!originalName}
                    placeholder="context7"
                    autoComplete="off"
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t("settings.mcpEditor.type")}>
                {(id) => (
                  <Select
                    id={id}
                    value={draft.transport}
                    options={[
                      { value: "http", label: "HTTP stream" },
                      { value: "stdio", label: "stdio" },
                    ]}
                    onValueChange={(value) =>
                      patch({ transport: value === "stdio" ? "stdio" : "http" })
                    }
                  />
                )}
              </Field>
            </div>

            {draft.transport === "http" ? (
              <Field label="URL">
                {(id) => (
                  <Input
                    id={id}
                    value={draft.url}
                    placeholder="https://example.com/mcp"
                    autoComplete="off"
                    onChange={(e) => patch({ url: e.target.value })}
                  />
                )}
              </Field>
            ) : (
              <>
                <Field label={t("settings.mcpEditor.command")}>
                  {(id) => (
                    <Input
                      id={id}
                      value={draft.command}
                      placeholder="npx"
                      autoComplete="off"
                      onChange={(e) => patch({ command: e.target.value })}
                    />
                  )}
                </Field>
                <Field label={t("settings.mcpEditor.arguments")}>
                  {(id) => (
                    <Textarea
                      id={id}
                      className="min-h-24 font-mono"
                      value={draft.args}
                      placeholder={"-y\n@modelcontextprotocol/server-github"}
                      autoComplete="off"
                      onChange={(e) => patch({ args: e.target.value })}
                    />
                  )}
                </Field>
              </>
            )}
          </SettingsGroup>

          {/* 低频高级配置默认折叠，展开后字段排在行内。 */}
          <SettingsGroup>
            <SettingsRow
              title={t("settings.mcpEditor.advancedSection")}
              description={t("settings.mcpEditor.advancedSummary")}
              action={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-expanded={advancedOpen}
                  aria-label={t("settings.mcpEditor.advancedSection")}
                  onClick={() => setAdvancedOpen((open) => !open)}
                >
                  <IconChevronDown
                    className={cn(advancedOpen && "rotate-180")}
                  />
                </Button>
              }
              content={
                advancedOpen ? (
                  <div className="settings-form-fields">
                    {draft.transport === "http" ? (
                      <>
                        <Field label={t("settings.mcpEditor.bearerTokenEnv")}>
                          {(id) => (
                            <Input
                              id={id}
                              value={draft.bearer}
                              placeholder="GITHUB_TOKEN"
                              autoComplete="off"
                              onChange={(e) => patch({ bearer: e.target.value })}
                            />
                          )}
                        </Field>
                        <Pairs
                          title={t("settings.mcpEditor.headers")}
                          rows={draft.headers}
                          onChange={(headers) => patch({ headers })}
                          keyPlaceholder="X-Header"
                          valuePlaceholder={valuePlaceholder}
                          secret
                        />
                        <Pairs
                          title={t("settings.mcpEditor.environmentHeaders")}
                          rows={draft.envHeaders}
                          onChange={(envHeaders) => patch({ envHeaders })}
                          keyPlaceholder="Authorization"
                          valuePlaceholder={() => "TOKEN_ENV_VAR"}
                        />
                      </>
                    ) : (
                      <>
                        <Pairs
                          title={t("settings.mcpEditor.environment")}
                          rows={draft.env}
                          onChange={(env) => patch({ env })}
                          keyPlaceholder="KEY"
                          valuePlaceholder={valuePlaceholder}
                          secret
                        />
                        <List
                          title={t("settings.mcpEditor.environmentPassThrough")}
                          rows={draft.pass}
                          onChange={(pass) => patch({ pass })}
                          placeholder="GITHUB_TOKEN"
                        />
                        <Field label={t("settings.mcpEditor.workingDirectory")}>
                          {(id) => (
                            <Input
                              id={id}
                              value={draft.cwd}
                              placeholder="/Users/name/project"
                              autoComplete="off"
                              onChange={(e) => patch({ cwd: e.target.value })}
                            />
                          )}
                        </Field>
                      </>
                    )}
                  </div>
                ) : undefined
              }
            />
          </SettingsGroup>
        </>
      ) : (
        <SettingsGroup variant="form">
          <div className="space-y-1.5">
            <label className={LABEL} htmlFor="mcp-json-input">
              {t("settings.mcpEditor.jsonLabel")}
            </label>
            <p className="text-xs text-muted-foreground">
              {t("settings.mcpEditor.jsonHint")}
            </p>
            {originalName && (
              <p className="text-xs text-muted-foreground">
                {t("settings.mcpEditor.jsonStoredHint")}
              </p>
            )}
            <Textarea
              id="mcp-json-input"
              className="min-h-60 font-mono"
              value={jsonText}
              placeholder={JSON_PLACEHOLDER}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setJsonText(event.target.value);
                if (jsonError) setJsonError("");
              }}
            />
            {jsonError && <Notice tone="danger" title={jsonError} />}
          </div>
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}

/** 渲染期生成唯一 id 把 label 与控件关联起来。 */
function Field({
  label,
  children,
}: {
  label: string;
  children(id: string): ReactNode;
}) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label className={LABEL} htmlFor={id}>
        {label}
      </label>
      {children(id)}
    </div>
  );
}

/** 键值区与透传区共用的标题行：标题加「添加」文字按钮。 */
function Section({
  title,
  onAdd,
  children,
}: {
  title: string;
  onAdd(): void;
  children: ReactNode;
}) {
  const { t } = useCoreMessages();
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <div className={LABEL}>{title}</div>
        <Button variant="ghost" size="sm" onClick={onAdd}>
          <IconPlus />
          {t("settings.mcpEditor.add")}
        </Button>
      </div>
      {children}
    </div>
  );
}

/** 单行编辑：控件加删除按钮。 */
function Row({ onRemove, children }: { onRemove(): void; children: ReactNode }) {
  const { t } = useCoreMessages();
  return (
    <div className="flex items-center gap-2">
      {children}
      <Button
        variant="ghost"
        size="icon"
        aria-label={t("common.delete")}
        onClick={onRemove}
      >
        <IconTrash />
      </Button>
    </div>
  );
}

const replaceAt = <T,>(rows: T[], index: number, value: T) =>
  rows.map((row, i) => (i === index ? value : row));
const removeAt = <T,>(rows: T[], index: number) =>
  rows.filter((_, i) => i !== index);

function Pairs({
  title,
  rows,
  onChange,
  keyPlaceholder,
  valuePlaceholder,
  secret = false,
}: {
  title: string;
  rows: PairRow[];
  onChange(rows: PairRow[]): void;
  keyPlaceholder: string;
  valuePlaceholder(row: PairRow): string;
  secret?: boolean;
}) {
  const { t } = useCoreMessages();
  return (
    <Section
      title={title}
      onAdd={() => onChange([...rows, { key: "", value: "" }])}
    >
      {rows.map((row, i) => (
        <Row key={i} onRemove={() => onChange(removeAt(rows, i))}>
          <Input
            className="flex-1"
            aria-label={t("settings.mcpEditor.fieldName", {
              field: title,
              index: i + 1,
            })}
            placeholder={keyPlaceholder}
            autoComplete="off"
            value={row.key}
            onChange={(e) =>
              onChange(replaceAt(rows, i, { ...row, key: e.target.value }))
            }
          />
          <Input
            className="flex-1"
            type={secret ? "password" : "text"}
            autoComplete="off"
            aria-label={t("settings.mcpEditor.fieldValue", {
              field: title,
              index: i + 1,
            })}
            placeholder={valuePlaceholder(row)}
            value={row.value}
            onChange={(e) =>
              onChange(replaceAt(rows, i, { ...row, value: e.target.value }))
            }
          />
        </Row>
      ))}
    </Section>
  );
}

function List({
  title,
  rows,
  onChange,
  placeholder,
}: {
  title: string;
  rows: string[];
  onChange(rows: string[]): void;
  placeholder: string;
}) {
  const { t } = useCoreMessages();
  return (
    <Section title={title} onAdd={() => onChange([...rows, ""])}>
      {rows.map((row, i) => (
        <Row key={i} onRemove={() => onChange(removeAt(rows, i))}>
          <Input
            className="flex-1"
            aria-label={t("settings.mcpEditor.fieldName", {
              field: title,
              index: i + 1,
            })}
            placeholder={placeholder}
            autoComplete="off"
            value={row}
            onChange={(e) => onChange(replaceAt(rows, i, e.target.value))}
          />
        </Row>
      ))}
    </Section>
  );
}
