import { afterEach, expect, it, vi } from "vitest";
import { createWorkbench } from "@/stores/react/workbench";
import { createWorkspace } from "@/stores/react/workspace";
import { deferred, hostSession } from "./helpers/react-application";
import { workbenchFixture } from "./helpers/react-workbench";
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn());
  vi.unstubAllGlobals();
});
async function fixture() {
  const f = workbenchFixture(),
    workspace = createWorkspace(
      f.services.foundation.persistence,
      f.services.session,
      (key) => key,
    );
  await workspace.hydrate();
  workspace.applyCatalog({
    ready: true,
    sessions: [hostSession("a"), hostSession("b")],
    sideChats: [],
  });
  const w = createWorkbench(f.workbench, workspace);
  cleanup.push(() => {
    w.dispose();
    workspace.dispose();
  });
  return { ...f, w, workspace };
}
it('应用销毁关闭当前文档，打开期间销毁的迟到文档也立即释放',async()=>{
  const f=await fixture(),wait=deferred<import('@/services/document-preview.service').DocumentPreview>(),close=vi.fn();f.mocks.documents.open.mockReturnValue(wait.promise);const p=f.w.document('/a.pdf',new AbortController().signal);f.w.dispose();wait.resolve({kind:'pdf',renderable:true,pages:[],render:vi.fn(),close});await expect(p).rejects.toBeDefined();expect(close).toHaveBeenCalledOnce()
})
