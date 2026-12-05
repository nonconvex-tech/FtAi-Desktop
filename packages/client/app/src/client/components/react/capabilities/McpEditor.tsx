import {
  cloneElement,
  useEffect,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactElement,
} from "react";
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
import { capabilityError } from "@/stores/react/capabilities";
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
} from "../../app/settings/mcp-json-import";
import { SettingsPage } from "../settings/SettingsPage";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Button, IconButton, Input, Select, Textarea, cn } from "@ftai/design-system";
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

/**
 * MCP 添加与编辑页：
 * - 优先展示「表单配置」，新建时默认选中 Streamable HTTP 协议；
 * - 第二标签提供「粘贴 JSON」，兼容常见的 `mcpServers` JSON 片段一键解析导入或直接保存；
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
  const [mode, setMode] = useState<EditorMode>("form");
  const [name, setName] = useState(originalName ?? ""),
    // 新建默认 HTTP；编辑已有服务器时保留其原有协议。
    [transport, setTransport] = useState<"http" | "stdio">(() =>
      originalName
        ? base.url === undefined
          ? "stdio"
          : "http"
        : "http",
    );
  const [command, setCommand] = useState(base.command ?? ""),
    [args, setArgs] = useState((base.args ?? []).join("\n")),
    [cwd, setCwd] = useState(base.cwd ?? "");
  const [url, setUrl] = useState(base.url ?? ""),
    [bearer, setBearer] = useState(base.bearer_token_env_var ?? "");
  const [env, setEnv] = useState(() => storedRows(base.env)),
    [headers, setHeaders] = useState(() => storedRows(base.http_headers));
  // 旧版的 `{ name, source: "local" }` 写法同样只取名字。
  const [pass, setPass] = useState<string[]>(() =>
    (base.env_vars ?? []).map((item) =>
      typeof item === "string" ? item : item.name,
    ),
  );
  const [envHeaders, setEnvHeaders] = useState<PairRow[]>(() =>
    Object.entries(base.env_http_headers ?? {}).map(([key, value]) => ({
      key,
      value,
    })),
  );
  const [jsonExtra, setJsonExtra] = useState<Partial<McpServerConfigInput>>({});
  // 编辑已有配置且包含高级字段时自动展开，新建时默认折叠降低上手负担。
  const [advancedOpen, setAdvancedOpen] = useState(() =>
    Boolean(
      base.cwd ||
        base.bearer_token_env_var ||
        Object.keys(base.env ?? {}).length ||
        (base.env_vars ?? []).length ||
        Object.keys(base.http_headers ?? {}).length ||
        Object.keys(base.env_http_headers ?? {}).length,
    ),
  );
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState("");

  const state = useStore(cap.store),
    mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const busy = state.busy.has(
    `mcp:${JSON.stringify([undefined, (originalName ?? name).trim()])}`,
  );
  const lines = (value: string) =>
    value
      .split("\n")
      .map((item) => item.trim())
      .filter(Boolean);
  // 编辑页的校验与保存提示是 page 模式。
  const notice = (type: "error" | "success", message: string) =>
    app.foundation.notices.showNotice(type, message, { page: true });

  const storedEnvKeys = new Set(Object.keys(base.env ?? {}));
  const storedHeaderKeys = new Set(Object.keys(base.http_headers ?? {}));

  function switchMode(next: EditorMode) {
    if (next === mode) return;
    setJsonError("");
    if (next === "json") {
      // 切到 JSON 时，若已有输入或正在编辑，将当前表单值同步为标准 JSON 以便微调；全新空白时留空显示占位示例。
      const hasInput = Boolean(
        originalName || name.trim() || url.trim() || command.trim(),
      );
      if (hasInput && !jsonText.trim()) {
        setJsonText(
          formatMcpFormToJson({
            name,
            transport,
            command,
            args: lines(args),
            cwd,
            env,
            pass,
            url,
            bearer,
            headers,
            envHeaders,
            base,
          }),
        );
      }
    }
    setMode(next);
  }

  function formatJsonError(error: McpJsonImportError) {
    return t(`settings.mcpEditor.jsonErrors.${error.code}`, error.params);
  }

  function applyJsonToForm() {
    setJsonError("");
    try {
      const parsed = parseMcpJsonSnippet(jsonText, {
        storedEnvKeys,
        storedHeaderKeys,
      });
      if (!originalName && parsed.name) setName(parsed.name);
      setTransport(parsed.transport);
      setCommand(parsed.command);
      setArgs(parsed.args.join("\n"));
      setCwd(parsed.cwd);
      setEnv(parsed.env);
      setPass(parsed.pass);
      setUrl(parsed.url);
      setBearer(parsed.bearer);
      setHeaders(parsed.headers);
      setEnvHeaders(parsed.envHeaders);
      setJsonExtra(parsed.extra);
      if (
        parsed.cwd ||
        parsed.bearer ||
        parsed.env.length ||
        parsed.pass.length ||
        parsed.headers.length ||
        parsed.envHeaders.length
      ) {
        setAdvancedOpen(true);
      }
      setMode("form");
      notice("success", t("settings.mcpEditor.jsonAppliedNotice"));
    } catch (error) {
      const msg =
        error instanceof McpJsonImportError
          ? formatJsonError(error)
          : error instanceof Error
            ? error.message
            : String(error);
      setJsonError(msg);
      notice("error", msg);
    }
  }

  function buildConfig(input: {
    transport: "http" | "stdio";
    command: string;
    args: string[];
    cwd: string;
    env: readonly PairRow[];
    pass: readonly string[];
    url: string;
    bearer: string;
    headers: readonly PairRow[];
    envHeaders: readonly PairRow[];
    extra?: Partial<McpServerConfigInput>;
  }): McpServerConfigInput {
    const {
      command: _command,
      args: _args,
      cwd: _cwd,
      env: _env,
      env_vars: _pass,
      url: _url,
      bearer_token_env_var: _bearer,
      http_headers: _headers,
      env_http_headers: _envHeaders,
      oauth,
      oauth_resource,
      ...common
    } = base;
    const { oauth: extraOauth, oauth_resource: extraOauthResource, ...extraCommon } =
      input.extra ?? {};
    const mergedCommon = { ...common, ...extraCommon };
    const passed = input.pass.map((item) => item.trim()).filter(Boolean);
    return input.transport === "stdio"
      ? {
          ...mergedCommon,
          command: input.command.trim(),
          ...(input.args.length ? { args: input.args } : {}),
          ...(input.cwd.trim() ? { cwd: input.cwd.trim() } : {}),
          env: secretRowsToRecord(input.env),
          ...(passed.length ? { env_vars: passed } : {}),
        }
      : {
          ...mergedCommon,
          url: input.url.trim(),
          ...(input.bearer.trim()
            ? { bearer_token_env_var: input.bearer.trim() }
            : {}),
          http_headers: secretRowsToRecord(input.headers),
          env_http_headers: Object.fromEntries(
            input.envHeaders
              .filter((row) => row.key.trim())
              .map((row) => [row.key.trim(), row.value]),
          ),
          ...(extraOauth ?? oauth ? { oauth: extraOauth ?? oauth } : {}),
          ...(extraOauthResource ?? oauth_resource
            ? { oauth_resource: extraOauthResource ?? oauth_resource }
            : {}),
        };
  }

  async function save() {
    if (busy) return;
    let targetName = name.trim();
    let targetTransport = transport;
    let targetCommand = command;
    let targetArgs = lines(args);
    let targetCwd = cwd;
    let targetEnv = env;
    let targetPass = pass;
    let targetUrl = url;
    let targetBearer = bearer;
    let targetHeaders = headers;
    let targetEnvHeaders = envHeaders;
    let targetExtra = jsonExtra;

    if (mode === "json") {
      setJsonError("");
      try {
        const parsed = parseMcpJsonSnippet(jsonText, {
          storedEnvKeys,
          storedHeaderKeys,
        });
        targetName = (originalName ?? parsed.name ?? name).trim();
        targetTransport = parsed.transport;
        targetCommand = parsed.command;
        targetArgs = parsed.args;
        targetCwd = parsed.cwd;
        targetEnv = parsed.env;
        targetPass = parsed.pass;
        targetUrl = parsed.url;
        targetBearer = parsed.bearer;
        targetHeaders = parsed.headers;
        targetEnvHeaders = parsed.envHeaders;
        targetExtra = parsed.extra;
      } catch (error) {
        const msg =
          error instanceof McpJsonImportError
            ? formatJsonError(error)
            : error instanceof Error
              ? error.message
              : String(error);
        setJsonError(msg);
        notice("error", msg);
        return;
      }
    }

    const invalid = !targetName
      ? "nameRequired"
      : !/^[A-Za-z0-9_-]+$/.test(targetName)
        ? "invalidName"
        : !originalName &&
            app.composer.store
              .getState()
              .servers.some(
                (server) =>
                  !server.pack && !server.provider && server.name === targetName,
              )
          ? "duplicateName"
          : targetTransport === "stdio" && !targetCommand.trim()
            ? "commandRequired"
            : targetTransport === "http" && !targetUrl.trim()
              ? "urlRequired"
              : null;
    if (invalid) {
      notice("error", t(`settings.mcpEditor.${invalid}`));
      return;
    }

    const config = buildConfig({
      transport: targetTransport,
      command: targetCommand,
      args: targetArgs,
      cwd: targetCwd,
      env: targetEnv,
      pass: targetPass,
      url: targetUrl,
      bearer: targetBearer,
      headers: targetHeaders,
      envHeaders: targetEnvHeaders,
      extra: targetExtra,
    });

    try {
      await cap.saveMcp(targetName, config, !!originalName);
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
        <div
          role="tablist"
          aria-label={t("settings.mcpEditor.type")}
          className="inline-flex items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "form"}
            className={cn(
              "soft-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium focus-visible:soft-ring-active",
              mode === "form"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => switchMode("form")}
          >
            <IconForms className="size-3.5" />
            {t("settings.mcpEditor.modeForm")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "json"}
            className={cn(
              "soft-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs font-medium focus-visible:soft-ring-active",
              mode === "json"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => switchMode("json")}
          >
            <IconCode className="size-3.5" />
            {t("settings.mcpEditor.modeJson")}
          </button>
        </div>
      }
      footer={
        <div className="flex items-center gap-2">
          {mode === "json" && (
            <Button
              variant="outline"
              size="lg"
              disabled={busy}
              onClick={applyJsonToForm}
            >
              {t("settings.mcpEditor.jsonApplyToForm")}
            </Button>
          )}
          <Button
            variant="primary"
            size="lg"
            className="gap-2"
            disabled={busy}
            onClick={() => void save()}
          >
            <IconCheck className="size-4" />
            {t(busy ? "settings.mcpEditor.saving" : "settings.mcpEditor.save")}
          </Button>
        </div>
      }
    >
      {mode === "form" ? (
        <SettingsGroup variant="form">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t("settings.mcpEditor.name")}>
              <Input
                size="lg"
                value={name}
                disabled={!!originalName}
                placeholder="context7"
                autoComplete="off"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label={t("settings.mcpEditor.type")}>
              <Select
                size="lg"
                value={transport}
                options={[
                  { value: "http", label: "HTTP stream" },
                  { value: "stdio", label: "stdio" },
                ]}
                onValueChange={(value) =>
                  setTransport(value === "stdio" ? "stdio" : "http")
                }
              />
            </Field>
          </div>

          {transport === "http" ? (
            <Field label="URL">
              <Input
                size="lg"
                value={url}
                placeholder="https://example.com/mcp"
                autoComplete="off"
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
          ) : (
            <>
              <Field label={t("settings.mcpEditor.command")}>
                <Input
                  size="lg"
                  value={command}
                  placeholder="npx"
                  autoComplete="off"
                  onChange={(e) => setCommand(e.target.value)}
                />
              </Field>
              <Field label={t("settings.mcpEditor.arguments")}>
                <Textarea
                  className="min-h-24 font-mono text-xs"
                  value={args}
                  placeholder={"-y\n@modelcontextprotocol/server-github"}
                  autoComplete="off"
                  onChange={(e) => setArgs(e.target.value)}
                />
              </Field>
            </>
          )}

          {/* 低频高级配置（环境变量、请求头、工作目录等）默认折叠，保持主表单清爽 */}
          <div className="rounded-xl border border-border/60 bg-muted/20">
            <button
              type="button"
              aria-expanded={advancedOpen}
              className="soft-ring flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left focus-visible:soft-ring-active"
              onClick={() => setAdvancedOpen((open) => !open)}
            >
              <div>
                <div className="text-sm font-medium text-foreground">
                  {t("settings.mcpEditor.advancedSection")}
                </div>
                <div className="text-xs text-muted-foreground">
                  {t("settings.mcpEditor.advancedSummary")}
                </div>
              </div>
              <IconChevronDown
                className={cn(
                  "size-4 shrink-0 text-muted-foreground",
                  advancedOpen && "rotate-180",
                )}
              />
            </button>
            {advancedOpen && (
              <div className="space-y-4 border-t border-border/60 p-3.5">
                {transport === "http" ? (
                  <>
                    <Field label={t("settings.mcpEditor.bearerTokenEnv")}>
                      <Input
                        size="lg"
                        value={bearer}
                        placeholder="GITHUB_TOKEN"
                        autoComplete="off"
                        onChange={(e) => setBearer(e.target.value)}
                      />
                    </Field>
                    <Pairs
                      title={t("settings.mcpEditor.headers")}
                      rows={headers}
                      onChange={setHeaders}
                      keyPlaceholder="X-Header"
                      valuePlaceholder={valuePlaceholder}
                      secret
                    />
                    <Pairs
                      title={t("settings.mcpEditor.environmentHeaders")}
                      rows={envHeaders}
                      onChange={setEnvHeaders}
                      keyPlaceholder="Authorization"
                      valuePlaceholder={() => "TOKEN_ENV_VAR"}
                    />
                  </>
                ) : (
                  <>
                    <Pairs
                      title={t("settings.mcpEditor.environment")}
                      rows={env}
                      onChange={setEnv}
                      keyPlaceholder="KEY"
                      valuePlaceholder={valuePlaceholder}
                      secret
                    />
                    <List
                      title={t("settings.mcpEditor.environmentPassThrough")}
                      rows={pass}
                      onChange={setPass}
                      placeholder="GITHUB_TOKEN"
                    />
                    <Field label={t("settings.mcpEditor.workingDirectory")}>
                      <Input
                        size="lg"
                        value={cwd}
                        placeholder="/Users/name/project"
                        autoComplete="off"
                        onChange={(e) => setCwd(e.target.value)}
                      />
                    </Field>
                  </>
                )}
              </div>
            )}
          </div>
        </SettingsGroup>
      ) : (
        <SettingsGroup variant="form">
          <div className="space-y-1.5">
            <label className={LABEL} htmlFor="mcp-json-input">
              {t("settings.mcpEditor.jsonLabel")}
            </label>
            <p className="text-xs text-muted-foreground">
              {t("settings.mcpEditor.jsonHint")}
              {originalName && ` ${t("settings.mcpEditor.jsonStoredHint")}`}
            </p>
            <Textarea
              id="mcp-json-input"
              className="min-h-60 font-mono text-xs leading-5"
              value={jsonText}
              placeholder={JSON_PLACEHOLDER}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => {
                setJsonText(event.target.value);
                if (jsonError) setJsonError("");
              }}
            />
            {jsonError && (
              <p role="alert" className="text-xs text-destructive">
                {jsonError}
              </p>
            )}
          </div>
        </SettingsGroup>
      )}
    </SettingsPage>
  );
}
function Field({ label, children }: { label: string; children: ReactElement }) {
  const id = useId();
  return (
    <div className="grid gap-1.5">
      <label className={LABEL} htmlFor={id}>
        {label}
      </label>
      {/* 单个字段显式关联 label，键值行用分项 aria-label。 */}
      {cloneElement(children, { id } as HTMLAttributes<HTMLElement>)}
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
  children: ReactElement[];
}) {
  const { t } = useCoreMessages();
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <label className={LABEL}>{title}</label>
        <Button variant="ghost" size="lg" onClick={onAdd}>
          <IconPlus className="size-3.5" /> {t("settings.mcpEditor.add")}
        </Button>
      </div>
      {children}
    </div>
  );
}
function RemoveRow({ onClick }: { onClick(): void }) {
  const { t } = useCoreMessages();
  return (
    <IconButton
      variant="ghost"
      size="lg"
      label={t("common.delete")}
      onClick={onClick}
      icon={<IconTrash className="size-4 text-muted-foreground hover:text-destructive" />}
    />
  );
}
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
        <div key={i} className="flex items-center gap-2">
          <Input
            size="lg"
            className="flex-1"
            aria-label={t("settings.mcpEditor.fieldName", {
              field: title,
              index: i + 1,
            })}
            placeholder={keyPlaceholder}
            autoComplete="off"
            value={row.key}
            onChange={(e) =>
              onChange(
                rows.map((item, j) =>
                  i === j ? { ...item, key: e.target.value } : item,
                ),
              )
            }
          />
          <Input
            size="lg"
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
              onChange(
                rows.map((item, j) =>
                  i === j ? { ...item, value: e.target.value } : item,
                ),
              )
            }
          />
          <RemoveRow onClick={() => onChange(rows.filter((_, j) => i !== j))} />
        </div>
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
        <div key={i} className="flex items-center gap-2">
          <Input
            size="lg"
            className="flex-1"
            aria-label={t("settings.mcpEditor.fieldName", {
              field: title,
              index: i + 1,
            })}
            placeholder={placeholder}
            autoComplete="off"
            value={row}
            onChange={(e) =>
              onChange(rows.map((item, j) => (i === j ? e.target.value : item)))
            }
          />
          <RemoveRow onClick={() => onChange(rows.filter((_, j) => i !== j))} />
        </div>
      ))}
    </Section>
  );
}
