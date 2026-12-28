/** 加密凭据文件的状态机：先验证后写入、副本恢复、删除不复活、解不开时不覆盖。 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seal, unseal } from "../apps/electron/main/credentials/envelope";
import { CredentialVault, PREVIOUS_FILE, VAULT_FILE, VaultClosedError, type Cipher } from "../apps/electron/main/credentials/vault";

let dir: string;
let restored: string[];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ftai-vault-"));
  restored = [];
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** 一把密钥；换一把就解不开。同系统的加密一样不校验内容。 */
function cipher(key = "a", available = true): Cipher {
  return {
    available: () => Promise.resolve(available),
    encrypt: (text) => (available ? Promise.resolve(Buffer.from(`${key}:${text}`)) : Promise.reject(new Error("no encryption"))),
    decrypt: (data) => {
      const text = data.toString("utf8");
      return available && text.startsWith(`${key}:`) ? Promise.resolve(text.slice(key.length + 1)) : Promise.reject(new Error("cannot decrypt"));
    },
  };
}
const vault = (system = cipher()) => new CredentialVault({ dir, cipher: system, onRestored: (reason) => { restored.push(reason); } });
const file = (name: string) => path.join(dir, name);
const contents = (name: string) => unseal(fs.readFileSync(file(name), "utf8").slice(2));
const names = () => fs.readdirSync(dir).sort();
const stateOf = (operation: Promise<unknown>) => operation.then(() => "ready", (error: unknown) => (error instanceof VaultClosedError ? error.state : "other"));
const damage = (name: string) => { fs.writeFileSync(file(name), fs.readFileSync(file(name), "utf8").replace("one", "0ne")); };

describe("加密凭据文件", () => {
  it("写入、读取、删除", async () => {
    expect(await vault().read("shared/ref:A")).toBeNull();
    await vault().write({ "shared/ref:A": "one", "shared/ref:B": "two" });
    expect(await vault().read("shared/ref:A")).toBe("one");
    expect(await vault().delete("shared/ref:A")).toBe(true);
    expect(await vault().delete("shared/ref:A")).toBe(false);
    expect(await vault().read("shared/ref:A")).toBeNull();
    expect(await vault().read("shared/ref:B")).toBe("two");
  });

  it("同时来的写入一个不丢", async () => {
    const shared = vault();
    await Promise.all(["A", "B", "C"].map((name) => shared.write({ [name]: name })));
    expect(await shared.read("A")).toBe("A");
    expect(await shared.read("C")).toBe("C");
  });

  it("主文件的内容变了时用副本恢复，坏的那份留着", async () => {
    await vault().write({ A: "one" });
    await vault().write({ B: "two" });
    damage(VAULT_FILE);
    expect(await vault().read("A")).toBe("one");
    expect(await vault().read("B")).toBeNull();
    expect(restored).toHaveLength(1);
    expect(names().filter((name) => name.startsWith("credentials.corrupt."))).toHaveLength(1);
    await vault().write({ C: "three" });
    expect(await vault().read("A")).toBe("one");
  });

  it("系统的密钥换了：两份都解不开，拒绝写入，文件原样留着", async () => {
    await vault().write({ A: "one" });
    await vault().write({ B: "two" });
    const before = [VAULT_FILE, PREVIOUS_FILE].map((name) => fs.readFileSync(file(name), "utf8"));
    const other = vault(cipher("b"));
    expect(await stateOf(other.open())).toBe("locked");
    expect(await stateOf(other.read("A"))).toBe("locked");
    expect(await stateOf(other.write({ A: "new" }))).toBe("locked");
    expect(await stateOf(other.delete("A"))).toBe("locked");
    expect([VAULT_FILE, PREVIOUS_FILE].map((name) => fs.readFileSync(file(name), "utf8"))).toEqual(before);
    // 密钥回来了照常可用
    expect(await vault().read("A")).toBe("one");
  });

  it("重新开始时旧文件改名留着，不再读回", async () => {
    await vault().write({ A: "one" });
    await vault().write({ B: "two" });
    await vault(cipher("b")).startOver();
    expect(names().filter((name) => name.startsWith("credentials.unreadable."))).toHaveLength(2);
    await vault(cipher("b")).write({ C: "three" });
    expect(await vault(cipher("b")).read("A")).toBeNull();
    expect(await stateOf(vault().read("A"))).toBe("locked");
  });

  it("能用的时候重新开始什么也不做", async () => {
    await vault().write({ A: "one" });
    await vault().startOver();
    expect(await vault().read("A")).toBe("one");
  });

  it("系统的加密用不了：不落盘，已有的文件不动", async () => {
    expect(await stateOf(vault(cipher("a", false)).open())).toBe("unavailable");
    expect(await stateOf(vault(cipher("a", false)).write({ A: "one" }))).toBe("unavailable");
    expect(names()).toEqual([]);
    await vault().write({ A: "one" });
    expect(await stateOf(vault(cipher("a", false)).open())).toBe("unavailable");
    expect(await stateOf(vault(cipher("a", false)).startOver())).toBe("unavailable");
    expect(await vault().read("A")).toBe("one");
  });

  it("由更新的版本写下的不改写，也不退回副本", async () => {
    await vault().write({ A: "one" });
    await vault().write({ A: "two" });
    const newer = `a:${JSON.stringify({ ...JSON.parse(seal(contents(VAULT_FILE))) as object, version: 2 })}`;
    fs.writeFileSync(file(VAULT_FILE), newer);
    expect(await stateOf(vault().write({ B: "x" }))).toBe("locked");
    expect(fs.readFileSync(file(VAULT_FILE), "utf8")).toBe(newer);
  });

  it("删掉的条目副本里也没有，主文件坏了也不会回来", async () => {
    await vault().write({ A: "one", B: "one" });
    await vault().delete("A");
    expect(contents(PREVIOUS_FILE).entries).toEqual({ B: "one" });
    damage(VAULT_FILE);
    expect(await vault().read("A")).toBeNull();
    expect(await vault().read("B")).toBe("one");
  });

  it("删到一半被打断的，下次补完", async () => {
    await vault().write({ A: "one", B: "one" });
    await vault().write({ C: "one" });
    const { A: _gone, ...entries } = contents(VAULT_FILE).entries;
    fs.writeFileSync(file(VAULT_FILE), `a:${seal({ generation: 3, entries, purge: ["A"] })}`);
    expect(contents(PREVIOUS_FILE).entries.A).toBe("one");
    await vault().open();
    expect(contents(PREVIOUS_FILE)).toEqual({ generation: 3, entries, purge: [] });
    expect(contents(VAULT_FILE).purge).toEqual([]);
  });
});
