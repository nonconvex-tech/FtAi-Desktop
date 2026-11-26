// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, createElement as h, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { usePluginOpenInApp } from "../packages/client/app/src/client/composables/react/usePluginLinks";
const port = vi.hoisted(() => ({ openBrowser: vi.fn(() => "tab") }));
vi.mock("../packages/client/app/src/client/composables/react/useShell", () => ({
  useShell: () => ({ panels: port }),
}));
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined,
  node: HTMLDivElement,
  open: (url: string) => Promise<void>;
function Consumer() {
  open = usePluginOpenInApp();
  return null;
}
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  node?.remove();
  port.openBrowser.mockClear();
});
it("公开链接端口复用当前视图浏览器作用域，只接受 http(s)，StrictMode 清理后旧 hook 失效", async () => {
  node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  await act(async () => root!.render(h(StrictMode, null, h(Consumer))));
  await open("https://example.test/news");
  expect(port.openBrowser).toHaveBeenCalledExactlyOnceWith(
    "side",
    undefined,
    "https://example.test/news",
  );
  for (const url of [
    "file:///tmp/proof",
    "javascript:alert(1)",
    "ftai-app://root",
  ])
    await expect(open(url)).rejects.toThrow("unsupported_protocol");
  expect(port.openBrowser).toHaveBeenCalledTimes(1);
  const stale = open;
  await act(async () => root!.unmount());
  root = undefined;
  await stale("https://example.test/old");
  expect(port.openBrowser).toHaveBeenCalledTimes(1);
});
