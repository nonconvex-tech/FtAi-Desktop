import { createStore } from "zustand/vanilla";
import { logger } from "@/lib/logger";
import type { AppLocale } from "@/i18n";
import type { ScheduleSuggestion, ScheduleSuggestRequest } from "@/types/host/schedule";
import type { MemoryEntry } from "@/types/host/memory";
import type { PersistenceService } from "@/types/persistence";
import type { ReactWorkspace } from "./workspace";

const KEY = "automations:suggestions";
/** 隔多久重新生成一次；最多看最近多少个对话。 */
const EVERY = 7 * 24 * 60 * 60 * 1000, MAX_CHATS = 40;

/** 上一次生成的结果。界面语言或账号变了就不再用：记忆按账号分开，推荐也不能带到另一个账号。 */
interface Saved {
  generatedAt: number;
  locale: AppLocale;
  account: string | null;
  items: readonly ScheduleSuggestion[];
}

export interface ScheduleSuggestionServices {
  persistence: Pick<PersistenceService, "get" | "set">;
  suggest(request: ScheduleSuggestRequest): Promise<ScheduleSuggestion[]>;
  /** 当前账号的记忆目录；关掉记忆时为空。 */
  memories(): Promise<readonly Pick<MemoryEntry, "title" | "description">[]>;
}

/**
 * 个性化推荐：应用启动后在后台生成，存在本机。页面打开时取一次结果，看着的时候不换，只有用它建好任务后才去掉。
 */
export function createScheduleSuggestions(
  services: ScheduleSuggestionServices,
  workspace: ReactWorkspace,
  account: () => string | null,
  t: (key: string) => string,
  locale: () => AppLocale,
) {
  const store = createStore(() => ({ shown: [] as readonly ScheduleSuggestion[] }));
  let saved: Saved | null = null;
  const usable = () => (saved?.locale === locale() && saved.account === account() ? saved : null);

  /** 用户自己在这台电脑上发起、已经有标题的对话（归档的也算），新的在前。定时运行的对话由宿主去掉。 */
  function chats(): ScheduleSuggestRequest["chats"] {
    const { sessions, projects } = workspace.store.getState();
    const names = new Map(projects.map((project) => [project.id, project.name]));
    const untitled = ["", t("session.newSession"), t("session.newChat"), t("worktree.creationFailedSessionTitle")];
    return [...sessions.values()]
      .filter((session) => !session.app && !session.ephemeralKind && !session.device && !session.pending && !untitled.includes(session.title.trim()))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CHATS)
      .map((session) => {
        const date = new Date(session.updatedAt), project = session.projectId ? names.get(session.projectId) : undefined;
        return {
          sessionId: session.id,
          title: session.title,
          date: `${date.toLocaleDateString("sv")} ${date.toLocaleDateString("en-US", { weekday: "short" })}`,
          ...(project ? { project } : {}),
        };
      });
  }

  function save(next: Saved) {
    saved = next;
    return services.persistence.set(KEY, next);
  }

  return {
    store,
    /** 启动后调用一次。没有对话、没选模型、失败或一条都没有时不记，下次启动再试；都不提示。 */
    async start() {
      try {
        saved = await services.persistence.get<Saved | null>(KEY, null);
        const last = usable();
        if (last && Date.now() - last.generatedAt < EVERY) return;
        const { selection } = workspace.store.getState(), list = chats();
        if (!list.length || !selection.model) return;
        const target = { locale: locale(), account: account() };
        // 记忆读不到时照常按对话生成。
        const memories = await services.memories().catch(() => []);
        const items = await services.suggest({
          provider: selection.providerName,
          model: selection.model,
          locale: target.locale,
          chats: list,
          memories: memories.map((entry) => `${entry.title}: ${entry.description}`),
        });
        if (items.length && target.account === account()) await save({ generatedAt: Date.now(), ...target, items });
      } catch (error) {
        logger.warn("[react:automations] suggestions unavailable", { error });
      }
    },
    /** 打开页面时取一次当前的结果。 */
    show() {
      store.setState({ shown: usable()?.items ?? [] });
    },
    /** 用这条建好任务后去掉它。 */
    remove(item: ScheduleSuggestion) {
      const without = (items: readonly ScheduleSuggestion[]) => items.filter((other) => other !== item);
      store.setState((state) => ({ shown: without(state.shown) }));
      if (saved) void save({ ...saved, items: without(saved.items) }).catch((error) => logger.warn("[react:automations] suggestions not saved", { error }));
    },
  };
}
