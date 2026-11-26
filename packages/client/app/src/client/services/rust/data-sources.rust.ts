/**
 * 数据源的包、市场、启用状态与凭据：Rust 宿主的核心插件 data-sources（宿主协议 `ftaiDataSources.*`，
 * apps/rust-host/plugins/data-sources），参数按名字传。会话勾选（`setSelections`）归会话服务。
 * 失败抛 `RustHostError`，错误码是 `ftai-data-sources/*`。
 */
import type {
  DataSourceCatalogView,
  DataSourceCredentialsStatus,
  DataSourceEnablement,
  DataSourceMarket,
  DataSourceSummary,
} from "@/types/host/data-sources";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiDataSources = {
  list: (): Promise<DataSourceSummary[]> => rustRequest("ftaiDataSources.list"),
  catalog: (sourceId: string): Promise<DataSourceCatalogView> => rustRequest("ftaiDataSources.catalog", { sourceId }),
  installPackage: (sourceId: string): Promise<DataSourceSummary> =>
    rustRequest("ftaiDataSources.installPackage", { sourceId }),
  uninstallPackage: (sourceId: string): Promise<void> => rustRequest("ftaiDataSources.uninstallPackage", { sourceId }),
  market: (refresh: boolean): Promise<DataSourceMarket> => rustRequest("ftaiDataSources.market", { refresh }),
  enablementMap: (): Promise<Record<string, DataSourceEnablement>> => rustRequest("ftaiDataSources.enablementMap"),
  setSourceEnabled: (sourceId: string, enabled: boolean): Promise<Record<string, DataSourceEnablement>> =>
    rustRequest("ftaiDataSources.setSourceEnabled", { sourceId, enabled }),
  setCategoryEnabled: (sourceId: string, categoryId: string, enabled: boolean): Promise<Record<string, DataSourceEnablement>> =>
    rustRequest("ftaiDataSources.setCategoryEnabled", { sourceId, categoryId, enabled }),
  credentialStatus: (sourceId: string): Promise<DataSourceCredentialsStatus> =>
    rustRequest("ftaiDataSources.credentialStatus", { sourceId }),
  setCredentials: (sourceId: string, values: Record<string, string>): Promise<DataSourceCredentialsStatus> =>
    rustRequest("ftaiDataSources.setCredentials", { sourceId, values }),
  clearCredentials: (sourceId: string): Promise<DataSourceCredentialsStatus> =>
    rustRequest("ftaiDataSources.clearCredentials", { sourceId }),
  /** 本机的源有变化（装、卸、更新，含宿主后台的预装与自动更新）时回调；连上时先回调一次。 */
  watch: (onChanged: () => void): (() => void) => rustWatch("ftaiDataSources.watch", null, onChanged),
};
