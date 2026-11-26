import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export function getChannel(channel) {
  if (channel !== "dev" && channel !== "production") throw new Error("invalid_channel");
  const config = JSON.parse(readFileSync(new URL("./channels.json", import.meta.url), "utf8"))[channel];
  // 公钥、Chrome ID 和 native allowed_origins 必须同源，禁止单独手改一处静默串档。
  const id = [...createHash("sha256").update(Buffer.from(config.key, "base64")).digest().subarray(0, 16)]
    .map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join("");
  if (id !== config.extensionId) throw new Error("extension_key_id_mismatch");
  return config;
}
