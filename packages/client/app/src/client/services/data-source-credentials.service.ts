import type { DataSourceCredentialsStatus } from "@/types/host/data-sources";
import { rescueDataSourceResult } from "./data-sources.service";
import { ftaiDataSources } from "./rust/data-sources.rust";

/**
 * 数据源凭据读写：Rust 宿主的核心插件 data-sources 存进凭据服务（钥匙串，与旧版共用条目）。
 * 查询在宿主执行，凭据只在宿主内流转；结果永远只含已配置的字段名，不回传值。
 */

export type { DataSourceCredentialsStatus };

export async function getDataSourceCredentialsStatus(sourceId: string): Promise<DataSourceCredentialsStatus> {
  return rescueDataSourceResult(ftaiDataSources.credentialStatus(sourceId));
}

/** 合并写入；空字符串字段表示删除该字段，未提及的保留 */
export async function setDataSourceCredentials(
  sourceId: string,
  values: Record<string, string>,
): Promise<DataSourceCredentialsStatus> {
  return rescueDataSourceResult(ftaiDataSources.setCredentials(sourceId, values));
}

export async function clearDataSourceCredentials(sourceId: string): Promise<DataSourceCredentialsStatus> {
  return rescueDataSourceResult(ftaiDataSources.clearCredentials(sourceId));
}
