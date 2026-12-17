/**
 * 模型目录的 Rust 宿主实现（docs/architecture.md）：订阅宿主的 `models.watch`，模型路由或清单每变一次推一次，形状就是 ModelCatalogView。
 *
 * - 目录里是插件注册的路由。账号托管路由由宿主的 ftai-account 及其已注册扩展按登录身份发布，换主体、退出时它自己更新。
 * - 第三方模型提供方由宿主的 `providers.*` 读写：宿主一并存 key（凭据服务）与写路由（profile 补丁），界面不再分两步写。
 * - 远程设备的目录各订阅那台机器的 `models.watch`（对控制端放开的方法，见 controller-methods.txt）。
 */
import type { CustomProvider, CustomProviderModel } from "@/types/provider";
import { ProviderError, type ProviderService } from "@/services/provider.service";
import type { ModelCatalogView } from "./protocol";
import { ftaiAccount } from "./account.rust";
import { onEachDevice } from "./remote-devices";
import { RustHostError, rustRequest, rustWatch } from "./rust-client";

let latest: ModelCatalogView | undefined;
const handlers = new Set<(catalog: ModelCatalogView) => void>();
let watching = false;

function publish(catalog: ModelCatalogView): void {
  latest = catalog;
  for (const handler of handlers) handler(catalog);
}

/** 第一次有人要目录时开始订阅。 */
function watch(): void {
  if (watching) return;
  watching = true;
  rustWatch<ModelCatalogView>("models.watch", null, publish);
}

/**
 * 调用第三方提供方的方法；失败按宿主的错误码翻成 {@link ProviderError}：配置被拒、发现模型失败带宿主的诊断，其余按连接不可用。
 */
async function providers<T>(method: string, params: unknown = null): Promise<T> {
  try {
    return await rustRequest<T>(method, params);
  } catch (error) {
    if (error instanceof RustHostError && error.code === "providers/magpie-offline") throw new ProviderError("magpieOffline");
    if (error instanceof RustHostError && error.code === "providers/not-magpie") throw new ProviderError("notMagpie");
    if (error instanceof RustHostError && error.code === "providers/rejected") throw new ProviderError("settingsRejected", error.message);
    if (error instanceof RustHostError && error.code === "providers/discovery-failed") throw new ProviderError("discoveryFailed", error.message);
    throw new ProviderError("unavailable", error instanceof Error ? error.message : String(error));
  }
}

export const providerServiceRust: ProviderService = {
  onCatalogChanged(handler) {
    handlers.add(handler);
    watch();
    if (latest !== undefined) handler(latest);
    return () => { handlers.delete(handler); };
  },

  onDeviceCatalogs(handler) {
    return onEachDevice((device) => {
      const stop = rustWatch<ModelCatalogView>("models.watch", null, (catalog) => handler(device, catalog), device);
      return () => {
        stop();
        handler(device, null);
      };
    });
  },

  async refreshManagedModels(manual, device) {
    if (device === undefined) return ftaiAccount.refreshModels(manual);
    // 被控端的刷新会重新校验它保存的令牌，不限频：只在用户点了「刷新」时发
    if (manual) await rustRequest<null>("models.refresh", null, undefined, device);
  },

  detectMagpie() {
    return providers<{ port: number; version: string }>("providers.detectMagpie");
  },

  listCustomProviders() {
    return providers<CustomProvider[]>("providers.list");
  },

  saveCustomProvider(draft) {
    return providers<string>("providers.save", draft);
  },

  async deleteCustomProvider(id) {
    await providers<null>("providers.delete", { id });
  },

  discoverModels(request) {
    return providers<CustomProviderModel[]>("providers.discover", request);
  },
};
