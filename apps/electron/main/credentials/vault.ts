/**
 * macOS 上凭据的存放处：整份加密成数据目录下的 `credentials.enc`，另有上一次写入之前的完好副本 `credentials.prev.enc`。
 * 只有桌面端主进程读写，宿主经它代办（service.ts）；同一时刻只有一个宿主拿着数据目录，所以也只有一个主进程在写。
 *
 * 系统的加密密钥丢了时，系统会不声不响地新建一把，还报告「可用」。这时照常写入就把解不开、但也许还能救的旧文件盖掉了。所以：
 *
 * - **先验证，后写入**：以现有文件能不能通过验证为准。主文件不行就用副本恢复，坏的那份改名留着；两份都不行时一律不写
 *   （`locked`），直到用户决定重新开始（{@link CredentialVault.startOver}），旧文件改名留着，永远不自动读回。
 * - **写新版之前**先把通过验证的主文件留成副本。
 * - **删除**要连副本一起删：主文件写下新内容并记着删了哪些键，副本去掉这些键重写，再清掉记录。中途被打断的，下次读到时补完，
 *   已经退出的账号不会从副本里回来。
 */
import fs from "node:fs";
import path from "node:path";
import { replaceFile } from "../resilient-file";
import { EMPTY_VAULT, NewerVaultError, seal, unseal, type VaultContents } from "./envelope";

export const VAULT_FILE = "credentials.enc";
export const PREVIOUS_FILE = "credentials.prev.enc";

/** 系统的加密（Electron 的 `safeStorage`）。 */
export interface Cipher {
  available(): Promise<boolean>;
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/** 整个存放处用不了，不是某一条读不出。`locked`：有文件，解不开；`unavailable`：系统的加密用不了。 */
export class VaultClosedError extends Error {
  /** 交给宿主的错误码（宿主侧 crates/host/src/credentials.rs）。 */
  readonly code: `credentials/${"locked" | "unavailable"}`;

  constructor(readonly state: "locked" | "unavailable", reason: string) {
    super(reason);
    this.code = `credentials/${state}`;
  }
}

export interface VaultOptions {
  dir: string;
  cipher: Cipher;
  /** 主文件坏了、已经用副本恢复：用户无感，但要上报。 */
  onRestored: (reason: string) => void;
}

type Examined =
  | { kind: "missing" }
  | { kind: "ok"; contents: VaultContents; bytes: Buffer }
  /** 解不开，或核对不通过。 */
  | { kind: "damaged"; reason: string }
  /** 文件可能是好的（读不了、由更新的版本写下）：不改名，也不改写。 */
  | { kind: "untouchable"; reason: string };

type Usable = { contents: VaultContents; bytes: Buffer | undefined };

export class CredentialVault {
  private readonly main: string;
  private readonly previous: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: VaultOptions) {
    this.main = path.join(options.dir, VAULT_FILE);
    this.previous = path.join(options.dir, PREVIOUS_FILE);
  }

  /** 验证能不能用；不能用时抛 {@link VaultClosedError}。 */
  open(): Promise<void> {
    return this.exclusive(async () => { await this.load(); });
  }

  read(key: string): Promise<string | null> {
    return this.exclusive(async () => {
      const { entries } = (await this.load()).contents;
      return Object.hasOwn(entries, key) ? (entries[key] ?? null) : null;
    });
  }

  write(changes: Record<string, string>): Promise<void> {
    return this.exclusive(async () => {
      const current = await this.load();
      const { generation, entries } = current.contents;
      await this.save(current, { generation: generation + 1, entries: { ...entries, ...changes }, purge: [] });
    });
  }

  /** @returns 有没有这一条。 */
  delete(key: string): Promise<boolean> {
    return this.exclusive(async () => {
      const current = await this.load();
      const { generation, entries } = current.contents;
      if (!Object.hasOwn(entries, key)) return false;
      const kept = Object.fromEntries(Object.entries(entries).filter(([name]) => name !== key));
      const next = { generation: generation + 1, entries: kept, purge: [key] };
      await this.save(current, next);
      await this.purge(next);
      return true;
    });
  }

