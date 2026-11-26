import {describe,expect,it,vi} from 'vitest'
import {adjacentFullViewItem} from '@/lib/workspace-layout'
import {resolveOpenTarget} from '@/lib/open-target'
import {workbenchPreferencesService} from '@/services/workbench-preferences.service'
describe("完整视图的左右切换", () => {
  const tabIds = ["a", "b"];

  it("主视图固定在最前，与内容标签一起两端循环", () => {
    expect(adjacentFullViewItem(tabIds, "a", true, 1)).toEqual({ kind: "tab", id: "a" });
    expect(adjacentFullViewItem(tabIds, "a", false, 1)).toEqual({ kind: "tab", id: "b" });
    expect(adjacentFullViewItem(tabIds, "b", false, 1)).toEqual({ kind: "main" });
    expect(adjacentFullViewItem(tabIds, "a", true, -1)).toEqual({ kind: "tab", id: "b" });
    expect(adjacentFullViewItem(tabIds, "a", false, -1)).toEqual({ kind: "main" });
  });

  it("活动标签已不在列表里时从主视图起算", () => {
    expect(adjacentFullViewItem(tabIds, "gone", false, 1)).toEqual({ kind: "tab", id: "a" });
    expect(adjacentFullViewItem(tabIds, null, false, -1)).toEqual({ kind: "tab", id: "b" });
  });
});

it('打开位置按id命中，目标暂时不可用时临时退到首项，空列表无目标',()=>{const targets=[{id:'vscode',label:'Visual Studio Code'},{id:'finder',label:'Finder'}];expect(resolveOpenTarget(targets,'finder')?.label).toBe('Finder');expect(resolveOpenTarget(targets,'missing')?.id).toBe('vscode');expect(resolveOpenTarget([],'finder')).toBeNull()})

it('文件与工作区打开方式沿原键独立读写',()=>{const storage=new Map([['ftai.workspace-open-target','vscode'],['ftai.file-open-target','app:Pages']]);vi.stubGlobal('localStorage',{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value)});try{expect(workbenchPreferencesService.read()).toMatchObject({workspaceOpenTarget:'vscode',fileOpenTarget:'app:Pages'});workbenchPreferencesService.writeWorkspaceOpenTarget('finder');expect(workbenchPreferencesService.read()).toMatchObject({workspaceOpenTarget:'finder',fileOpenTarget:'app:Pages'});workbenchPreferencesService.writeFileOpenTarget('app:Preview');expect(storage.get('ftai.workspace-open-target')).toBe('finder');expect(storage.get('ftai.file-open-target')).toBe('app:Preview')}finally{vi.unstubAllGlobals()}})
