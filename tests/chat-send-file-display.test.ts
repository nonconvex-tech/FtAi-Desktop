// @vitest-environment jsdom
import { createElement as h } from 'react';
import { Tool } from '@/components/react/chat/Blocks';
import { renderFixture } from './helpers/react-render';
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatItem } from "@/types";
import * as sendFileDisplay from "@/lib/send-file-display";
import * as fileViewerServiceModule from "@/services/file-viewer.service";

const { sendFileDisplayPayload } = sendFileDisplay;

const MAX_BYTES = (fileViewerServiceModule as unknown as { MAX_FILE_VIEW_BYTES?: number })
  .MAX_FILE_VIEW_BYTES ?? Number.NaN;

function sendFileItem(options: {
  paths: string[];
  caption?: string;
  result?: Record<string, unknown> | string | null;
}): ChatItem {
  const result = options.result === undefined
    ? {
        status: "ok",
        files: options.paths.map((path, index) => ({
          path,
          kind: /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(path) ? "image" : "file",
          size: 1024 + index,
        })),
      }
    : options.result;
  return {
    type: "dynamicToolCall",
    id: "call-send-file",
    namespace: "ftai_app",
    tool: "send_file",
    arguments: {
      paths: options.paths,
      ...(options.caption === undefined ? {} : { caption: options.caption }),
    },
    status: "completed",
    durationMs: 12,
    success: true,
    contentItems: result === null
      ? null
      : [{ type: "inputText", text: typeof result === "string" ? result : JSON.stringify(result) }],
  } as ChatItem;
}

function imageSnapshot(base64 = "AAAA", mimeType = "image/png") {
  return {
    exists: true,
    isDirectory: false,
    isFile: true,
    text: null,
    base64,
    mimeType,
    tooLarge: false,
    sizeBytes: 4,
  };
}

describe("sendFileDisplayPayload", () => {
  it("读取成功结果里的 caption 与文件清单", () => {
    const item = sendFileItem({
      paths: ["/Users/demo/work/a.png", "/Users/demo/work/report.pdf"],
      caption: "  看一下  ",
    });
    expect(sendFileDisplayPayload(item)).toEqual({
      caption: "看一下",
      files: [
        { path: "/Users/demo/work/a.png", kind: "image", size: 1024 },
        { path: "/Users/demo/work/report.pdf", kind: "file", size: 1025 },
      ],
    });
  });

  it("历史里没有结构化结果时按工具参数里的路径重建并推断类型", () => {
    const item = sendFileItem({ paths: ["/Users/demo/work/a.png", "/Users/demo/work/report.pdf"], result: null });
    expect(sendFileDisplayPayload(item)).toEqual({
      caption: null,
      files: [
        { path: "/Users/demo/work/a.png", kind: "image", size: null },
        { path: "/Users/demo/work/report.pdf", kind: "file", size: null },
      ],
    });
  });

  it("结果损坏时同样按参数里的路径重建", () => {
    for (const result of ["not-json", { status: "ok" }, { status: "ok", files: "broken" }]) {
      const item = sendFileItem({ paths: ["/Users/demo/work/a.png"], result });
      expect(sendFileDisplayPayload(item)).toEqual({
        caption: null,
        files: [{ path: "/Users/demo/work/a.png", kind: "image", size: null }],
      });
    }
  });

  it("caption 去首尾空白，空字符串当作没有说明", () => {
    const item = sendFileItem({ paths: ["/Users/demo/work/a.png"], caption: "   " });
    expect(sendFileDisplayPayload(item)).toEqual({
      caption: null,
      files: [{ path: "/Users/demo/work/a.png", kind: "image", size: 1024 }],
    });
  });

  it("历史里没有结构化结果时，相对路径按对话工作目录解析", () => {
    const item = sendFileItem({ paths: ["./shots/a.png", "../report.pdf"], result: null });
    expect(sendFileDisplayPayload(item, "/Users/demo/work")).toEqual({
      caption: null,
      files: [
        { path: "/Users/demo/work/shots/a.png", kind: "image", size: null },
        { path: "/Users/demo/report.pdf", kind: "file", size: null },
      ],
    });
  });

  it("失败调用不产出可展示文件（整次失败一张都不显示）", () => {
    const item = sendFileItem({
      paths: ["/Users/demo/work/a.png", "/Users/demo/work/gone.png"],
      result: { status: "error", code: "send_file_not_found", path: "/Users/demo/work/gone.png" },
    });
    expect(sendFileDisplayPayload(item)).toBeNull();
  });

  it("非 send_file 调用返回 null", () => {
    const item = { ...sendFileItem({ paths: [] }), tool: "automation_update" } as ChatItem;
    expect(sendFileDisplayPayload(item)).toBeNull();
  });
});

const cleanup: (()=>Promise<void>)[] = [];
afterEach(async()=>{ for (const dispose of cleanup.splice(0)) await dispose(); });
async function fixture() {
  const f = await renderFixture(); cleanup.push(f.dispose);
  f.services.content.files.read.mockResolvedValue(imageSnapshot() as never);
  f.services.content.files.stat.mockResolvedValue({exists:true,isFile:true,isDirectory:false,sizeBytes:2048});
  const preview = vi.spyOn(f.app.content,'previewFile').mockResolvedValue(undefined);
  return {...f, preview, files:f.services.content.files, renderItem:(item:ChatItem)=>f.render(h(Tool,{item,cwd:'/Users/demo/work'}))};
}
it('超过读取上限的图片退回文件卡，不调用内容读取',async()=>{
  const f=await fixture(); await f.renderItem(sendFileItem({paths:['/tmp/huge.png'],result:{status:'ok',files:[{path:'/tmp/huge.png',kind:'image',size:MAX_BYTES+1}]}}));
  expect(f.el.querySelector('img')).toBeNull(); expect(f.el.querySelectorAll('[data-send-file-card]')).toHaveLength(1); expect(f.files.read).not.toHaveBeenCalled();
});
it.each([['/tmp/outside.png','/tmp/outside.png'],['./shots/weekly.png','/Users/demo/work/shots/weekly.png'],['/Users/x/素材/a.png','/Users/x/素材/a.png'],['file:///Users/demo/work/a%20b.png','/Users/demo/work/a b.png']])('历史路径 %s 正确读取为 %s',async(path,expected)=>{
  const f=await fixture(); await f.renderItem(sendFileItem({paths:[path],result:null,caption:'   '})); expect(f.files.read).toHaveBeenCalledWith(expected); expect(f.el.querySelector('img')).not.toBeNull(); expect(f.el.querySelector('[data-send-file-caption]')).toBeNull();
});
