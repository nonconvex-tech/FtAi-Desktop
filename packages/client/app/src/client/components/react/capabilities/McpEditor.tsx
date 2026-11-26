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
import { IconCheck, IconPlus, IconTrash } from "@tabler/icons-react";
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
import { SettingsPage } from "../settings/SettingsPage";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Textarea } from "../ui/Textarea";
import { useCapabilities } from "./common";

const LABEL = "text-sm font-medium leading-none";

/**
 * 表单只编排传输字段；未展示的超时、工具过滤和审批配置原样保留，密钥空值只保留同名已存项。
 * 校验与保存失败用页面提示；保存中只禁用保存按钮。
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
  const [name, setName] = useState(originalName ?? ""),
    [transport, setTransport] = useState(
      base.url === undefined ? "stdio" : "http",
    );
  const [command, setCommand] = useState(base.command ?? ""),
    [args, setArgs] = useState((base.args ?? []).join("\n")),
    [cwd, setCwd] = useState(base.cwd ?? "");
  const [url, setUrl] = useState(base.url ?? ""),
    [bearer, setBearer] = useState(base.bearer_token_env_var ?? "");
  const [env, setEnv] = useState(storedRows(base.env)),
    [headers, setHeaders] = useState(storedRows(base.http_headers));
  // 旧版的 `{ name, source: "local" }` 写法同样只取名字。
  const [pass, setPass] = useState<string[]>(
    (base.env_vars ?? []).map((item) =>
      typeof item === "string" ? item : item.name,
    ),
  );
  const [envHeaders, setEnvHeaders] = useState<PairRow[]>(
    Object.entries(base.env_http_headers ?? {}).map(([key, value]) => ({
      key,
      value,
    })),
  );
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
  const notice = (type: "error", message: string) =>
    app.foundation.notices.showNotice(type, message, { page: true });
  async function save() {
    if (busy) return;
    const value = name.trim();
    const invalid = !value
      ? "nameRequired"
      : !/^[A-Za-z0-9_-]+$/.test(value)
        ? "invalidName"
        : !originalName &&
            app.composer.store
              .getState()
              .servers.some(
                (server) =>
                  !server.pack && !server.provider && server.name === value,
              )
          ? "duplicateName"
          : transport === "stdio" && !command.trim()
            ? "commandRequired"
            : transport === "http" && !url.trim()
              ? "urlRequired"
              : null;
    if (invalid) {
      notice("error", t(`settings.mcpEditor.${invalid}`));
      return;
    }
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
    const passed = pass.map((item) => item.trim()).filter(Boolean);
    const config: McpServerConfigInput =
      transport === "stdio"
        ? {
            ...common,
            command: command.trim(),
            ...(lines(args).length ? { args: lines(args) } : {}),
            ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
            env: secretRowsToRecord(env),
            ...(passed.length ? { env_vars: passed } : {}),
          }
        : {
            ...common,
            url: url.trim(),
            ...(bearer.trim() ? { bearer_token_env_var: bearer.trim() } : {}),
            http_headers: secretRowsToRecord(headers),
            env_http_headers: Object.fromEntries(
              envHeaders
                .filter((row) => row.key.trim())
                .map((row) => [row.key.trim(), row.value]),
            ),
            ...(oauth ? { oauth } : {}),
            ...(oauth_resource ? { oauth_resource } : {}),
          };
    try {
      await cap.saveMcp(value, config, !!originalName);
      if (mounted.current) onSaved(value);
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
      footer={
        <Button
          size="sm"
          className="gap-2"
          disabled={busy}
          onClick={() => void save()}
        >
          <IconCheck className="size-4" />
          {t(busy ? "settings.mcpEditor.saving" : "settings.mcpEditor.save")}
        </Button>
      }
    >
      <SettingsGroup variant="form">
        <Field label={t("settings.mcpEditor.name")}>
          <Input
            value={name}
            disabled={!!originalName}
            placeholder="github"
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t("settings.mcpEditor.type")}>
          <Select
            value={transport}
            options={[
              { value: "stdio", label: "stdio" },
              { value: "http", label: "HTTP stream" },
            ]}
            onValueChange={setTransport}
          />
        </Field>
        {transport === "stdio" ? (
          <>
            <Field label={t("settings.mcpEditor.command")}>
              <Input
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
                value={cwd}
                placeholder="/Users/name/project"
                autoComplete="off"
                onChange={(e) => setCwd(e.target.value)}
              />
            </Field>
          </>
        ) : (
          <>
            <Field label="URL">
              <Input
                value={url}
                placeholder="https://example.com/mcp"
                autoComplete="off"
                onChange={(e) => setUrl(e.target.value)}
              />
            </Field>
            <Field label={t("settings.mcpEditor.bearerTokenEnv")}>
              <Input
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
        )}
      </SettingsGroup>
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
        <Button variant="ghost" size="sm" onClick={onAdd}>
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
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={t("common.delete")}
      onClick={onClick}
    >
      <IconTrash className="size-4 text-muted-foreground hover:text-destructive" />
    </Button>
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
