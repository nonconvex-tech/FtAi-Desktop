/**
 * 替宿主读写 macOS 上的凭据（宿主侧 `crates/host/src/credentials.rs`）：新的在加密文件里（vault.ts），旧版本留在钥匙串里的只读、只删
 * （legacy-keychain.ts）。Windows 上宿主自己读写凭据管理器，不经这里。
 */
import { safeStorage } from "electron";
import { classifiedError } from "@shared/errors";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";
import { LegacyKeychain, type LegacyAddress } from "./legacy-keychain";
import { CredentialVault, VaultClosedError, type Cipher } from "./vault";

/** 只用异步接口：同步的那套在系统请用户解锁时会卡住整个主进程。 */
const systemCipher: Cipher = {
  available: () => safeStorage.isAsyncEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptStringAsync(text),
  decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
};

export class CredentialBroker {
  private readonly legacy: LegacyKeychain;
  private vault: CredentialVault | undefined;

  constructor(legacyModulePath: string) {
    this.legacy = new LegacyKeychain(legacyModulePath);
  }

  /** 应答宿主的一个请求；不是这里管的返回 undefined。可能一直等到用户答复系统的授权框，没有时限。 */
  answer(method: string, params: unknown): Promise<unknown> | undefined {
    if (process.platform !== "darwin") return undefined;
    switch (method) {
      case "credentials.open":
        return this.open(text(params, "dir"));
      case "credentials.read":
        return this.opened().read(text(params, "key")).then((value) => ({ value }));
      case "credentials.write":
        return this.opened().write(entries(params));
      case "credentials.delete":
        return this.opened().delete(text(params, "key")).then((deleted) => ({ deleted }));
      case "credentials.startOver":
        return this.opened().startOver();
      case "legacy.read":
        return this.legacy.read(address(params)).then((value) => ({ value }));
      case "legacy.delete":
        return this.legacy.delete(address(params)).then((deleted) => ({ deleted }));
      default:
        return undefined;
    }
  }

  private async open(dir: string): Promise<void> {
    const vault = new CredentialVault({
      dir,
      cipher: systemCipher,
      onRestored: (reason) => {
        atBoundary("credentials.restore", classifiedError("credentials/restored", "storage", [], { message: reason }));
      },
    });
    this.vault = vault;
    try {
      await vault.open();
    } catch (error) {
      mainLog("error", `[Credentials] ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof VaultClosedError) atBoundary("credentials.open", classifiedError(error.code, "os_unavailable", ["retry"], { message: error.message }));
      throw error;
    }
  }

  private opened(): CredentialVault {
    if (this.vault === undefined) throw new Error("the credential store is not open yet");
    return this.vault;
  }
}

function text(params: unknown, name: string): string {
  const value = (params as Record<string, unknown> | null)?.[name];
  if (typeof value !== "string" || value === "") throw new Error(`invalid ${name}`);
  return value;
}

function address(params: unknown): LegacyAddress {
  return { service: text(params, "service"), account: text(params, "account") };
}

function entries(params: unknown): Record<string, string> {
  const value = (params as { entries?: unknown } | null)?.entries;
  if (typeof value !== "object" || value === null || !Object.values(value).every((entry) => typeof entry === "string")) throw new Error("invalid entries");
  return value as Record<string, string>;
}
