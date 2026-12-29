/**
 * 凭据文件加密之前的内容。系统的加密只保密、不校验：密文被改过一位照样解得出来，只是内容变了，所以自带标识与摘要，解开之后先核对。
 */
import { createHash } from "node:crypto";

const MAGIC = "ftai-credentials";
const VERSION = 1;

export interface VaultContents {
  /** 每写一次加一，只用来看两份文件谁新。 */
  generation: number;
  /** 键是 `<空间>/<ref|record>:<名字>`，由宿主给（apps/rust-host/plugins/credentials-keyring）。 */
  entries: Record<string, string>;
  /** 已经删除、副本里可能还有的键（vault.ts 的删除）。 */
  purge: string[];
}

export const EMPTY_VAULT: VaultContents = { generation: 0, entries: {}, purge: [] };

/** 由更新的版本写下：不是坏了，不能改写。 */
export class NewerVaultError extends Error {
  constructor(version: number) {
    super(`the credential file has format ${String(version)}, written by a newer version`);
  }
}

export function seal({ generation, entries, purge }: VaultContents): string {
  return JSON.stringify({ magic: MAGIC, version: VERSION, generation, sha256: digest(entries, purge), entries, purge });
}

/** 核对标识、版本与摘要；不通过时抛错，错误里不带内容。 */
export function unseal(text: string): VaultContents {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("the credential file is not valid JSON");
  }
  if (!isRecord(value) || value.magic !== MAGIC || typeof value.version !== "number") throw new Error("the credential file has no known marker");
  if (value.version > VERSION) throw new NewerVaultError(value.version);
  const { generation, entries, purge, sha256 } = value;
  if (typeof generation !== "number" || !isRecord(entries) || !Array.isArray(purge)
    || !Object.values(entries).every((entry) => typeof entry === "string") || !purge.every((key) => typeof key === "string")) {
    throw new Error("the credential file is malformed");
  }
  const contents = { generation, entries: entries as Record<string, string>, purge: purge as string[] };
  if (digest(contents.entries, contents.purge) !== sha256) throw new Error("the credential file does not match its checksum");
  return contents;
}

/** 与键的先后无关。 */
function digest(entries: Record<string, string>, purge: readonly string[]): string {
  const sorted = Object.keys(entries).sort().map((key) => [key, entries[key]]);
  return createHash("sha256").update(JSON.stringify([sorted, [...purge].sort()])).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
