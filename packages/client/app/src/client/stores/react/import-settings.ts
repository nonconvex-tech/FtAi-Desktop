import { createStore } from "zustand/vanilla";
import type {
  importService,
  ImportReport,
  ImportStatus,
} from "@/services/import.service";
import type { PersistenceService } from "@/types/persistence";
import type { ReactWorkspace } from "./workspace";
import {
  summarizeImport,
  importBanner,
  bannerFingerprint,
} from "../import-report";
import { logger } from "@/lib/logger";

const BANNER_DISMISSED_KEY = "import:banner-dismissed";
/** 导入器在此时间内没有任何状态推送时，再向宿主确认导入器是否在运行；确认不在运行才判定为不可用。 */
const IMPORTER_READY_CHECK_MS = 20_000;

export function createImportSettings(
  services: {
    importer: typeof importService;
    persistence: PersistenceService;
    refresh(): Promise<void>;
  },
  workspace: ReactWorkspace,
) {
  const store = createStore(() => ({
    status: null as ImportStatus | null,
    report: null as ImportReport | null,
    unavailable: false,
    dismissed: null as string | null,
    retrying: false,
    error: false,
  }));
  let disposed = false,
    connected = false,
    stop: (() => void) | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    settling = Promise.resolve(),
    revision = 0;
  async function settle(version: number) {
    try {
      const local = await services.importer.localStates();
      if (disposed) return;
      await workspace.mergeImported(local.sessions, local.pinnedProjectIds);
      if (!disposed) await services.refresh();
    } catch (error) {
      logger.warn(
        "[react:import-settings] merging imported local states failed",
        error,
      );
    }
    if (disposed || version !== revision) return;
    try {
      const report = await services.importer.report();
      if (!disposed && version === revision) store.setState({ report });
    } catch (error) {
      if (!disposed) {
        store.setState({ error: true });
        logger.warn("[react:import-settings] reading report failed", error);
      }
    }
  }
  const overview = () => {
    const { status, report } = store.getState();
    return status ? summarizeImport(status, report) : null;
  };
  const banner = () => {
    const state = store.getState();
    return importBanner(
      state.status,
      state.report,
      state.dismissed,
      state.unavailable,
    );
  };
  return {
    store,
    overview,
    banner,
    available() {
      const state = store.getState();
      return (
        overview()?.hasContent === true ||
        banner()?.mode === "running" ||
        state.status?.state === "stopped" ||
        state.unavailable
      );
    },
    async connect() {
      if (connected || disposed) return;
      connected = true;
      try {
        const dismissed = await services.persistence.get<unknown>(
          BANNER_DISMISSED_KEY,
          null,
        );
        if (!disposed)
          store.setState({
            dismissed: typeof dismissed === "string" ? dismissed : null,
          });
      } catch (error) {
        logger.warn(
          "[react:import-settings] banner preference unavailable",
          error,
        );
      }
      if (disposed) return;
      stop = services.importer.onStatus((status) => {
        if (disposed) return;
        const previous = store.getState().status,
          finished =
            status.state === "finished" && previous?.state !== "finished";
        if (status.state === "running" && previous?.state !== "running") {
          revision++;
          store.setState({ report: null, error: false });
        }
        store.setState({ status, unavailable: false });
        if (finished) {
          const version = ++revision;
          settling = settling.then(() => {
            if (!disposed) return settle(version);
          });
        }
      });
      timer = setTimeout(() => {
        if (!disposed && !store.getState().status)
          void services.importer
            .importerActive()
            .then((active) => {
              if (!disposed && !store.getState().status)
                store.setState({ unavailable: active === false });
            })
            .catch((error) =>
              logger.warn(
                "[react:import-settings] importer readiness unavailable",
                error,
              ),
            );
      }, IMPORTER_READY_CHECK_MS);
    },
    async rerun() {
      if (
        disposed ||
        store.getState().retrying ||
        store.getState().status?.state === "running"
      )
        return;
      store.setState({ retrying: true, error: false });
      try {
        await services.importer.rerun();
      } catch (error) {
        if (!disposed) store.setState({ error: true });
        logger.warn("[react:import-settings] retry failed", error);
      } finally {
        if (!disposed) store.setState({ retrying: false });
      }
    },
    async dismiss() {
      const state = store.getState(),
        fingerprint = bannerFingerprint(state.status, state.unavailable);
      if (disposed || !fingerprint) return;
      store.setState({ dismissed: fingerprint });
      try {
        await services.persistence.set(BANNER_DISMISSED_KEY, fingerprint);
      } catch (error) {
        logger.warn("[react:import-settings] dismiss preference failed", error);
      }
    },
    settled() {
      return settling;
    },
    dispose() {
      disposed = true;
      revision++;
      stop?.();
      clearTimeout(timer);
    },
  };
}
