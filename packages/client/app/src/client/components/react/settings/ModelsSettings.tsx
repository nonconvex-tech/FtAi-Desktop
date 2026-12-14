import { useEffect, useState, type ReactNode } from "react";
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
  IconLoader2,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconRoute,
  IconSearch,
  IconServerCog,
  IconTrash,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useShell } from "@/composables/react/useShell";
import { cn } from "@/lib/utils";
import { useManagedModelExtension } from "@/lib/managed-provider-registry";
import {
  PROVIDER_BRANDS,
  PROVIDER_CATALOG_GROUPS,
  brandPlanOptions,
  brandRegionOptions,
  defaultBrandPreset,
  findProviderPreset,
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
import { Button } from "../ui/Button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import { Input } from "../ui/Input";
import { SearchInput } from "../ui/SearchInput";
import { SegmentedControl } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";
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

export function ModelsSettings() {
  const app = useApplication(),
    models = app.modelsSettings!,
    shell = useShell(),
    state = useStore(models.store),
    identity = useStore(app.identity),
    messages = useCoreMessages(),
    { t } = messages,
    detail = useStore(shell.store, (state) => state.settingsDetail),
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
    else if (detail && !managedDetail) models.edit(detail);
    else models.edit(null);
    return () => models.edit(null);
  }, [models, detail, managedDetail]);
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
      parseNewProviderDetail(detail) === undefined &&
      !identity.customProviders.some((provider) => provider.id === detail)
    )
      shell.setSettingsDetail(null);
  }, [state.loaded, detail, managedDetail, identity.customProviders, shell]);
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
      .map((provider) => findProviderPreset(provider.endpoints)?.id)
      .filter((id): id is ProviderPreset["id"] => id !== undefined),
  );
  const preferredRegion: ProviderRegion =
    messages.locale() === "zh-CN" ? "cn" : "global";
  return (
    <SettingsPage
      title={t("settings.providers.title")}
      description={t("settings.providers.description")}
    >
      {state.error && (
        <p role="alert" className="px-1 text-xs text-destructive">
          {t("settings.providers.errors.listFailed", { detail: state.error })}
        </p>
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
      {identity.customProviders.length > 0 && (
        <SettingsGroup title={t("settings.providers.listTitle")}>
          {identity.customProviders.map((provider) => {
            const preset = findProviderPreset(provider.endpoints),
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
                    <span className="shrink-0 rounded-full bg-warning/10 px-2 py-0.5 text-2xs font-medium text-warning">
                      {t("settings.providers.apiKeyMissing")}
                    </span>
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
                      size="sm"
                      className="h-8 gap-2 px-3"
                      onClick={() => shell.setSettingsDetail(provider.id)}
                    >
                      <IconPencil className="size-4" />
                      {t("common.edit")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="group h-8 gap-2 px-3"
                      disabled={state.deleting === provider.id}
                      onClick={() => {
                        void models.remove(provider.id);
                      }}
                    >
                      <IconTrash className="size-4 group-hover:text-destructive" />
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
              <button
                key={brand.id}
                type="button"
                className="settings-model-tile"
                onClick={() =>
                  shell.setSettingsDetail(
                    newProviderDetail(
                      defaultBrandPreset(brand, preferredRegion, connected),
                    ),
                  )
                }
              >
                <span
                  className="settings-row-icon settings-model-tile-icon"
                  aria-hidden="true"
                >
                  <ProviderIcon preset={brand} />
                </span>
                <span className="settings-model-tile-copy">
                  <span className="settings-row-title block text-sm font-medium">
                    {t(`settings.providers.brands.${brand.id}.name`)}
                  </span>
                  <span className="settings-model-tile-desc block">
                    {t(`settings.providers.brands.${brand.id}.description`)}
                  </span>
                </span>
                <IconChevronRight
                  aria-hidden="true"
                  className="settings-model-tile-chevron size-4"
                />
              </button>
            ))}
            {includeCustom && (
              <button
                type="button"
                className="settings-model-tile"
                onClick={() => shell.setSettingsDetail(newProviderDetail(null))}
              >
                <span
                  className="settings-row-icon settings-model-tile-icon"
                  aria-hidden="true"
                >
                  <ProviderIcon preset={null} />
                </span>
                <span className="settings-model-tile-copy">
                  <span className="settings-row-title block text-sm font-medium">
                    {t("settings.providers.catalog.customTitle")}
                  </span>
                  <span className="settings-model-tile-desc block">
                    {t("settings.providers.catalog.customDescription")}
                  </span>
                </span>
                <IconChevronRight
                  aria-hidden="true"
                  className="settings-model-tile-chevron size-4"
                />
              </button>
            )}
          </SettingsGroup>
        );
      })}
    </SettingsPage>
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
  const localEndpoint = preset?.local ? editor.endpoints[0] : undefined;
  const localPreview = localEndpoint
    ? previewEndpointUrl(localEndpoint.api, localEndpoint.baseUrl)
    : null;
  // 服务有几个协议时每个模型要选走哪个；只有一个时不露出。行上只标不走第一个协议的，几百个模型时不满屏都是标记
  const protocols = editor.endpoints.length > 1 ? editor.endpoints.map((endpoint) => endpoint.api) : [],
    primary = editor.endpoints[0]?.api;
  function updateModel(uid: string, patch: Partial<ProviderDraftModel>) {
    controller.update({
      models: editor.models.map((model) =>
        model.uid === uid ? { ...model, ...patch } : model,
      ),
    });
  }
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
            className="h-auto gap-1 p-0 text-xs"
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
            <IconExternalLink className="!size-3.5" />
          </Button>
        )
      }
    >
      <div className="relative">
        <Input
          type={showKey ? "text" : "password"}
          value={editor.apiKey}
          onChange={(event) =>
            controller.update({ apiKey: event.target.value })
          }
          aria-label={t("settings.providers.editor.apiKey")}
          placeholder={
            editor.hasKey
              ? "••••••"
              : t("settings.providers.editor.apiKeyPlaceholder")
          }
          className="pr-10"
          autoComplete="off"
          // 云端服务商的预设表单只有这一个要填的字段，进来就能直接粘贴
          autoFocus={!!preset && !preset.local && !editor.hasKey}
        />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className="absolute right-1.5 top-1/2 -translate-y-1/2"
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
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium ${state.connection === "connected" ? "bg-success/10 text-success" : state.connection === "error" ? "bg-destructive/10 text-destructive" : "bg-info/10 text-info"}`}
          >
            {state.connection === "checking" ? (
              <IconLoader2 className="size-3 animate-spin" />
            ) : state.connection === "connected" ? (
              <IconCircleCheck className="size-3" />
            ) : (
              <IconAlertCircle className="size-3" />
            )}
            {t(`settings.providers.connection.${state.connection}`)}
          </span>
        )
      }
      footer={
        <Button
          size="sm"
          disabled={state.saving}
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
          {state.saving ? (
            <IconLoader2 className="size-4 animate-spin" />
          ) : (
            <IconCheck className="size-4" />
          )}
          {t(
            state.saving
              ? "settings.providers.editor.saving"
              : "settings.providers.editor.save",
          )}
        </Button>
      }
    >
      {/* 云端服务商预设的地址与协议是定的，只要用户填 Key；多方案/多区域品牌在顶部切换变体，下方实时预览实际请求地址 */}
      {preset && !preset.local ? (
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
              <Input
                value={editor.endpoints[0]?.baseUrl ?? ""}
                onChange={(event) =>
                  controller.update({
                    endpoints: [
                      { api: preset.endpoints[0].api, baseUrl: event.target.value },
                    ],
                  })
                }
                aria-label={t("settings.providers.editor.apiBaseUrl")}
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
              size="2xs"
              className="-ml-2.5 w-fit text-muted-foreground"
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
                <Input
                  value={editor.name}
                  onChange={(event) =>
                    controller.update({ name: event.target.value })
                  }
                  aria-label={t("settings.providers.editor.name")}
                  placeholder={
                    host || t("settings.providers.editor.namePlaceholder")
                  }
                  autoComplete="off"
                />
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
              variant={
                editor.models.length ||
                (state.catalogLoaded && state.catalog.length > 0)
                  ? "outline"
                  : "ghost"
              }
              size="sm"
              className="gap-2"
              onClick={() => setPickerOpen(true)}
            >
              <IconPlus className="size-3.5" />
              {t("settings.providers.editor.addModel")}
            </Button>
            <Button
              variant={
                editor.models.length ||
                (state.catalogLoaded && state.catalog.length > 0)
                  ? "ghost"
                  : "outline"
              }
              size="sm"
              className="gap-2"
              disabled={state.connection === "checking"}
              onClick={() => {
                void controller.discover().then((outcome) => {
                  if (outcome === "pick") setPickerOpen(true);
                });
              }}
            >
              {state.connection === "checking" ? (
                <IconLoader2 className="size-4 animate-spin" />
              ) : (
                <IconRefresh className="size-4" />
              )}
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
        {state.connection === "connected" && (state.added > 0 || state.removed > 0) && (
          <div className="flex flex-wrap gap-2 text-xs">
            {state.added > 0 && (
              <span className="rounded-full bg-success/10 px-2 py-0.5 text-success">
                {t("settings.providers.discovery.addedCount", {
                  count: state.added,
                })}
              </span>
            )}
            {state.removed > 0 && (
              <span className="rounded-full bg-warning/10 px-2 py-0.5 text-warning">
                {t("settings.providers.discovery.removedCount", {
                  count: state.removed,
                })}
              </span>
            )}
          </div>
        )}
        {editor.models.length > 6 && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-56 flex-1">
              <IconSearch className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                aria-label={t("settings.providers.discovery.search")}
                placeholder={t("settings.providers.discovery.search")}
                className="pl-9"
                autoComplete="off"
              />
            </div>
            {[true, false].map((value) => (
              <Button
                key={String(value)}
                variant="ghost"
                size="sm"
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
                : t("settings.providers.discovery.emptyCustom")}
            </p>
            {state.catalogLoaded && state.catalog.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                className="mt-3 gap-1.5"
                onClick={() => setPickerOpen(true)}
              >
                <IconPlus className="size-3.5" />
                {t("settings.providers.editor.addModel")}
              </Button>
            )}
          </div>
        ) : !visible.length ? (
          <p className="py-4 text-center text-xs text-muted-foreground">
            {t("settings.providers.discovery.noMatches")}
          </p>
        ) : (
          <div className="-mx-1 divide-y divide-border border-t border-border">
            {visible.map((model) => (
              <div
                key={model.uid}
                className={`px-1 py-3 ${model.change === "removed" ? "bg-warning/5" : ""}`}
              >
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                            aria-pressed={model.selected}
                    onClick={() =>
                      updateModel(model.uid, { selected: !model.selected })
                    }
                    aria-label={t(
                      model.selected
                        ? "settings.providers.discovery.unselectModel"
                        : "settings.providers.discovery.selectModel",
                      { name: model.name || model.id },
                    )}
                    className={`soft-ring flex size-5 shrink-0 items-center justify-center rounded-md border focus-visible:soft-ring-active ${model.selected ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background"}`}
                  >
                    {model.selected && <IconCheck className="size-3.5" />}
                  </button>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* 手工新增的模型两个字段都可能为空，此时给出占位而不是留白 */}
                      <span
                        className={`truncate text-sm font-medium ${model.name || model.id ? "" : "text-muted-foreground italic"}`}
                      >
                        {model.name ||
                          model.id ||
                          t("settings.providers.editor.untitledModel")}
                      </span>
                      {model.change && (
                        <span
                          className={`rounded-full px-2 py-0.5 text-2xs font-medium ${model.change === "added" ? "bg-success/10 text-success" : "bg-warning/10 text-warning"}`}
                        >
                          {t(`settings.providers.discovery.${model.change}`)}
                        </span>
                      )}
                      {protocols.length > 0 && model.api !== primary && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                          {PROTOCOL_LABELS[model.api]}
                        </span>
                      )}
                    </div>
                    {model.id && model.name && (
                      <div className="truncate text-xs text-muted-foreground">
                        {model.id}
                      </div>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                            aria-label={t(
                      model.expanded
                        ? "settings.providers.editor.collapseModel"
                        : "settings.providers.editor.expandModel",
                    )}
                    onClick={() =>
                      updateModel(model.uid, { expanded: !model.expanded })
                    }
                  >
                    <IconAdjustmentsHorizontal className="size-4 text-muted-foreground" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                            aria-label={t("settings.providers.editor.removeModel")}
                    onClick={() =>
                      controller.update({
                        models: editor.models.filter(
                          (item) => item.uid !== model.uid,
                        ),
                      })
                    }
                  >
                    <IconTrash className="size-4 text-muted-foreground" />
                  </Button>
                </div>
                {/* 四个字段都带标签：只靠 placeholder 的话，填过之后就看不出这一格是什么了 */}
                {model.expanded && (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    {(
                      [
                        {
                          field: "id",
                          key: "modelIdHeader",
                          hint: t("settings.providers.editor.modelIdHint"),
                          placeholder: "gpt-5.6",
                        },
                        {
                          field: "name",
                          key: "modelNameHeader",
                          hint: t("settings.providers.editor.modelNameHint"),
                          placeholder: model.id || "GPT 5.6",
                        },
                        {
                          field: "maxTokens",
                          key: "maxTokensLabel",
                          hint: t("settings.providers.editor.maxTokensHint", {
                            defaultValue: formatProviderTokens(32768),
                          }),
                          placeholder: t(
                            "settings.providers.editor.maxTokensPlaceholder",
                            { defaultValue: formatProviderTokens(32768) },
                          ),
                        },
                        {
                          field: "contextWindow",
                          key: "contextLabel",
                          hint: t("settings.providers.editor.contextHint", {
                            defaultValue: formatProviderTokens(262144),
                          }),
                          placeholder: t(
                            "settings.providers.editor.contextPlaceholder",
                            { defaultValue: formatProviderTokens(262144) },
                          ),
                        },
                      ] as const
                    ).map((field) => (
                      <div key={field.field} className="grid gap-1.5">
                        <label
                          htmlFor={`model-${field.field}-${model.uid}`}
                          className="text-xs font-medium text-muted-foreground"
                        >
                          {t(`settings.providers.editor.${field.key}`)}
                        </label>
                        <Input
                          id={`model-${field.field}-${model.uid}`}
                          value={model[field.field]}
                          aria-label={t(
                            `settings.providers.editor.${field.key}`,
                          )}
                          placeholder={field.placeholder}
                          autoComplete="off"
                          autoFocus={field.field === "id" && !model.id}
                          onChange={(event) =>
                            field.field === "id"
                              ? controller.update({
                                  models: editor.models.map((item) =>
                                    item.uid === model.uid
                                      ? renameModel(item, event.target.value, editor.endpoints)
                                      : item,
                                  ),
                                })
                              : updateModel(model.uid, {
                                  [field.field]: event.target.value,
                                })
                          }
                          onBlur={() => {
                            if (
                              field.field === "maxTokens" ||
                              field.field === "contextWindow"
                            ) {
                              const parsed = parseProviderTokens(
                                model[field.field],
                              );
                              if (parsed)
                                updateModel(model.uid, {
                                  [field.field]: formatProviderTokens(parsed),
                                });
                            }
                          }}
                        />
                        <p className="text-xs text-muted-foreground/70">
                          {field.hint}
                        </p>
                      </div>
                    ))}
                    {protocols.length > 0 && (
                      <div className="grid gap-1.5 sm:col-span-2">
                        <label
                          htmlFor={`model-api-${model.uid}`}
                          className="text-xs font-medium text-muted-foreground"
                        >
                          {t("settings.providers.editor.modelProtocolLabel")}
                        </label>
                        <Select
                          id={`model-api-${model.uid}`}
                          value={model.api}
                          onValueChange={(value) =>
                            updateModel(model.uid, {
                              api: value as ProviderProtocol,
                            })
                          }
                          aria-label={t(
                            "settings.providers.editor.modelProtocolLabel",
                          )}
                          options={protocols.map((value) => ({
                            value,
                            label: PROTOCOL_LABELS[value],
                          }))}
                        />
                        <p className="text-xs text-muted-foreground/70">
                          {t("settings.providers.editor.modelProtocolHint")}
                        </p>
                      </div>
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
                          <p className="text-xs text-muted-foreground/70">
                            {t(`settings.providers.editor.${flag}Hint`)}
                          </p>
                        </div>
                        <Switch
                          id={`model-${flag}-${model.uid}`}
                          checked={model[flag]}
                          aria-label={t(`settings.providers.editor.${flag}Label`)}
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
        protocols={protocols}
        primaryProtocol={primary}
      />
    </SettingsPage>
  );
}

/** 弹窗目录单页最多渲染条数；避免 OpenRouter 300+ 模型一次全量挂载导致搜索掉帧。 */
const CATALOG_PAGE_SIZE = 80;

type CatalogFilter = "all" | "unadded" | "added";

/**
 * 「添加模型」弹窗：自动拉取并复用当前连接配置下的服务商远端模型目录，支持多关键词即时搜索、
 * 按已添加/未添加筛选与一键勾选；远端目录不可用或搜不到自定义/别名 ID 时可直接手动添加。
 */
function AddModelDialog({
  open,
  onOpenChange,
  onAddManual,
  protocols,
  primaryProtocol,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  onAddManual(initialId?: string): void;
  protocols: readonly ProviderProtocol[];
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
    if (!open) return;
    setQuery("");
    setFilter("all");
    setDisplayLimit(CATALOG_PAGE_SIZE);
    void controller.fetchCatalog({ silent: true });
  }, [open, controller]);

  const selectedIds = new Set(
    editor.models
      .filter((item) => item.selected && item.id.trim())
      .map((item) => item.id.trim()),
  );
  const catalogIdsLower = new Set(
    state.catalog.map((item) => item.id.toLowerCase()),
  );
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
    trimmedQuery.length > 0 &&
    !catalogIdsLower.has(trimmedQuery.toLowerCase()) &&
    !selectedIds.has(trimmedQuery);
  const rendered = filtered.slice(0, displayLimit);
  const remaining = filtered.length - rendered.length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl gap-3">
        <DialogHeader>
          <DialogTitle>{t("settings.providers.picker.title")}</DialogTitle>
          <DialogDescription>
            {t("settings.providers.picker.description")}
          </DialogDescription>
        </DialogHeader>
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
                size="icon-sm"
                className="size-9 shrink-0"
                disabled={isLoading}
                aria-label={t("settings.providers.picker.refresh")}
                onClick={() => {
                  void controller.fetchCatalog({ force: true, silent: true });
                }}
              >
                {isLoading ? (
                  <IconLoader2 className="size-4 animate-spin" />
                ) : (
                  <IconRefresh className="size-4" />
                )}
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
          <p role="alert" className="text-xs text-destructive">
            {state.catalogError}
          </p>
        )}

        {isLoading && !state.catalog.length ? (
          <div className="feature-modal-list flex flex-col items-center justify-center gap-2 px-5 py-10 text-center">
            <IconLoader2 className="size-5 animate-spin text-muted-foreground" />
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
                size="sm"
                onClick={() => {
                  void controller.fetchCatalog({ force: true, silent: true });
                }}
              >
                <IconRefresh className="size-3.5" />
                {t("common.retry")}
              </Button>
              <Button size="sm" onClick={() => onAddManual(trimmedQuery)}>
                <IconPlus className="size-3.5" />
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
                  const itemProtocol = defaultModelProtocol(
                    item.id,
                    editor.endpoints,
                  );
                  const contextLabel = formatProviderTokens(item.contextWindow);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-state={selected ? "checked" : "unchecked"}
                      aria-pressed={selected}
                      onClick={() => controller.toggleCatalogModel(item)}
                      className="group soft-ring flex w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:soft-ring-active"
                    >
                      <span
                        className="feature-modal-checkbox"
                        aria-hidden="true"
                      >
                        {selected && <IconCheck className="size-3" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-sm font-medium text-foreground">
                            {item.name || item.id}
                          </span>
                          {protocols.length > 0 &&
                            itemProtocol !== primaryProtocol && (
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                                {PROTOCOL_LABELS[itemProtocol]}
                              </span>
                            )}
                        </span>
                        {item.name && item.name !== item.id && (
                          <span className="block truncate font-mono text-xs text-muted-foreground">
                            {item.id}
                          </span>
                        )}
                      </span>
                      {contextLabel && (
                        <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground">
                          {contextLabel}
                        </span>
                      )}
                    </button>
                  );
                })}
                {remaining > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setDisplayLimit((limit) => limit + CATALOG_PAGE_SIZE)
                    }
                    className="soft-ring flex w-full items-center justify-center px-3.5 py-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:soft-ring-active"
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
                    className="soft-ring flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm font-medium text-primary transition-colors hover:bg-muted/50 focus-visible:soft-ring-active"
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
            size="sm"
            className="gap-1.5 text-muted-foreground hover:text-foreground"
            onClick={() => onAddManual(trimmedQuery)}
          >
            <IconPlus className="size-3.5" />
            {t("settings.providers.picker.addManual")}
          </Button>
          <Button size="sm" onClick={() => onOpenChange(false)}>
            {t("settings.providers.picker.done")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
function Field({
  label,
  hint,
  aside,
  children,
}: {
  label: string;
  hint?: string;
  /** 标签行右侧的附带操作（如去服务商那里创建 Key）。 */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-3">
        <label className="text-sm font-medium leading-none">{label}</label>
        {aside}
      </div>
      {children}
      {hint && <p className="text-xs text-muted-foreground/70">{hint}</p>}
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
            size="sm"
            className="gap-2"
            onClick={() =>
              onChange([...endpoints, { api: unused[0], baseUrl: "" }])
            }
          >
            <IconPlus className="size-3.5" />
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
                  onValueChange={(value) =>
                    change(index, { api: value as ProviderProtocol })
                  }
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
                  size="icon-sm"
                  className={cn(endpoints.length === 1 && "invisible")}
                  disabled={endpoints.length === 1}
                  aria-label={t("settings.providers.editor.removeEndpoint", {
                    index: index + 1,
                  })}
                  onClick={() =>
                    onChange(endpoints.filter((_, i) => i !== index))
                  }
                >
                  <IconTrash className="size-4 text-muted-foreground hover:text-destructive" />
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
          size="sm"
          className="gap-2"
          onClick={() => onChange([...rows, { key: "", value: "" }])}
        >
          <IconPlus className="size-3.5" />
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
                size="icon-sm"
                aria-label={t("settings.providers.editor.removeHeader", {
                  index: index + 1,
                })}
                onClick={() => onChange(rows.filter((_, i) => i !== index))}
              >
                <IconTrash className="size-4 text-muted-foreground hover:text-destructive" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </Field>
  );
}
