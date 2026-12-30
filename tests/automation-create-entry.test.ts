import assert from "node:assert/strict";
import { test } from "vitest";
import { automationCreateMessage } from "@/prompts/automation-create.ts";

test("手动创建的确认消息用日常说法写出时间、开关与原样的说明，不带工具名或参数", () => {
  const prompt = "Check @A | then {B}\n\\quoted";
  for (const locale of ["zh-CN", "en-US"] as const) {
    const plain = automationCreateMessage(locale, { prompt, frequency: "Cron: 0 9 * * 1-5", newChatPerRun: false, archiveSuccessfulRuns: false });
    const archived = automationCreateMessage(locale, { prompt, frequency: "Cron: 0 9 * * 1-5", newChatPerRun: true, archiveSuccessfulRuns: true });
    for (const text of [plain, archived]) {
      assert.ok(text.includes(prompt));
      assert.ok(text.includes("0 9 * * 1-5"));
      assert.doesNotMatch(text, /schedule_create|new_chat_per_run|archive_successful_runs|JSON/);
    }
    assert.ok(archived.length > plain.length);
  }
});
