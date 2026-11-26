/**
 * 浏览器工具的两半拼回一个入口，供按「模型拿到的结果」断言的测试用（工具拆在宿主与渲染进程两边）：
 * 宿主插件（Rust 宿主的 browser）声明工具、整理给模型的结果，渲染进程的 browser-tool 只执行、交回结构化结果。
 * 工具声明与提示词取宿主的 browser.json，结果整理见 browser-host-result.ts。
 *
 * - `handleBrowserDynamicTool(call, backends)`：执行一次调用，再按宿主的整理方式变成旧版的
 *   `{ success, contentItems }`（截图在前、文字在后）。宿主只把声明过的工具交给界面，这里同样先查声明。
 * - `browserDynamicTools(locale, options)`：宿主声明的工具（参数是编译后的 JSON Schema）与系统提示词里的总说明。
 *   给模型的说明只有英文一份，locale 参数只为沿用旧用例的调用形状。
 * 边界的 nonce 取测试替身上下文里给的 `nonce()`（旧版上下文带它），没给时用固定值。
 */
import type { BrowserToolName } from "@/types/host/browser";
import definitions from "../../apps/rust-host/plugins/browser/src/browser.json";
import { browserToolResult as browserToolResult_ } from "./browser-host-result";
import type { BrowserToolBackends } from "@/services/browser-tool.service";
import { runBrowserTool } from "@/services/desktop/browser-tool";

const FALLBACK_NONCE = "0123456789abcdef0123456789abcdef";

export interface DynamicToolResponse {
  success: boolean;
  contentItems: ({ type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string })[];
}

interface DeclaredTool {
  type: "function";
  name: string;
  description: string;
  inputSchema: { properties: Record<string, any>; required?: string[]; [key: string]: unknown };
}

export interface DeclaredNamespace {
  type: "namespace";
  name: "ftai_browser";
  description: string;
  tools: DeclaredTool[];
}

const BROWSER_PROMPTS = definitions.prompts;

/** 宿主声明的工具：扩展开关打开时多出 Chrome 的用法与只支持 Chrome 的工具（同宿主按开关选 browser.json 的哪一组）。 */
function declared(chromeEnabled: boolean): DeclaredTool[] {
  return definitions.tools[chromeEnabled ? "chrome" : "builtin"].map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as DeclaredTool["inputSchema"],
  }));
}

/** 宿主声明的浏览器工具，形状同旧版的命名空间：总说明是宿主系统提示词里的那一段。 */
export function browserDynamicTools(_locale?: string, options: { chromeEnabled: boolean } = { chromeEnabled: false }): DeclaredNamespace {
  return {
    type: "namespace",
    name: "ftai_browser",
    description: options.chromeEnabled ? BROWSER_PROMPTS.namespaceWithChrome : BROWSER_PROMPTS.namespace,
    tools: declared(options.chromeEnabled),
  };
}

/** 宿主声明的一个工具；扩展开关打开那一档的说明在内置浏览器的说明后面接上 Chrome 的用法。 */
export function declaredBrowserTool(name: string, options: { chromeEnabled: boolean } = { chromeEnabled: false }): DeclaredTool {
  const tool = declared(options.chromeEnabled).find((item) => item.name === name);
  if (tool === undefined) throw new Error(`browser tool ${name} is not declared`);
  return tool;
}

/** 扩展开关关闭那一档声明的工具名。 */
export function declaredBrowserToolNames(_locale?: string): string[] {
  return declared(false).map((tool) => tool.name);
}

function nonceOf(context: unknown): (() => string) | undefined {
  const nonce = (context as { nonce?: unknown } | null)?.nonce;
  return typeof nonce === "function" ? nonce as () => string : undefined;
}

/** 执行一次调用，按宿主的整理方式交回模型拿到的结果；不是浏览器命名空间的调用返回 null（同旧版）。 */
export async function handleBrowserDynamicTool(
  call: { namespace?: string; tool: string; arguments?: unknown },
  backends: BrowserToolBackends,
): Promise<DynamicToolResponse | null> {
  if (call.namespace !== "ftai_browser") return null;
  const args = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
    ? call.arguments as Record<string, unknown>
    : {};
  const names = declared(backends.chrome !== null).map((tool) => tool.name);
  const outcome = names.includes(call.tool)
    ? await runBrowserTool(call.tool as BrowserToolName, args, backends)
    : { kind: "error" as const, source: "tool" as const, code: "unknown_tool" };
  const fromChrome = backends.chrome !== null && (call.tool === "browser_open" ? args.browser === "chrome" : String(args.tabId ?? "").startsWith("external:"));
  const nonce = (fromChrome ? nonceOf(backends.chrome) : undefined) ?? nonceOf(backends.builtin) ?? (() => FALLBACK_NONCE);
  return browserToolResult(outcome, { nonce });
}

/** 宿主结果里用的说明（错误提示、「停下来问用户」等，只有英文一份）；工具与参数的说明在工具声明里。 */
export function browserToolPrompts(_locale?: string): typeof BROWSER_PROMPTS {
  return BROWSER_PROMPTS;
}

/** 宿主对一份结构化结果的整理，形状同旧版的 `{ success, contentItems }`。 */
export function browserToolResult(outcome: unknown, options: { nonce: () => string; locale?: string }): DynamicToolResponse {
  const result = browserToolResult_(outcome as Parameters<typeof browserToolResult_>[0], options.nonce);
  return {
    success: !result.failed,
    contentItems: result.parts.map((part) => (part.type === "text"
      ? { type: "inputText" as const, text: part.text }
      : { type: "inputImage" as const, imageUrl: part.dataUrl })),
  };
}

export { wrapUntrustedPageContent } from "./browser-host-result";
export { browserKindOfTabId as browserBackendOf } from "@shared/browser/agent/browser-agent-contract";
