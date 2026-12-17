import { describe, expect, it } from "vitest";
import { normalizeChangeScope } from "@/lib/change-scope";
import {
  DEFAULT_CHANGE_VIEW_OPTIONS,
  isAuxiliaryChangePath,
  normalizeChangeViewOptions,
  resolveTreeSidebarSide,
} from "@/lib/change-view-options";
import { parseGoToLineInput } from "@/components/react/panels/CodeEditor";
import { formatRelativeTime } from "@/lib/relative-time";

describe("change-scope", () => {
  it("将历史 staged/unstaged 与非法值迁移到 branch，并保留有效对比范围", () => {
    expect(normalizeChangeScope("staged")).toBe("branch");
    expect(normalizeChangeScope("unstaged")).toBe("branch");
    expect(normalizeChangeScope(undefined)).toBe("branch");
    expect(normalizeChangeScope("unknown")).toBe("branch");
    expect(normalizeChangeScope("uncommitted")).toBe("uncommitted");
    expect(normalizeChangeScope("commit")).toBe("commit");
    expect(normalizeChangeScope("lastTurn")).toBe("lastTurn");
    expect(normalizeChangeScope("branch")).toBe("branch");
  });
});

describe("change-view-options", () => {
  it("规范化持久化视图选项并对非法位置回退到默认值", () => {
    expect(normalizeChangeViewOptions(null)).toEqual(DEFAULT_CHANGE_VIEW_OPTIONS);
    expect(
      normalizeChangeViewOptions({
        sideBySide: true,
        groupByFolder: false,
        separateGenerated: false,
        fileListPosition: "left",
        fileTreePosition: "invalid",
      }),
    ).toEqual({
      ...DEFAULT_CHANGE_VIEW_OPTIONS,
      sideBySide: true,
      groupByFolder: false,
      separateGenerated: false,
      fileListPosition: "left",
      fileTreePosition: "auto",
    });
  });

  it("文件树自动靠右，显式选择左右位置时按偏好停靠", () => {
    expect(resolveTreeSidebarSide("auto")).toBe("right");
    expect(resolveTreeSidebarSide("left")).toBe("left");
    expect(resolveTreeSidebarSide("right")).toBe("right");
  });

  it("识别测试、锁文件与构建生成路径，普通源码路径不误判", () => {
    expect(isAuxiliaryChangePath("tests/change-display.test.ts")).toBe(true);
    expect(isAuxiliaryChangePath("src/components/Foo.spec.tsx")).toBe(true);
    expect(isAuxiliaryChangePath("pnpm-lock.yaml")).toBe(true);
    expect(isAuxiliaryChangePath("dist/assets/index.js")).toBe(true);
    expect(isAuxiliaryChangePath("src/types/host.generated.ts")).toBe(true);
    expect(isAuxiliaryChangePath("src/components/ReviewPanel.tsx")).toBe(false);
    expect(isAuxiliaryChangePath("apps/rust-host/plugins/git/src/workspace.rs")).toBe(false);
  });
});

describe("parseGoToLineInput", () => {
  it("解析行号与 行:列 输入，越界或非法格式返回 null", () => {
    expect(parseGoToLineInput("42", 100)).toEqual({ line: 42, col: 1 });
    expect(parseGoToLineInput(" 12:8 ", 100)).toEqual({ line: 12, col: 8 });
    expect(parseGoToLineInput("1:0", 10)).toEqual({ line: 1, col: 1 });
    expect(parseGoToLineInput("0", 10)).toBeNull();
    expect(parseGoToLineInput("101", 100)).toBeNull();
    expect(parseGoToLineInput("abc", 100)).toBeNull();
    expect(parseGoToLineInput("", 100)).toBeNull();
  });
});

describe("formatRelativeTime", () => {
  it("使用 dayjs 按中英文语言输出自然相对时间", () => {
    const now = Date.UTC(2026, 11, 9, 10, 0, 0);
    expect(formatRelativeTime(now - 3_600_000, "zh-CN", now)).toBe("1 小时前");
    expect(formatRelativeTime(now - 3_600_000, "en-US", now)).toBe("an hour ago");
    expect(formatRelativeTime(now - 10_000, "zh-CN", now)).toBe("几秒前");
  });
});
