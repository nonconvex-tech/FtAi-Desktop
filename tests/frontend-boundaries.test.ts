import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,symlinkSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'
import {classifyCompilerOutput} from '../scripts/dev/typecheck-output.mjs'
const require=createRequire(import.meta.url), repo=process.cwd()
function fixture(files:Record<string,string>){const dir=mkdtempSync(join(tmpdir(),'ftai-boundary-'));for(const [name,text] of Object.entries(files)){const path=join(dir,name);mkdirSync(resolve(path,'..'),{recursive:true});writeFileSync(path,text)}return dir}
it('真实tsc文件清单抓住三个程序的相对路径和别名越界，允许共享纯类型',()=>{
  const cases=[['packages/client/app/src/client/main.ts','apps/electron/secret.ts','@other','apps/electron/'],['apps/electron/main.ts','packages/client/app/src/client/secret.ts','@other','packages/client/app/src/client/'],['packages/shared/main.ts','apps/electron/secret.ts','@other','apps/electron/']]
  for(const [entry,target,specifier,forbidden] of cases){const dir=fixture({[entry]:`import type {Value} from '${specifier}'; export type X=Value`,[target]:'export type Value=string','tsconfig.json':JSON.stringify({compilerOptions:{noEmit:true,skipLibCheck:true,types:[],module:'ESNext',moduleResolution:'bundler',paths:{[specifier]:['./'+target]}},files:[entry]})});try{const result=spawnSync(process.execPath,[require.resolve('typescript/bin/tsc'),'-p',join(dir,'tsconfig.json'),'--noEmit','--listFiles','--pretty','false'],{encoding:'utf8'});expect(result.status,result.stdout).toBe(0);expect(classifyCompilerOutput(result.stdout,dir,[forbidden]).violations).toEqual([target])}finally{rmSync(dir,{recursive:true,force:true})}}
})
it('实际依赖巡检拒绝反向分层、跨插件、SDK内部泄露及shared/宿主UI依赖，不按规则正则模拟结果',()=>{
  const files={
    'packages/client/app/src/client/lib/bad.ts':"import type {V} from '../stores/store'; export type X=V",
    'packages/client/app/src/client/stores/store.ts':'export type V=string',
    'packages/plugins/a/src/client/bad.ts':"import '../../../b/src/index'",
    'packages/plugins/b/src/index.ts':'export const x=1',
    'packages/plugin-sdk/src/leak.ts':"export * from '../../client/app/src/client/stores/store'",
    'packages/shared/ui.ts':"import {useState} from 'react'; export {useState}",
    'packages/plugins/a/src/ui.ts':"import {createStore} from 'zustand/vanilla'; export {createStore}",
    'packages/plugins/a/src/client/old.ts':"import 'vue'",
    'tsconfig.json':JSON.stringify({compilerOptions:{module:'ESNext',moduleResolution:'bundler',jsx:'react-jsx',skipLibCheck:true}}),
  };const dir=fixture(files);try{writeFileSync(join(dir,'.dependency-cruiser.cjs'),readFileSync(join(repo,'.dependency-cruiser.cjs')));symlinkSync(join(repo,'node_modules'),join(dir,'node_modules'),'dir');const run=spawnSync(process.execPath,[join(repo,'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),'packages','--config',join(dir,'.dependency-cruiser.cjs'),'--output-type','json'],{cwd:dir,encoding:'utf8'});expect(run.error).toBeUndefined();const report=JSON.parse(run.stdout);expect(report.summary.advisedExitCode).toBeGreaterThan(0);const rejected=spawnSync(process.execPath,[join(repo,'node_modules/dependency-cruiser/bin/dependency-cruiser.mjs'),'packages','--config',join(dir,'.dependency-cruiser.cjs')],{cwd:dir,encoding:'utf8'});expect(rejected.status,rejected.stdout+rejected.stderr).toBeGreaterThan(0);const names=new Set(report.summary.violations.map((v:{rule:{name:string}})=>v.rule.name));for(const rule of ['foundation-depends-on-foundation','plugins-isolated','plugin-sdk-standalone','shared-without-ui-runtime','host-side-without-ui','no-retired-vue-client'])expect(names).toContain(rule)}finally{rmSync(dir,{recursive:true,force:true})}
})
