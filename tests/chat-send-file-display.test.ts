// @vitest-environment jsdom
import { act, createElement as h } from 'react';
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
  it("文件预览的上限常量由 file-viewer.service 导出共用", () => {
    expect(MAX_BYTES).toBe(10 * 1024 * 1024);
  });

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
it('图片直接内嵌，说明在前、限高沿用公共 token，点击能打开真实灯箱',async()=>{
  const f = await fixture(); await f.renderItem(sendFileItem({paths:['/tmp/a.png'],caption:'说明'}));
  expect(f.el.querySelector('[data-send-file-caption]')?.textContent).toBe('说明');
  const image = f.el.querySelector('img')!; expect(image.src).toBe('data:image/png;base64,AAAA'); expect(image.className).toContain('max-h-(--transcript-tool-result-max-height)');
  await act(async()=>f.el.querySelector<HTMLButtonElement>('[data-send-file-image] button')!.click());
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
});
it('同一次调用的多张图片整组显示并共用灯箱：翻页、计数，不带下载键',async()=>{
  const f = await fixture(); await f.renderItem(sendFileItem({paths:['/tmp/a.png','/tmp/b.png']}));
  expect(f.el.querySelectorAll('[data-send-file-image]')).toHaveLength(2);
  await act(async()=>f.el.querySelector<HTMLButtonElement>('[data-send-file-image="/tmp/a.png"] button')!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('第 1 项，共 2 项'); expect(dialog.querySelector('[aria-label="下一张图片"]')).not.toBeNull(); expect(dialog.querySelector('[aria-label="下载图片"]')).toBeNull();
});
it('文件卡按实时大小展示，主体预览；两个系统动作独立且不重复触发预览',async()=>{
  const f = await fixture(), pdf='/tmp/季度报告.pdf', doc='/tmp/说明.md';
  f.files.stat.mockResolvedValueOnce({exists:true,isFile:true,isDirectory:false,sizeBytes:2048}).mockResolvedValueOnce({exists:true,isFile:true,isDirectory:false,sizeBytes:4096});
  await f.renderItem(sendFileItem({paths:[pdf,doc]}));
  const cards=[...f.el.querySelectorAll<HTMLElement>('[data-send-file-card]')]; expect(cards.map(card=>card.dataset.sendFileSize)).toEqual(['2048','4096']); expect(cards[0].textContent).toContain('2 KB'); expect(cards[0].textContent).toContain('季度报告.pdf');
  await act(async()=>cards[0].querySelector<HTMLButtonElement>('button')!.click()); expect(f.preview).toHaveBeenCalledWith(pdf,undefined); f.preview.mockClear();
  const open=cards[0].querySelector<HTMLButtonElement>('[data-send-file-action="open-system"]')!, reveal=cards[0].querySelector<HTMLButtonElement>('[data-send-file-action="reveal"]')!;
  expect(open.getAttribute('aria-label')).toBe('在默认应用中打开'); expect(reveal.getAttribute('aria-label')).toBe('打开所在文件夹');
  await act(async()=>{open.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));open.click()});
  await act(async()=>reveal.click());
  expect(f.services.content.links.open).toHaveBeenCalledWith({kind:'path',value:pdf}); expect(f.services.content.links.reveal).toHaveBeenCalledWith(pdf); expect(f.preview).not.toHaveBeenCalled();
});
it('超过读取上限的图片退回文件卡，不调用内容读取',async()=>{
  const f=await fixture(); await f.renderItem(sendFileItem({paths:['/tmp/huge.png'],result:{status:'ok',files:[{path:'/tmp/huge.png',kind:'image',size:MAX_BYTES+1}]}}));
  expect(f.el.querySelector('img')).toBeNull(); expect(f.el.querySelectorAll('[data-send-file-card]')).toHaveLength(1); expect(f.files.read).not.toHaveBeenCalled();
});
it('图片解码失败只将本张降为文件卡，其他图片和文件保留',async()=>{
  const f=await fixture(); await f.renderItem(sendFileItem({paths:['/tmp/bad.png','/tmp/healthy.png','/tmp/report.pdf']}));
  await act(async()=>f.el.querySelector('[data-send-file-image="/tmp/bad.png"] img')!.dispatchEvent(new Event('error')));
  expect([...f.el.querySelectorAll<HTMLElement>('[data-send-file-card]')].map(card=>card.dataset.sendFileCard)).toEqual(['/tmp/bad.png','/tmp/report.pdf']);
  expect(f.el.querySelector('[data-send-file-image="/tmp/healthy.png"] img')).not.toBeNull(); expect(f.el.querySelector('[data-send-file-card="/tmp/bad.png"]')?.textContent).toContain('2 KB');
});
it('已删除图片和文件在原位置显示缺失，失败工具整次不产出文件',async()=>{
  const f=await fixture(); f.files.read.mockResolvedValue({...imageSnapshot(),exists:false,isFile:false,base64:null} as never); f.files.stat.mockResolvedValue({exists:false,isFile:false,isDirectory:false,sizeBytes:0});
  await f.renderItem(sendFileItem({paths:['/tmp/gone.png','/tmp/gone.pdf']})); expect(f.el.querySelectorAll('[data-send-file-missing]')).toHaveLength(2); expect(f.el.textContent).toBe('文件已不存在文件已不存在'); expect(f.el.querySelector('img')).toBeNull();
  await f.renderItem(sendFileItem({paths:['/tmp/gone.png'],result:{status:'error'}})); expect(f.el.querySelector('[data-send-file-card]')).toBeNull(); expect(f.el.querySelector('img')).toBeNull();
});
it.each([['/tmp/outside.png','/tmp/outside.png'],['./shots/weekly.png','/Users/demo/work/shots/weekly.png'],['/Users/x/素材/a.png','/Users/x/素材/a.png'],['file:///Users/demo/work/a%20b.png','/Users/demo/work/a b.png']])('历史路径 %s 正确读取为 %s',async(path,expected)=>{
  const f=await fixture(); await f.renderItem(sendFileItem({paths:[path],result:null,caption:'   '})); expect(f.files.read).toHaveBeenCalledWith(expected); expect(f.el.querySelector('img')).not.toBeNull(); expect(f.el.querySelector('[data-send-file-caption]')).toBeNull();
});
