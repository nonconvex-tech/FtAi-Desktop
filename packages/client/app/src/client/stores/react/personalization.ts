import { createStore } from "zustand/vanilla";
import {
  PersonalizationError,
  type Personalization,
  type personalizationService,
  type UserInstructions,
} from "@/services/personalization.service";
import {
  AutoMemoryError,
  type autoMemoryService,
  type MemoryTarget,
} from "@/services/auto-memory.service";
import type {
  ConsolidationPreview,
  MemoryAccountInfo,
  MemoryContent,
  MemoryEntry,
  MemoryScope,
} from "@/types/host/memory";
import type { NoticeController } from "./notices";
import { logger } from "@/lib/logger";

/** 宿主没有设置文件时的取值，与 Rust 一侧 `Personalization::default()` 相同。 */
export const DEFAULT_PERSONALIZATION: Personalization = {
  baseStyle: "default",
  warmth: "default",
  enthusiasm: "default",
  headersAndLists: "default",
  emoji: "default",
  gitCommitAttribution: true,
};

export interface PersonalizationServices {
  personalization: typeof personalizationService;
  memory: Pick<typeof autoMemoryService, "list" | "read" | "remove" | "clear"> &
    Partial<
      Pick<
        typeof autoMemoryService,
        "accountInfo" | "previewConsolidation" | "applyConsolidation" | "cancelConsolidation"
      >
    >;
}

function normalizeTarget(target: MemoryTarget): { scope: MemoryScope; project: string | null } {
  if (typeof target === "string") return { scope: "project", project: target };
  if (target.scope === "account") return { scope: "account", project: null };
  return { scope: "project", project: target.project };
}

function targetKey(target: MemoryTarget): string {
  const normalized = normalizeTarget(target);
  return normalized.scope === "account" ? "account" : `project:${normalized.project ?? ""}`;
}

/**
 * 设置页「个性化」的状态：回复风格、个人说明与记忆管理（支持账号级全局记忆与各本机项目，含审阅式整理）。
 * 每类读取各有代次：页面切换范围、重复进入时旧请求迟到的结果不写进来；保存期间禁用控件，不排队。
 */
