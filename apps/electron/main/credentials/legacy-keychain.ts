/**
 * 旧版本写在 macOS 钥匙串里的条目，每项一条。只有创建它的应用（本应用的主程序）读得到，宿主是另一个可执行文件，所以由主进程读。
 * 升级后逐条搬进凭据文件（宿主侧 apps/rust-host/plugins/credentials-keyring/src/migrate.rs）；丢了就无法再生成的那几条永远留着只读，
 * 所以这个模块在旧版本都没人用之后也不能删。
 *
 * 用的是当初写下它们的同一个库（`@napi-rs/keyring`）。不用它的 `findCredentials` 列条目：读不出的条目会被它悄悄跳过，分不清「没有」
 * 与「读不出」。
 */
interface AsyncEntry {
  /** 没有这一条时是 null 或 undefined；读不出时抛错。 */
  getPassword(): Promise<string | null | undefined>;
  deleteCredential(): Promise<boolean>;
}

interface KeyringModule {
  AsyncEntry: new (service: string, account: string) => AsyncEntry;
}

export interface LegacyAddress {
  service: string;
  account: string;
}

export class LegacyKeychain {
  private loaded: KeyringModule | undefined;

  /** @param modulePath 原生模块 `ftai-keyring.node`，与宿主放在一起。用到时才加载。 */
  constructor(private readonly modulePath: string) {}

  async read(address: LegacyAddress): Promise<string | null> {
    return (await this.entry(address).getPassword()) ?? null;
  }

  delete(address: LegacyAddress): Promise<boolean> {
    return this.entry(address).deleteCredential();
  }

  private entry({ service, account }: LegacyAddress): AsyncEntry {
    if (this.loaded === undefined) {
      const module = { exports: {} as KeyringModule };
      process.dlopen(module, this.modulePath);
      this.loaded = module.exports;
    }
    return new this.loaded.AsyncEntry(service, account);
  }
}