  /** 用户决定不要解不开的那份，从空的开始。旧文件改名留着。现在能用时什么也不做。 */
  startOver(): Promise<void> {
    return this.exclusive(async () => {
      try {
        await this.load();
        return;
      } catch (error) {
        if (!(error instanceof VaultClosedError) || error.state !== "locked") throw error;
      }
      const now = String(Date.now());
      rename(this.main, path.join(this.options.dir, `credentials.unreadable.${now}.enc`));
      rename(this.previous, path.join(this.options.dir, `credentials.unreadable.${now}.prev.enc`));
      await this.load();
    });
  }

  /** 可用的内容。主文件不行时用副本恢复，没删完的先删完。 */
  private async load(): Promise<Usable> {
    const main = await this.examine(this.main);
    if (main.kind === "ok") return this.settled(main);
    const previous = await this.examine(this.previous);
    if (main.kind === "missing" && previous.kind === "missing") {
      if (!(await this.options.cipher.available())) throw new VaultClosedError("unavailable", "the system cannot encrypt credentials");
      return { contents: EMPTY_VAULT, bytes: undefined };
    }
    const reason = [main, previous].flatMap((file) => ("reason" in file ? [file.reason] : [])).join("; ");
    if (main.kind !== "untouchable" && previous.kind === "ok") {
      // 用户可能刚拒绝了系统的授权、随后又允许了：主文件再看一次，免得把好的当坏的
      const again = await this.examine(this.main);
      if (again.kind === "ok") return this.settled(again);
      if (again.kind !== "untouchable") {
        rename(this.main, path.join(this.options.dir, `credentials.corrupt.${String(Date.now())}.enc`));
        replaceFile(this.main, previous.bytes, 0o600);
        this.options.onRestored(reason);
        return this.settled(previous);
      }
    }
    throw new VaultClosedError((await this.options.cipher.available()) ? "locked" : "unavailable", reason);
  }

  private async settled({ contents, bytes }: { contents: VaultContents; bytes: Buffer }): Promise<Usable> {
    return contents.purge.length > 0 ? this.purge(contents) : { contents, bytes };
  }

  /** 副本换成不含已删除条目的内容，再清掉主文件里的记录。 */
  private async purge(contents: VaultContents): Promise<Usable> {
    const purged = { ...contents, purge: [] };
    const bytes = await this.encrypted(purged);
    replaceFile(this.previous, bytes, 0o600);
    replaceFile(this.main, bytes, 0o600);
    return { contents: purged, bytes };
  }

  private async save(current: Usable, next: VaultContents): Promise<void> {
    const bytes = await this.encrypted(next);
    fs.mkdirSync(this.options.dir, { recursive: true, mode: 0o700 });
    if (current.bytes !== undefined) replaceFile(this.previous, current.bytes, 0o600);
    replaceFile(this.main, bytes, 0o600);
  }

  /** 加密，并确认解得回来：盖掉现有文件之前最后一道核对。 */
  private async encrypted(contents: VaultContents): Promise<Buffer> {
    const { cipher } = this.options;
    try {
      const bytes = await cipher.encrypt(seal(contents));
      unseal(await cipher.decrypt(bytes));
      return bytes;
    } catch (error) {
      throw new VaultClosedError("unavailable", `the system could not encrypt credentials: ${messageOf(error)}`);
    }
  }

  private async examine(file: string): Promise<Examined> {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      return { kind: "untouchable", reason: `${path.basename(file)} cannot be read: ${messageOf(error)}` };
    }
    try {
      return { kind: "ok", contents: unseal(await this.options.cipher.decrypt(bytes)), bytes };
    } catch (error) {
      return { kind: error instanceof NewerVaultError ? "untouchable" : "damaged", reason: `${path.basename(file)}: ${messageOf(error)}` };
    }
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function rename(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