export function createPersonalization(
  services: PersonalizationServices,
  notices: NoticeController,
  t: (key: string, params?: Record<string, unknown>) => string,
) {
  const store = createStore(() => ({
    settings: null as Personalization | null,
    loading: false,
    /** 读取失败（含 personalization.json 写坏）：控件禁用，只给重试；不显示猜出来的默认值。 */
    loadFailed: false,
    saving: false,
    instructions: null as UserInstructions | null,
    instructionsLoading: false,
    instructionsSaving: false,
    /** 正在看的记忆作用域与项目文件夹；entries 为 null 表示还没读到。 */
    memoryScope: "account" as MemoryScope,
    memoryProject: null as string | null,
    memoryTargetKey: null as string | null,
    memoryAccountInfo: null as MemoryAccountInfo | null,
    memories: null as MemoryEntry[] | null,
    memoriesLoading: false,
    memoriesBusy: false,
    /** 手动整理的审阅预览与执行状态。 */
    consolidationPreview: null as ConsolidationPreview | null,
    consolidationTarget: null as MemoryTarget | null,
    consolidationLoading: false,
    consolidationApplying: false,
  }));
  let disposed = false,
    settingsRead = 0,
    instructionsRead = 0,
    memoriesRead = 0;
  function failure(error: unknown, key: string) {
    logger.warn("[react:personalization] request failed", error);
    const text =
      error instanceof PersonalizationError && error.code === "stateUnreadable"
        ? t("settings.personalization.errors.stateUnreadable", { detail: error.detail })
        : error instanceof PersonalizationError && error.code === "instructionsTooLong"
          ? t("settings.personalization.errors.instructionsTooLong", { max: Number(error.detail) })
          : error instanceof PersonalizationError && error.code === "instructionsNotFile"
            ? t("settings.personalization.errors.instructionsNotFile")
            : error instanceof AutoMemoryError && error.code === "noModel"
              ? t("settings.personalization.memory.consolidate.errors.noModel")
              : error instanceof AutoMemoryError && error.code === "stalePreview"
                ? t("settings.personalization.memory.consolidate.errors.stalePreview")
                : error instanceof AutoMemoryError && error.code === "previewNotFound"
                  ? t("settings.personalization.memory.consolidate.errors.previewNotFound")
                  : t(key);
    notices.showNotice("error", text, { page: true });
  }
  async function load() {
    if (disposed) return;
    const token = ++settingsRead;
    store.setState({ loading: true });
    try {
      const settings = await services.personalization.get();
      if (!disposed && token === settingsRead) store.setState({ settings, loadFailed: false });
    } catch (error) {
      if (!disposed && token === settingsRead) {
        if (error instanceof PersonalizationError && error.code === "stateUnreadable")
          store.setState({ settings: DEFAULT_PERSONALIZATION, loadFailed: false });
        else store.setState({ loadFailed: true });
        failure(error, "settings.personalization.errors.loadFailed");
      }
    } finally {
      if (!disposed && token === settingsRead) store.setState({ loading: false });
    }
  }
  /** 改一项：整份交给宿主保存，以宿主返回的为准；失败时界面仍是保存前的值。 */
  async function update(patch: Partial<Personalization>) {
    const current = store.getState().settings;
    if (disposed || !current || store.getState().saving) return false;
    ++settingsRead;
    store.setState({ saving: true });
    try {
      const settings = await services.personalization.set({ ...current, ...patch });
      if (!disposed) store.setState({ settings, loadFailed: false });
      return true;
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.errors.saveFailed");
      return false;
    } finally {
      if (!disposed) store.setState({ saving: false });
    }
  }
  async function loadInstructions() {
    if (disposed) return;
    const token = ++instructionsRead;
    store.setState({ instructionsLoading: true });
    try {
      const instructions = await services.personalization.instructions();
      if (!disposed && token === instructionsRead) store.setState({ instructions });
    } catch (error) {
      if (!disposed && token === instructionsRead) failure(error, "settings.personalization.errors.instructionsLoadFailed");
    } finally {
      if (!disposed && token === instructionsRead) store.setState({ instructionsLoading: false });
    }
  }
  async function saveInstructions(content: string) {
    if (disposed || store.getState().instructionsSaving) return false;
    ++instructionsRead;
    store.setState({ instructionsSaving: true });
    try {
      const instructions = await services.personalization.setInstructions(content);
      if (disposed) return false;
      store.setState({ instructions });
      notices.showNotice("success", t("settings.personalization.instructions.saved"), { page: true });
      return true;
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.errors.instructionsSaveFailed");
      return false;
    } finally {
      if (!disposed) store.setState({ instructionsSaving: false });
    }
  }
  async function loadAccountInfo() {
    if (disposed || !services.memory.accountInfo) return;
    try {
      const info = await services.memory.accountInfo();
      if (!disposed) store.setState({ memoryAccountInfo: info });
    } catch (error) {
      logger.warn("[react:personalization] reading memory account info failed", error);
    }
  }
  async function loadMemories(target: MemoryTarget) {
    if (disposed) return;
    const token = ++memoriesRead;
    const { scope, project } = normalizeTarget(target);
    const key = targetKey(target);
    const changed = store.getState().memoryTargetKey !== key;
    store.setState({
      memoryScope: scope,
      memoryProject: project,
      memoryTargetKey: key,
      memoriesLoading: true,
      ...(changed ? { memories: null } : {}),
    });
    try {
      const memories = await services.memory.list(target);
      if (!disposed && token === memoriesRead) store.setState({ memories });
    } catch (error) {
      if (!disposed && token === memoriesRead) failure(error, "settings.personalization.memory.errors.loadFailed");
    } finally {
      if (!disposed && token === memoriesRead) store.setState({ memoriesLoading: false });
    }
  }
  async function readMemory(target: MemoryTarget, name: string): Promise<MemoryContent | null> {
    if (disposed) return null;
    try {
      return await services.memory.read(target, name);
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.errors.readFailed");
      return null;
    }
  }
  /** 删一条或（name 不给时）全部，之后重读当前目标的列表。 */
  async function removeMemories(target: MemoryTarget, name?: string) {
    if (disposed || store.getState().memoriesBusy) return false;
    const key = targetKey(target);
    store.setState({ memoriesBusy: true });
    try {
      await (name === undefined ? services.memory.clear(target) : services.memory.remove(target, name));
      return true;
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.errors.deleteFailed");
      return false;
    } finally {
      if (!disposed) {
        store.setState({ memoriesBusy: false });
        if (store.getState().memoryTargetKey === key) void loadMemories(target);
      }
    }
  }
  /** 手动整理第 1 步：请求宿主生成变更预览供用户审阅。 */
  async function previewConsolidation(target: MemoryTarget) {
    if (
      disposed ||
      !services.memory.previewConsolidation ||
      store.getState().consolidationLoading ||
      store.getState().consolidationApplying
    )
      return null;
    store.setState({ consolidationLoading: true });
    try {
      const preview = await services.memory.previewConsolidation(target);
      if (disposed) return null;
      store.setState({ consolidationPreview: preview, consolidationTarget: target });
      return preview;
    } catch (error) {
      if (!disposed) failure(error, "settings.personalization.memory.consolidate.errors.previewFailed");
      return null;
    } finally {
      if (!disposed) store.setState({ consolidationLoading: false });
    }
  }
  /** 手动整理第 2 步：确认应用当前预览，完成后刷新当前列表并给反馈。 */
  async function applyConsolidation() {
    const preview = store.getState().consolidationPreview;
    const target = store.getState().consolidationTarget;
    if (
      disposed ||
      !preview ||
      !services.memory.applyConsolidation ||
      store.getState().consolidationApplying
    )
      return false;
    store.setState({ consolidationApplying: true });
    try {
      const result = await services.memory.applyConsolidation(preview.previewId);
      if (disposed) return false;
      store.setState({ consolidationPreview: null, consolidationTarget: null });
      notices.showNotice(
        "success",
        t("settings.personalization.memory.consolidate.applied", {
          updated: result.created + result.updated,
          deleted: result.deleted,
        }),
        { page: true },
      );
      if (target && store.getState().memoryTargetKey === targetKey(target)) {
        void loadMemories(target);
      }
      return true;
    } catch (error) {
      if (!disposed) {
        if (error instanceof AutoMemoryError && (error.code === "stalePreview" || error.code === "previewNotFound")) {
          store.setState({ consolidationPreview: null, consolidationTarget: null });
        }
        failure(error, "settings.personalization.memory.consolidate.errors.applyFailed");
      }
      return false;
    } finally {
      if (!disposed) store.setState({ consolidationApplying: false });
    }
  }
  function cancelConsolidation() {
    const preview = store.getState().consolidationPreview;
    store.setState({ consolidationPreview: null, consolidationTarget: null });
    if (preview && preview.hasChanges && services.memory.cancelConsolidation) {
      void services.memory.cancelConsolidation(preview.previewId).catch((error) => {
        logger.warn("[react:personalization] canceling consolidation preview failed", error);
      });
    }
  }
  return {
    store,
    load,
    update,
    loadInstructions,
    saveInstructions,
    loadAccountInfo,
    loadMemories,
    readMemory,
    removeMemories,
    previewConsolidation,
    applyConsolidation,
    cancelConsolidation,
    dispose() {
      disposed = true;
    },
  };
}

export type ReactPersonalization = ReturnType<typeof createPersonalization>;
