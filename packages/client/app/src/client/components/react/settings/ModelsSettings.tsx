import { useEffect, useId, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  IconAdjustmentsHorizontal,
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCircleCheck,
  IconDeviceLaptop,
  IconExternalLink,
  IconEye,
  IconEyeOff,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconRoute,
  IconServerCog,
  IconTrash,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import { cn } from "@/lib/utils";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import { isSubscriptionDetail, subscriptionDetail, useSubscriptionProviders } from "@/lib/subscription-providers";
import {
  PROVIDER_BRANDS,
  PROVIDER_CATALOG_GROUPS,
  brandPlanOptions,
  brandRegionOptions,
  defaultBrandPreset,
  findProviderPreset,
  MAGPIE_DEFAULT_PORT,
  magpiePort,
  validMagpiePort,
  newProviderDetail,
  parseNewProviderDetail,
  previewEndpointUrl,
  resolveBrandPreset,
  type ProviderPreset,
  type ProviderRegion,
} from "@/lib/provider-presets";
import { brandIcon } from "@/services/model-icon.service";
import {
  defaultModelProtocol,
  filterCatalogModels,
  parseProviderTokens,
  formatProviderTokens,
  renameModel,
  type ProviderDraftModel,
  type ProviderHeaderRow,
} from "@/stores/react/models-settings";
import type { ProviderEndpoint, ProviderProtocol } from "@/types/provider";
import { SettingsPage } from "./SettingsPage";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./SettingsRow";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import { Input } from "../ui/Input";
import { Notice } from "../ui/Notice";
import { SearchInput } from "../ui/SearchInput";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/Spinner";
import { Switch } from "../ui/Switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

/** 协议下拉的选项与列表行上的标记：协议的专有名称，不随界面语言变。 */
const PROTOCOLS: readonly ProviderProtocol[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];
const PROTOCOL_LABELS: Record<ProviderProtocol, string> = {
  "openai-completions": "Chat Completions",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic Messages",
  "google-generative-ai": "Gemini API",
};
/** 地址的示例：OpenAI 的两种协议到版本号为止，Anthropic 的是服务商给 Anthropic SDK 的地址（常见写法是 /anthropic），Gemini 到版本路径为止（常见写法是 /v1beta）。 */
const ENDPOINT_PLACEHOLDERS: Record<ProviderProtocol, string> = {
  "openai-completions": "https://api.example.com/v1",
  "openai-responses": "https://api.example.com/v1",
  "anthropic-messages": "https://api.example.com/anthropic",
  "google-generative-ai": "https://api.example.com/v1beta",
};

/** 服务商没写上限时模型的默认值，只用于提示与占位。 */
const TOKEN_FIELDS = [
  {
    field: "maxTokens",
    label: "maxTokensLabel",
    hint: "maxTokensHint",
    placeholder: "maxTokensPlaceholder",
    fallback: 32768,
  },
  {
    field: "contextWindow",
    label: "contextLabel",
    hint: "contextHint",
    placeholder: "contextPlaceholder",
    fallback: 262144,
  },
] as const;

function protocolOf(value: string): ProviderProtocol | undefined {
  return PROTOCOLS.find((protocol) => protocol === value);
}

const CONNECTION_TONE = {
  checking: "info",
  connected: "success",
  error: "danger",
} as const satisfies Record<"checking" | "connected" | "error", BadgeTone>;

export function ModelsSettings() {
  const app = useApplication(),
    models = app.modelsSettings!,
    shell = useShell(),
    state = useStore(models.store),
    identity = useStore(app.identity),
    messages = useCoreMessages(),
    { t } = messages,
    detail = useStore(shell.store, (state) => state.settingsDetail),
    subscriptions = useSubscriptionProviders(),
    subscription = subscriptions.find((item) => subscriptionDetail(item.provider) === detail),
    subscriptionPage = isSubscriptionDetail(detail),
    managedExt = useManagedModelExtension(),
    managedSettings = managedExt?.settings;
  const accountCtx = {
    signedIn: !!identity.account?.user,
    internal: !!identity.account?.internal,
  };
  const managedDetail =
    !!detail &&
    !!managedSettings &&
    managedSettings.detailIds.includes(detail);
  useEffect(() => {
    void models.refresh();
  }, [models]);
  useEffect(() => {
    const adding = parseNewProviderDetail(detail);
    if (adding !== undefined) models.create(adding);
    else if (detail && !managedDetail && !subscriptionPage) models.edit(detail);
    else models.edit(null);
    return () => models.edit(null);
  }, [models, detail, managedDetail, subscriptionPage]);
  useEffect(() => {
    if (subscriptionPage && !subscription) shell.setSettingsDetail(null);
  }, [subscriptionPage, subscription, shell]);
  useEffect(() => {
    if (
      managedDetail &&
      (!managedExt || !managedExt.isApplicable(accountCtx))
    )
      shell.setSettingsDetail(null);
  }, [managedDetail, managedExt, accountCtx.signedIn, accountCtx.internal, shell]);
  useEffect(() => {
    if (
      state.loaded &&
      detail &&
      !managedDetail &&
      !subscriptionPage &&
      parseNewProviderDetail(detail) === undefined &&
      !identity.customProviders.some((provider) => provider.id === detail)
    )
      shell.setSettingsDetail(null);
  }, [state.loaded, detail, managedDetail, subscriptionPage, identity.customProviders, shell]);
  if (subscription) {
    const DetailView = subscription.DetailView;
    return <DetailView key={subscription.provider} onBack={() => shell.setSettingsDetail(null)} />;
  }
  if (managedDetail && managedExt && managedSettings) {
    const DetailView = managedSettings.DetailView;
    const providerModels =
      identity.models?.providers
        .find((provider) => provider.name === managedExt.providerId)
        ?.models.map((item) => ({ id: item.id, name: item.name })) ?? [];
    return (
      <DetailView
        onBack={() => shell.setSettingsDetail(null)}
        models={providerModels}
        modelsFailure={
          identity.account?.modelsFailure
            ? { message: identity.account.modelsFailure.message }
            : null
        }
        refreshManagedModels={(manual) =>
          models.services.provider.refreshManagedModels(manual)
        }
      />
    );
  }
  if (detail && state.editor)
    return <ProviderEditor key={state.editor.serial} />;
  const showManagedRow =
    !!managedSettings && managedSettings.shouldShowRow(accountCtx);
  const ManagedSummaryRow = managedSettings?.SummaryRow;
  // 已接入的预设不再计入待接入清单；多变体品牌只要还有未接入的方案或区域就继续保留在目录中
  const connected = new Set(
    identity.customProviders
      .map((provider) => findProviderPreset(provider.endpoints, provider.preset)?.id)
      .filter((id): id is ProviderPreset["id"] => id !== undefined),
  );
  const preferredRegion: ProviderRegion =
    messages.locale() === "zh-CN" ? "cn" : "global";
  return (
    <SettingsPage
      title={t("settings.providers.title")}
      description={t(subscriptions.length ? "settings.providers.subscriptionDescription" : "settings.providers.description")}
    >
      {state.error && (
        <Notice
          tone="danger"
          title={t("settings.providers.errors.listFailed", {
            detail: state.error,
          })}
        />
      )}
      {showManagedRow && ManagedSummaryRow && managedSettings && (
        <SettingsGroup>
          <ManagedSummaryRow
            onOpen={() =>
              shell.setSettingsDetail(managedSettings.primaryDetailId)
            }
          />
        </SettingsGroup>
      )}
      {subscriptions.length > 0 && (
        <SettingsGroup title={t("settings.providers.subscriptionTitle")}>
          {subscriptions.map(({ provider, SummaryRow }) => (
            <SummaryRow key={provider} onOpen={() => shell.setSettingsDetail(subscriptionDetail(provider))} />
          ))}
        </SettingsGroup>
      )}
      {identity.customProviders.length > 0 && (
        <SettingsGroup title={t("settings.providers.listTitle")}>
          {identity.customProviders.map((provider) => {
            const preset = findProviderPreset(provider.endpoints, provider.preset),
              count = t(
                "settings.providers.modelCount",
                { count: provider.models.length },
                provider.models.length,
              );
            return (
              <SettingsRow
                key={provider.id}
                icon={<ProviderIcon preset={preset} />}
                title={provider.displayName}
                titleSuffix={
                  !provider.keyless &&
                  !provider.apiKeyConfigured && (
                    <Badge tone="warning">
                      {t("settings.providers.apiKeyMissing")}
                    </Badge>
                  )
                }
                // 认得出预设就是预设的地址，只说模型数；自定义服务带上地址，几个网关并存时才分得清。协议是每个模型的事，
                // 列表行不标，在编辑页里看
                description={
                  preset
                    ? count
                    : t("settings.providers.customSummary", {
                        models: count,
                        url: provider.endpoints[0]?.baseUrl ?? "",
                      })
                }
                action={
                  <>
                    <Button
                      variant="outline"
                      size="md"
                      onClick={() => shell.setSettingsDetail(provider.id)}
                    >
                      <IconPencil />
                      {t("common.edit")}
                    </Button>
                    <Button
                      variant="outline"
                      size="md"
                      disabled={state.deleting === provider.id}
                      onClick={() => {
                        void models.remove(provider.id);
                      }}
                    >
                      <IconTrash />
                      {t("common.delete")}
                    </Button>
                  </>
                }
              />
            );
          })}
        </SettingsGroup>
      )}
      {/* 服务商目录按品牌收口为「云端模型服务 / 本地部署与自定义」两张 16px 双列网格卡；方案与区域切换下沉至二级页。 */}
      {PROVIDER_CATALOG_GROUPS.map((group) => {
        const items = PROVIDER_BRANDS.filter(
          (brand) =>
            brand.group === group &&
            brand.presets.some((presetId) => !connected.has(presetId)),
        );
        const includeCustom = group === "local";
        if (!items.length && !includeCustom) return null;
        return (
          <SettingsGroup
            key={group}
            title={t(`settings.providers.catalog.groups.${group}.title`)}
            description={t(
              `settings.providers.catalog.groups.${group}.description`,
            )}
            cardClassName="settings-model-grid"
          >
            {items.map((brand) => (
              <ProviderTile
                key={brand.id}
                icon={<ProviderIcon preset={brand} />}
                title={t(`settings.providers.brands.${brand.id}.name`)}
                description={t(`settings.providers.brands.${brand.id}.description`)}
                onClick={() =>
                  shell.setSettingsDetail(
                    newProviderDetail(
                      defaultBrandPreset(brand, preferredRegion, connected),
                    ),
                  )
                }
              />
            ))}
            {includeCustom && (
              <ProviderTile
                icon={<ProviderIcon preset={null} />}
                title={t("settings.providers.catalog.customTitle")}
                description={t("settings.providers.catalog.customDescription")}
                onClick={() => shell.setSettingsDetail(newProviderDetail(null))}
              />
            )}
          </SettingsGroup>
        );
      })}
    </SettingsPage>
  );
}

/** 目录里的服务商卡片：品牌与「自定义服务」共用。 */
function ProviderTile({
  icon,
  title,
  description,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  onClick(): void;
}) {
  return (
    <button type="button" className="settings-model-tile" onClick={onClick}>
      <span className="settings-row-icon settings-model-tile-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="settings-model-tile-copy">
        <span className="settings-row-title block">{title}</span>
        <span className="settings-model-tile-desc block">{description}</span>
      </span>
      <IconChevronRight aria-hidden="true" className="settings-model-tile-chevron size-4" />
    </button>
  );
}

/**
 * 服务商的行首图标：有品牌图标的预设用品牌图标，本机服务（Ollama、LM Studio）用电脑图标，其余预设（OpenRouter）用
 * 路由图标，自定义服务用服务器图标。
 */
function ProviderIcon({
  preset,
}: {
  preset: { icon?: string; local?: boolean } | null;
}) {
  const icon = preset?.icon ? brandIcon(preset.icon) : undefined;
  if (icon)
    return (
      <img
        src={icon.url}
        alt=""
        className={cn("size-4", icon.invertInDark && "dark:invert")}
      />
    );
  if (preset?.local) return <IconDeviceLaptop className="size-4" />;
  return preset ? (
    <IconRoute className="size-4" />
  ) : (
    <IconServerCog className="size-4" />
  );
}

function ProviderEditor() {
  const app = useApplication(),
    controller = app.modelsSettings!,
    state = useStore(controller.store),
    editor = state.editor!,
    identity = useStore(app.identity),
    shell = useShell(),
    messages = useCoreMessages(),
    { t } = messages;
  const preferredRegion: ProviderRegion =
    messages.locale() === "zh-CN" ? "cn" : "global";
  const [showKey, setShowKey] = useState(false),
    [query, setQuery] = useState(""),
    [pickerOpen, setPickerOpen] = useState(false),
    // 高级选项默认收起；存了请求头的服务打开时就展开，免得配置藏着看不到。编辑器换一个就重新挂载，初值跟着换
    [advanced, setAdvanced] = useState(editor.headers.length > 0);
  const visible = editor.models.filter((model) =>
    `${model.id} ${model.name}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
  function handleAddManual(initialId = "") {
    setQuery("");
    controller.addModel(initialId);
    setPickerOpen(false);
  }
  const preset = editor.preset,
    presetName = preset ? t(`settings.providers.presets.${preset.id}.name`) : "";
  // 新建多方案或多区域品牌时，在连接表单顶部露出分段切换；编辑已保存路由时不切换端点身份
  const planOptions =
    !editor.id && preset ? brandPlanOptions(preset.brand) : [];
  const regionOptions =
    !editor.id && preset
      ? brandRegionOptions(preset.brand, preset.plan, preferredRegion)
      : [];
  let host = "";
  try {
    host = new URL(editor.endpoints[0]?.baseUrl.trim() ?? "").host;
  } catch {
    // 地址还没填完，名称占位退回示例
  }
  const isMagpie = preset?.id === "magpie";
  const port = isMagpie ? magpiePort(editor.endpoints) : "";
  const invalidPort = isMagpie && !validMagpiePort(port);
  const localEndpoint = preset?.local ? editor.endpoints[0] : undefined;
  const localPreview = localEndpoint
    ? previewEndpointUrl(localEndpoint.api, localEndpoint.baseUrl)
    : null;
  // 服务有几个协议时每个模型要选走哪个；只有一个时不露出。行上只标不走第一个协议的，几百个模型时不满屏都是标记
  const protocols = editor.endpoints.map((endpoint) => endpoint.api),
    multiProtocol = protocols.length > 1,
    primary = protocols[0];
  function updateModel(uid: string, patch: Partial<ProviderDraftModel>) {
    controller.patchModel(uid, (model) => ({ ...model, ...patch }));
  }
  const hasModels =
    editor.models.length > 0 ||
    (state.catalogLoaded && state.catalog.length > 0);
  const apiKeyField = (
    <Field
      label={t("settings.providers.editor.apiKey")}
      hint={t(
        editor.hasKey
          ? "settings.providers.editor.apiKeyConfiguredHint"
          : editor.keyless
            ? "settings.providers.editor.apiKeyOptionalHint"
            : preset
              ? "settings.providers.editor.apiKeyPresetHint"
              : "settings.providers.editor.apiKeyNewHint",
        { name: presetName },
      )}
      aside={
        preset?.keyUrl && (
          <Button
            variant="link"
            size="xs"
            onClick={() => {
              void controller.services
                .openExternal(preset.keyUrl!)
                .catch(() =>
                  app.foundation.notices.showNotice(
                    "error",
                    t("externalResource.errors.openFailed"),
                  ),
                );
            }}
          >
            {t("settings.providers.editor.getApiKey")}
            <IconExternalLink />
          </Button>
        )
      }
    >
      {(id) => (
        <div className="flex items-center gap-2">
          <Input
            id={id}
            type={showKey ? "text" : "password"}
            value={editor.apiKey}
            onChange={(event) =>
              controller.update({ apiKey: event.target.value })
            }
            placeholder={
              editor.hasKey
                ? "••••••"
                : t("settings.providers.editor.apiKeyPlaceholder")
            }
            className="flex-1"
            autoComplete="off"
            // 云端服务商的预设表单只有这一个要填的字段，进来就能直接粘贴
            autoFocus={!!preset && !preset.local && !editor.hasKey}
          />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-lg"
                aria-label={t(
                  showKey
                    ? "settings.providers.editor.hide"
                    : "settings.providers.editor.show",
                )}
                onClick={() => setShowKey(!showKey)}
              >
                {showKey ? <IconEyeOff /> : <IconEye />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {t(
                showKey
                  ? "settings.providers.editor.hide"
                  : "settings.providers.editor.show",
              )}
            </TooltipContent>
          </Tooltip>
        </div>
      )}
    </Field>
  );
  return (
    <SettingsPage
      back
      onBack={() => {
        if (!state.saving) shell.setSettingsDetail(null);
      }}
      title={
        editor.id
          ? (identity.customProviders.find(
              (provider) => provider.id === editor.id,
            )?.displayName ?? editor.name)
          : preset
            ? t("settings.providers.editor.addPresetTitle", {
                name: presetName,
              })
            : t("settings.providers.editor.addCustomTitle")
      }
      description={t(
        preset
          ? `settings.providers.presets.${preset.id}.description`
          : "settings.providers.catalog.customDescription",
      )}
      action={
        state.connection !== "unknown" && (
          <Badge tone={CONNECTION_TONE[state.connection]}>
            {state.connection === "checking" ? (
              <Spinner />
            ) : state.connection === "connected" ? (
              <IconCircleCheck />
            ) : (
              <IconAlertCircle />
            )}
            {t(`settings.providers.connection.${state.connection}`)}
          </Badge>
        )
      }
      footer={
        <Button
          size="lg"
          disabled={state.saving || state.detectingMagpie || invalidPort}
          onClick={() => {
            const opened = shell.store.getState().settingsDetail;
            void controller.save().then((id) => {
              const current = shell.store.getState();
              // 新建的保存后回到列表，看到它出现在「已接入」里；编辑的留在原页。切走了就不抢页面
              if (
                id &&
                !editor.id &&
                current.settingsOpen &&
                current.settingsId === "models" &&
                current.settingsDetail === opened
              )
                shell.setSettingsDetail(null);
            });
          }}
        >
          {state.saving ? <Spinner /> : <IconCheck />}
          {t(
            state.saving
              ? "settings.providers.editor.saving"
              : "settings.providers.editor.save",
          )}
        </Button>
      }
    >
      {/* Magpie 只需本机端口，云端预设只需 Key，其他本机与自定义服务可编辑地址。 */}
      {isMagpie ? (
        <SettingsGroup
          variant="form"
          title={t("settings.providers.editor.connectionTitle")}
        >
          <Field
            label={t("settings.providers.magpie.port")}
            hint={invalidPort ? t("settings.providers.errors.magpiePortInvalid") : undefined}
          >
            {(id) => (
              <div className="flex items-center gap-2">
                <Input
                  id={id}
                  className="flex-1"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={MAGPIE_DEFAULT_PORT}
                  value={port}
                  aria-invalid={invalidPort}
                  onChange={(event) => controller.setMagpiePort(event.target.value)}
                />
                <Button
                  variant="outline"
                  size="md"
                  disabled={state.detectingMagpie || state.connection === "checking" || state.saving}
                  onClick={() => void controller.detectMagpie()}
                >
                  {state.detectingMagpie ? <Spinner /> : <IconRefresh />}
                  {t(state.detectingMagpie ? "settings.providers.magpie.detecting" : "settings.providers.magpie.detect")}
                </Button>
              </div>
            )}
          </Field>
          {!pickerOpen && state.catalogError && !invalidPort && (
            <Notice tone="warning" title={state.catalogError} />
          )}
          {!invalidPort && !state.detectingMagpie && (
            <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {state.magpieVersion && state.connection !== "error" && (
                <Badge tone="success"><IconCircleCheck />Magpie {state.magpieVersion}</Badge>
              )}
              <code className="break-all font-mono select-all">{editor.endpoints[0]?.baseUrl}</code>
            </div>
          )}
        </SettingsGroup>
      ) : preset && !preset.local ? (
        <SettingsGroup
          variant="form"
          title={t("settings.providers.editor.connectionTitle")}
        >
          {planOptions.length > 0 && preset.plan && (
            <Field label={t("settings.providers.editor.plan")}>
              <SegmentedControl
                value={preset.plan}
                onValueChange={(plan) => {
                  const next = resolveBrandPreset(
                    preset.brand,
                    plan,
                    preset.region,
                    preferredRegion,
                  );
                  if (next) controller.switchPreset(next);
                }}
                options={planOptions.map((plan) => ({
                  value: plan,
                  label: t(`settings.providers.plans.${preset.brand}.${plan}`),
                }))}
                label={t("settings.providers.editor.plan")}
                className="w-fit"
              />
            </Field>
          )}
          {regionOptions.length > 0 && preset.region && (
            <Field label={t("settings.providers.editor.region")}>
              <SegmentedControl
                value={preset.region}
                onValueChange={(region) => {
                  const next = resolveBrandPreset(
                    preset.brand,
                    preset.plan,
                    region,
                    preferredRegion,
                  );
                  if (next) controller.switchPreset(next);
                }}
                options={regionOptions.map((region) => ({
                  value: region,
                  label: t(`settings.providers.regions.${region}`),
                }))}
                label={t("settings.providers.editor.region")}
                className="w-fit"
              />
            </Field>
          )}
          <Field label={t("settings.providers.editor.requestUrl")}>
            <div className="grid gap-1">
              {editor.endpoints.map((endpoint) => {
                const preview = previewEndpointUrl(
                  endpoint.api,
                  endpoint.baseUrl,
                );
                if (!preview) return null;
                return (
                  <div
                    key={endpoint.api}
                    className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs"
                  >
                    {editor.endpoints.length > 1 && (
                      <span className="shrink-0 text-muted-foreground">
                        {PROTOCOL_LABELS[endpoint.api]}
                      </span>
                    )}
                    <code className="break-all font-mono text-foreground select-all">
                      {preview}
                    </code>
                  </div>
                );
              })}
            </div>
          </Field>
          {apiKeyField}
        </SettingsGroup>
      ) : (
        <SettingsGroup
          variant="form"
          title={t("settings.providers.editor.connectionTitle")}
        >
          {/* 本机服务只有一个地址，预填默认端口；自定义服务每种协议一个地址 */}
          {preset ? (
            <Field
              label={t("settings.providers.editor.apiBaseUrl")}
              hint={t("settings.providers.editor.apiBaseUrlLocalHint", {
                name: presetName,
              })}
            >
              {(id) => (
                <>
                  <Input
                    id={id}
                    value={editor.endpoints[0]?.baseUrl ?? ""}
                    onChange={(event) =>
                      controller.update({
                        endpoints: [
                          { api: preset.endpoints[0].api, baseUrl: event.target.value },
                        ],
                      })
                    }
                    placeholder={preset.endpoints[0].baseUrl}
                    autoComplete="off"
                  />
                  {localPreview && (
                    <p className="break-all font-mono text-xs text-muted-foreground select-all">
                      {t("settings.providers.editor.requestUrlInline", {
                        url: localPreview,
                      })}
                    </p>
                  )}
                </>
              )}
            </Field>
          ) : (
            <EndpointsField
              endpoints={editor.endpoints}
              onChange={(endpoints) => controller.update({ endpoints })}
            />
          )}
          {apiKeyField}
          {/* 本机服务（Ollama、LM Studio）只露出地址与 Key，名称与协议随预设；自定义服务的名称与请求头留空也能用，收进高级选项 */}
          {!preset && (
            <Button
              variant="ghost"
              size="sm"
              className="w-fit"
              aria-expanded={advanced}
              onClick={() => setAdvanced(!advanced)}
            >
              {advanced ? <IconChevronDown /> : <IconChevronRight />}
              {t("settings.providers.editor.advanced")}
            </Button>
          )}
          {!preset && advanced && (
            <>
              <Field
                label={t("settings.providers.editor.name")}
                hint={t("settings.providers.editor.nameHint")}
              >
                {(id) => (
                  <Input
                    id={id}
                    value={editor.name}
                    onChange={(event) =>
                      controller.update({ name: event.target.value })
                    }
                    placeholder={
                      host || t("settings.providers.editor.namePlaceholder")
                    }
                    autoComplete="off"
                  />
                )}
              </Field>
              <HeadersField
                rows={editor.headers}
                onChange={(headers) => controller.update({ headers })}
              />
            </>
          )}
        </SettingsGroup>
      )}
      <SettingsGroup
        variant="form"
        title={t("settings.providers.editor.models")}
        // 没有模型时由卡片里的空状态说怎么做，分组说明不再重复一遍
        description={
          editor.models.length
            ? state.catalogLoaded && state.catalog.length > 0
              ? t("settings.providers.discovery.selectionSummaryWithCatalog", {
                  selected: editor.models.filter((model) => model.selected)
                    .length,
                  total: editor.models.length,
                  available: state.catalog.length,
                })
              : t("settings.providers.discovery.selectionSummary", {
                  selected: editor.models.filter((model) => model.selected)
                    .length,
                  total: editor.models.length,
                })
            : undefined
        }
        action={
          <>
            <Button
              variant={hasModels ? "outline" : "ghost"}
              size="lg"
              disabled={state.detectingMagpie || invalidPort}
              onClick={() => setPickerOpen(true)}
            >
              <IconPlus />
              {t("settings.providers.editor.addModel")}
            </Button>
            <Button
              variant={hasModels ? "ghost" : "outline"}
              size="lg"
              disabled={state.connection === "checking" || state.detectingMagpie || invalidPort}
              onClick={() => {
                void controller.discover().then((outcome) => {
                  if (outcome === "pick") setPickerOpen(true);
                });
              }}
            >
              {state.connection === "checking" ? <Spinner /> : <IconRefresh />}
              {t(
                editor.id || editor.models.length || state.catalogLoaded
                  ? "settings.providers.discovery.refresh"
                  : "settings.providers.discovery.validate",
              )}
            </Button>
          </>
        }
      >
        {/* 计数只描述最近一次成功的发现；改了地址、Key 或协议后连接回到 unknown，旧计数不再显示 */}
        {state.connection === "connected" && state.removed > 0 && (
          <div className="flex flex-wrap gap-2">
            <Badge tone="warning">
              {t("settings.providers.discovery.removedCount", {
                count: state.removed,
              })}
            </Badge>
          </div>
        )}
        {editor.models.length > 6 && (
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              variant="surface"
              size="md"
              containerClassName="min-w-56 flex-1"
              value={query}
              onValueChange={setQuery}
              aria-label={t("settings.providers.discovery.search")}
              placeholder={t("settings.providers.discovery.search")}
              clearLabel={t("common.clear")}
              autoComplete="off"
            />
            {[true, false].map((value) => (
              <Button
                key={String(value)}
                variant="ghost"
                size="lg"
                onClick={() =>
                  controller.update({
                    models: editor.models.map((model) =>
                      visible.includes(model)
                        ? { ...model, selected: value }
                        : model,
                    ),
                  })
                }
              >
                {t(
                  value
                    ? "settings.providers.discovery.selectVisible"
                    : "settings.providers.discovery.clearVisible",
                )}
              </Button>
            ))}
          </div>
        )}
        {!editor.models.length ? (
          <div className="rounded-surface-inner border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">
            <p>
              {state.catalogLoaded && state.catalog.length > 0
                ? t("settings.providers.discovery.emptyCatalogReady", {
                    count: state.catalog.length,
                  })
                : t(isMagpie ? "settings.providers.magpie.choose" : "settings.providers.discovery.emptyCustom")}
            </p>
            {state.catalogLoaded && state.catalog.length > 0 && (
              <Button
                variant="outline"
                size="lg"
                className="mt-3"
                onClick={() => setPickerOpen(true)}
              >
                <IconPlus />
                {t("settings.providers.editor.addModel")}
              </Button>
            )}
          </div>
        ) : !visible.length ? (
          <p className="py-4 text-center text-xs text-muted-foreground">
            {t("settings.providers.discovery.noMatches")}
          </p>
        ) : (
          <div className="divide-y divide-border border-t border-border">
            {visible.map((model) => (
              <div
                key={model.uid}
                className={cn("py-3", model.change === "removed" && "bg-warning/5")}
              >
                <div className="flex items-center gap-3">
                  <Checkbox
                    checked={model.selected}
                    onCheckedChange={(selected) =>
                      updateModel(model.uid, { selected })
                    }
                    aria-label={t(
                      model.selected
                        ? "settings.providers.discovery.unselectModel"
                        : "settings.providers.discovery.selectModel",
                      { name: model.name || model.id },
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* 手工新增的模型两个字段都可能为空，此时给出占位而不是留白 */}
                      <span
                        className={cn(
                          "truncate text-sm font-medium",
                          !model.name && !model.id && "text-muted-foreground italic",
                        )}
                      >
                        {model.name ||
                          model.id ||
                          t("settings.providers.editor.untitledModel")}
                      </span>
                      {model.change && (
                        <Badge tone={model.change === "added" ? "success" : "warning"}>
                          {t(`settings.providers.discovery.${model.change}`)}
                        </Badge>
                      )}
                      {multiProtocol && model.api !== primary && (
                        <Badge>{PROTOCOL_LABELS[model.api]}</Badge>
                      )}
                    </div>
                    {model.id && model.name && model.name !== model.id && (
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {model.id}
                      </div>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t(
                      model.expanded
                        ? "settings.providers.editor.collapseModel"
                        : "settings.providers.editor.expandModel",
                    )}
                    onClick={() =>
                      updateModel(model.uid, { expanded: !model.expanded })
                    }
                  >
                    <IconAdjustmentsHorizontal />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("settings.providers.editor.removeModel")}
                    onClick={() => controller.removeModel(model.uid)}
                  >
                    <IconTrash />
                  </Button>
                </div>
                {/* 四个字段都带标签：只靠 placeholder 的话，填过之后就看不出这一格是什么了 */}
                {model.expanded && (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    <Field
                      compact
                      label={t("settings.providers.editor.modelIdHeader")}
                      hint={t("settings.providers.editor.modelIdHint")}
                    >
                      {(id) => (
                        <Input
                          id={id}
                          value={model.id}
                          placeholder="gpt-5.6"
                          autoComplete="off"
                          autoFocus={!model.id}
                          onChange={(event) =>
                            controller.patchModel(model.uid, (item) =>
                              renameModel(item, event.target.value, editor.endpoints),
                            )
                          }
                        />
                      )}
                    </Field>
                    <Field
                      compact
                      label={t("settings.providers.editor.modelNameHeader")}
                      hint={t("settings.providers.editor.modelNameHint")}
                    >
                      {(id) => (
                        <Input
                          id={id}
                          value={model.name}
                          placeholder={model.id || "GPT 5.6"}
                          autoComplete="off"
                          onChange={(event) =>
                            updateModel(model.uid, { name: event.target.value })
                          }
                        />
                      )}
                    </Field>
                    {TOKEN_FIELDS.map((token) => {
                      const defaultValue = formatProviderTokens(token.fallback);
                      return (
                        <Field
                          key={token.field}
                          compact
                          label={t(`settings.providers.editor.${token.label}`)}
                          hint={t(`settings.providers.editor.${token.hint}`, { defaultValue })}
                        >
                          {(id) => (
                            <Input
                              id={id}
                              value={model[token.field]}
                              placeholder={t(`settings.providers.editor.${token.placeholder}`, { defaultValue })}
                              autoComplete="off"
                              onChange={(event) =>
                                updateModel(model.uid, { [token.field]: event.target.value })
                              }
                              onBlur={() => {
                                const parsed = parseProviderTokens(model[token.field]);
                                if (parsed)
                                  updateModel(model.uid, {
                                    [token.field]: formatProviderTokens(parsed),
                                  });
                              }}
                            />
                          )}
                        </Field>
                      );
                    })}
                    {multiProtocol && (
                      <Field
                        compact
                        className="sm:col-span-2"
                        label={t("settings.providers.editor.modelProtocolLabel")}
                        hint={t(
                          isMagpie
                            ? "settings.providers.magpie.protocolHint"
                            : "settings.providers.editor.modelProtocolHint",
                        )}
                      >
                        {(id) => (
                          <Select
                            id={id}
                            value={model.api}
                            onValueChange={(value) => {
                              const api = protocolOf(value);
                              if (api) updateModel(model.uid, { api });
                            }}
                            options={protocols.map((value) => ({
                              value,
                              label: PROTOCOL_LABELS[value],
                            }))}
                          />
                        )}
                      </Field>
                    )}
                    {/* 能力开关各占满一行：与上面四格不是同一类输入 */}
                    {(["images", "reasoning"] as const).map((flag) => (
                      <div
                        key={flag}
                        className="flex items-start justify-between gap-3 sm:col-span-2"
                      >
                        <div className="grid gap-1.5">
                          <label
                            htmlFor={`model-${flag}-${model.uid}`}
                            className="text-xs font-medium text-muted-foreground"
                          >
                            {t(`settings.providers.editor.${flag}Label`)}
                          </label>
                          <p className="text-xs text-muted-foreground">
                            {t(`settings.providers.editor.${flag}Hint`)}
                          </p>
                        </div>
                        <Switch
                          id={`model-${flag}-${model.uid}`}
                          checked={model[flag]}
                          onCheckedChange={(value) =>
                            updateModel(model.uid, { [flag]: value })
                          }
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </SettingsGroup>
      <AddModelDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onAddManual={handleAddManual}
        multiProtocol={multiProtocol}
        primaryProtocol={primary}
      />
    </SettingsPage>
  );
}

/** 弹窗目录单页最多渲染条数；避免 OpenRouter 300+ 模型一次全量挂载导致搜索掉帧。 */
const CATALOG_PAGE_SIZE = 80;

type CatalogFilter = "all" | "unadded" | "added";

/** 弹窗列表里整行按钮共用的外观。 */
const PICKER_ROW =
  "focus-ring flex w-full items-center px-3.5 py-2.5 transition-colors hover:bg-muted/50";

/**
 * 「添加模型」弹窗：自动拉取并复用当前连接配置下的服务商远端模型目录，支持多关键词即时搜索、
 * 按已添加/未添加筛选与一键勾选；远端目录不可用或搜不到自定义/别名 ID 时可直接手动添加。
 * 内容在弹窗关闭时卸载，搜索词、筛选与分页随之重置。
 */
function AddModelDialog({
  open,
  onOpenChange,
  onAddManual,
  multiProtocol,
  primaryProtocol,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onAddManual(initialId?: string): void;
  multiProtocol: boolean;
  primaryProtocol?: ProviderProtocol;
}) {
  const { t } = useCoreMessages();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="gap-3">
        <DialogHeader>
          <DialogTitle>{t("settings.providers.picker.title")}</DialogTitle>
          <DialogDescription>
            {t("settings.providers.picker.description")}
          </DialogDescription>
        </DialogHeader>
        <AddModelPicker
          onAddManual={onAddManual}
          onDone={() => onOpenChange(false)}
          multiProtocol={multiProtocol}
          primaryProtocol={primaryProtocol}
        />
      </DialogContent>
    </Dialog>
  );
}

function AddModelPicker({
  onAddManual,
  onDone,
  multiProtocol,
  primaryProtocol,
}: {
  onAddManual(initialId?: string): void;
  onDone(): void;
  multiProtocol: boolean;
  primaryProtocol?: ProviderProtocol;
}) {
  const app = useApplication(),
    controller = app.modelsSettings!,
    state = useStore(controller.store),
    editor = state.editor!,
    { t } = useCoreMessages();
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState<CatalogFilter>("all"),
    [displayLimit, setDisplayLimit] = useState(CATALOG_PAGE_SIZE);

  useEffect(() => {
    void controller.fetchCatalog({ silent: true });
  }, [controller]);

  const selectedIds = new Set(
    editor.models
      .filter((item) => item.selected && item.id.trim())
      .map((item) => item.id.trim()),
  );
  // 手动添加的判重一律按小写比较：目录 id 与已勾选 id 同一种规则。
  const knownIdsLower = new Set([
    ...state.catalog.map((item) => item.id.toLowerCase()),
    ...Array.from(selectedIds, (id) => id.toLowerCase()),
  ]);
  const isLoading = state.connection === "checking";
  const trimmedQuery = query.trim();
  const ranked = filterCatalogModels(
    state.catalog,
    trimmedQuery,
    editor.preset?.featuredModels,
  );
  const filtered = ranked.filter((item) =>
    filter === "added"
      ? selectedIds.has(item.id)
      : filter === "unadded"
        ? !selectedIds.has(item.id)
        : true,
  );
  const addedInCatalog = state.catalog.filter((item) =>
    selectedIds.has(item.id),
  ).length;
  const canQuickAddManual =
    trimmedQuery.length > 0 && !knownIdsLower.has(trimmedQuery.toLowerCase());
  const rendered = filtered.slice(0, displayLimit);
  const remaining = filtered.length - rendered.length;

  return (
    <>
        <div className="flex items-center gap-2">
          <SearchInput
            variant="surface"
            size="md"
            autoFocus
            containerClassName="flex-1"
            value={query}
            onValueChange={(value) => {
              setQuery(value);
              setDisplayLimit(CATALOG_PAGE_SIZE);
            }}
            aria-label={t("settings.providers.picker.searchPlaceholder")}
            placeholder={t("settings.providers.picker.searchPlaceholder")}
            clearLabel={t("common.clear")}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                canQuickAddManual &&
                filtered.length === 0
              ) {
                event.preventDefault();
                onAddManual(trimmedQuery);
              }
            }}
          />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="icon-lg"
                disabled={isLoading}
                aria-label={t("settings.providers.picker.refresh")}
                onClick={() => {
                  void controller.fetchCatalog({ force: true, silent: true });
                }}
              >
                {isLoading ? <Spinner /> : <IconRefresh />}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              {t("settings.providers.picker.refresh")}
            </TooltipContent>
          </Tooltip>
        </div>

        {state.catalog.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {trimmedQuery
                ? t("settings.providers.picker.matchSummary", {
                    matched: filtered.length,
                    total: state.catalog.length,
                  })
                : t("settings.providers.picker.summary", {
                    total: state.catalog.length,
                    added: addedInCatalog,
                  })}
            </span>
            <SegmentedControl
              size="sm"
              value={filter}
              onValueChange={(value) => {
                setFilter(value);
                setDisplayLimit(CATALOG_PAGE_SIZE);
              }}
              label={t("settings.providers.picker.filterLabel")}
              options={[
                { value: "all", label: t("settings.providers.picker.filterAll") },
                {
                  value: "unadded",
                  label: t("settings.providers.picker.filterUnadded"),
                },
                {
                  value: "added",
                  label: t("settings.providers.picker.filterAdded"),
                },
              ]}
            />
          </div>
        )}

        {state.catalogError && state.catalog.length > 0 && (
          <Notice tone="danger" title={state.catalogError} />
        )}

        {isLoading && !state.catalog.length ? (
          <div className="feature-modal-list flex flex-col items-center justify-center gap-2 px-5 py-10 text-center">
            <Spinner size="md" className="text-muted-foreground" />
            <p className="text-xs text-muted-foreground">
              {t("settings.providers.picker.loading")}
            </p>
          </div>
        ) : state.catalogError && !state.catalog.length ? (
          <div className="feature-modal-list flex flex-col items-center justify-center gap-3 px-5 py-8 text-center">
            <IconAlertCircle className="size-5 text-muted-foreground" />
            <div className="grid gap-1">
              <p role="alert" className="text-xs text-foreground">
                {state.catalogError}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("settings.providers.picker.errorManualHint")}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                variant="outline"
                size="lg"
                onClick={() => {
                  void controller.fetchCatalog({ force: true, silent: true });
                }}
              >
                <IconRefresh />
                {t("common.retry")}
              </Button>
              <Button size="lg" onClick={() => onAddManual(trimmedQuery)}>
                <IconPlus />
                {trimmedQuery
                  ? t("settings.providers.picker.addCustomId", {
                      id: trimmedQuery,
                    })
                  : t("settings.providers.picker.addManual")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="feature-modal-list max-h-[min(52dvh,380px)]">
            {rendered.length > 0 || canQuickAddManual ? (
              <div
                role="group"
                aria-label={t("settings.providers.picker.listLabel")}
              >
                {rendered.map((item) => {
                  const selected = selectedIds.has(item.id);
                  // 与勾选时一致，优先采用网关声明的原生协议，避免按路由组名称误标。
                  const itemProtocol = item.api ?? defaultModelProtocol(item.id, editor.endpoints);
                  const contextLabel = formatProviderTokens(item.contextWindow);
                  return (
                    <label
                      key={item.id}
                      className={cn(PICKER_ROW, "gap-3 text-left")}
                    >
                      <Checkbox
                        checked={selected}
                        onCheckedChange={() => controller.toggleCatalogModel(item)}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {item.name || item.id}
                          </span>
                          {multiProtocol && itemProtocol !== primaryProtocol && (
                            <Badge>{PROTOCOL_LABELS[itemProtocol]}</Badge>
                          )}
                        </span>
                        {item.name && item.name !== item.id && (
                          <span className="block truncate font-mono text-xs text-muted-foreground">
                            {item.id}
                          </span>
                        )}
                      </span>
                      {contextLabel && (
                        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                          {contextLabel}
                        </span>
                      )}
                    </label>
                  );
                })}
                {remaining > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDisplayLimit((limit) => limit + CATALOG_PAGE_SIZE)
                    }
                    className={cn(
                      PICKER_ROW,
                      "justify-center text-xs font-medium text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t("settings.providers.picker.showMore", {
                      count: remaining,
                    })}
                  </button>
                )}
                {canQuickAddManual && (
                  <button
                    type="button"
                    onClick={() => onAddManual(trimmedQuery)}
                    className={cn(
                      PICKER_ROW,
                      "gap-2.5 text-left text-sm font-medium text-primary",
                    )}
                  >
                    <IconPlus className="size-4 shrink-0" />
                    <span className="min-w-0 truncate">
                      {t("settings.providers.picker.addCustomId", {
                        id: trimmedQuery,
                      })}
                    </span>
                  </button>
                )}
              </div>
            ) : (
              <p className="px-4 py-8 text-center text-xs text-muted-foreground">
                {trimmedQuery
                  ? t("settings.providers.discovery.noMatches")
                  : filter === "added"
                    ? t("settings.providers.picker.emptyFilterAdded")
                    : filter === "unadded"
                      ? t("settings.providers.picker.emptyFilterUnadded")
                      : t("settings.providers.discovery.noMatches")}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button
            variant="ghost"
            size="lg"
            onClick={() => onAddManual(trimmedQuery)}
          >
            <IconPlus />
            {t("settings.providers.picker.addManual")}
          </Button>
          <Button size="lg" onClick={onDone}>
            {t("settings.providers.picker.done")}
          </Button>
        </div>
    </>
  );
}

/**
 * 表单字段：标签 + 控件 + 说明。children 为函数时收到控件要用的 id，标签用 htmlFor 指向它；
 * 控件不止一个（地址、请求头列表）或不是输入框（分段切换）时直接传节点，标签只作文字。
 * compact 用于展开区里的次级字段。
 */
function Field({
  label,
  hint,
  aside,
  compact,
  className,
  children,
}: {
  label: string;
  hint?: string;
  /** 标签行右侧的附带操作（如去服务商那里创建 Key）。 */
  aside?: ReactNode;
  compact?: boolean;
  className?: string;
  children: ReactNode | ((id: string) => ReactNode);
}) {
  const id = useId();
  const labelClass = compact
    ? "text-xs font-medium text-muted-foreground"
    : "text-sm font-medium leading-none";
  return (
    <div className={cn("grid gap-1.5", className)}>
      <div className="flex items-center justify-between gap-3">
        {typeof children === "function" ? (
          <label htmlFor={id} className={labelClass}>
            {label}
          </label>
        ) : (
          <span className={labelClass}>{label}</span>
        )}
        {aside}
      </div>
      {typeof children === "function" ? children(id) : children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/**
 * 接口地址：每行一种协议与它的地址，至少一行，第一行用来获取模型。每种协议最多一行，所以协议下拉只列这一行的与还没用上
 * 的协议，四种都用上了就不能再加。只剩一行时删除按钮隐去但保留位置，输入框不随行数左右跳。
 */
function EndpointsField({
  endpoints,
  onChange,
}: {
  endpoints: ProviderEndpoint[];
  onChange(endpoints: ProviderEndpoint[]): void;
}) {
  const { t } = useCoreMessages();
  const unused = PROTOCOLS.filter(
    (api) => !endpoints.some((endpoint) => endpoint.api === api),
  );
  const change = (index: number, patch: Partial<ProviderEndpoint>) =>
    onChange(
      endpoints.map((endpoint, i) =>
        i === index ? { ...endpoint, ...patch } : endpoint,
      ),
    );
  return (
    <Field
      label={t("settings.providers.editor.endpoints")}
      hint={t(
        endpoints.length > 1
          ? "settings.providers.editor.endpointsListHint"
          : "settings.providers.editor.endpointsHint",
      )}
      aside={
        unused.length > 0 && (
          <Button
            variant="ghost"
            size="lg"
            onClick={() =>
              onChange([...endpoints, { api: unused[0], baseUrl: "" }])
            }
          >
            <IconPlus />
            {t("settings.providers.editor.addEndpoint")}
          </Button>
        )
      }
    >
      <div className="grid gap-2">
        {endpoints.map((endpoint, index) => {
          const preview = previewEndpointUrl(endpoint.api, endpoint.baseUrl);
          return (
            <div key={index} className="grid gap-1">
              <div className="flex items-center gap-2">
                <Select
                  className="w-48 shrink-0"
                  value={endpoint.api}
                  onValueChange={(value) => {
                    const api = protocolOf(value);
                    if (api) change(index, { api });
                  }}
                  aria-label={t("settings.providers.editor.endpointProtocol", {
                    index: index + 1,
                  })}
                  options={PROTOCOLS.filter(
                    (api) => api === endpoint.api || unused.includes(api),
                  ).map((value) => ({ value, label: PROTOCOL_LABELS[value] }))}
                />
                <Input
                  className="flex-1"
                  value={endpoint.baseUrl}
                  onChange={(event) =>
                    change(index, { baseUrl: event.target.value })
                  }
                  aria-label={t("settings.providers.editor.endpointUrl", {
                    index: index + 1,
                  })}
                  placeholder={ENDPOINT_PLACEHOLDERS[endpoint.api]}
                  autoComplete="off"
                />
                <Button
                  variant="ghost"
                  size="icon-lg"
                  className={cn(endpoints.length === 1 && "invisible")}
                  disabled={endpoints.length === 1}
                  aria-label={t("settings.providers.editor.removeEndpoint", {
                    index: index + 1,
                  })}
                  onClick={() =>
                    onChange(endpoints.filter((_, i) => i !== index))
                  }
                >
                  <IconTrash />
                </Button>
              </div>
              {preview && (
                <p className="break-all font-mono text-xs text-muted-foreground select-all">
                  {t("settings.providers.editor.requestUrlInline", {
                    url: preview,
                  })}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </Field>
  );
}

/** 自定义请求头：每行一个名字与值，空名字的行保存时不算。值原样存在配置文件里，所以说明里提醒不要放密钥。 */
function HeadersField({
  rows,
  onChange,
}: {
  rows: ProviderHeaderRow[];
  onChange(rows: ProviderHeaderRow[]): void;
}) {
  const { t } = useCoreMessages();
  const change = (index: number, patch: Partial<ProviderHeaderRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <Field
      label={t("settings.providers.editor.headers")}
      hint={t("settings.providers.editor.headersHint")}
      aside={
        <Button
          variant="ghost"
          size="lg"
          onClick={() => onChange([...rows, { key: "", value: "" }])}
        >
          <IconPlus />
          {t("settings.providers.editor.addHeader")}
        </Button>
      }
    >
      {rows.length > 0 && (
        <div className="grid gap-2">
          {rows.map((row, index) => (
            <div key={index} className="flex items-center gap-2">
              <Input
                className="flex-1"
                value={row.key}
                onChange={(event) => change(index, { key: event.target.value })}
                aria-label={t("settings.providers.editor.headerName", {
                  index: index + 1,
                })}
                placeholder="X-Header"
                autoComplete="off"
              />
              <Input
                className="flex-1"
                value={row.value}
                onChange={(event) =>
                  change(index, { value: event.target.value })
                }
                aria-label={t("settings.providers.editor.headerValue", {
                  index: index + 1,
                })}
                autoComplete="off"
              />
              <Button
                variant="ghost"
                size="icon-lg"
                aria-label={t("settings.providers.editor.removeHeader", {
                  index: index + 1,
                })}
                onClick={() => onChange(rows.filter((_, i) => i !== index))}
              >
                <IconTrash />
              </Button>
            </div>
          ))}
        </div>
      )}
    </Field>
  );
}
