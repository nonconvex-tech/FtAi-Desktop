import {vi} from 'vitest'
import {browserFixture} from './react-browser-bridge'
export type DomNode=HTMLElement
export type Placement={inViewport:boolean;left:number;top:number;width:number;height:number;opacity:string}
export function placementOf(root:HTMLElement,id:string,viewport:{width:number;height:number}):Placement|null {const n=root.querySelector<HTMLElement>(`[data-browser-tab-id="${id}"]`);if(!n)return null;const left=parseFloat(n.style.left),top=parseFloat(n.style.top),width=parseFloat(n.style.width),height=parseFloat(n.style.height);return {left,top,width,height,opacity:n.style.opacity,inViewport:left>=0&&top>=0&&left<viewport.width&&top<viewport.height}}
export function surfaceHost(rect:{left:number;top:number;width:number;height:number}){const el=document.createElement('div') as HTMLDivElement&{rect:typeof rect};el.rect={...rect};el.getBoundingClientRect=()=>({...el.rect,x:el.rect.left,y:el.rect.top,right:el.rect.left+el.rect.width,bottom:el.rect.top+el.rect.height,toJSON(){}});document.body.append(el);return el}
export function installBrowserGlobals(size:{width:number;height:number}){const resize=(width:number,height:number)=>{Object.defineProperties(window,{innerWidth:{configurable:true,value:width},innerHeight:{configurable:true,value:height}});browserFixture().runtime.syncGeometry()};vi.stubGlobal('ResizeObserver',class {observe(){}disconnect(){} });resize(size.width,size.height);return {setWindowSize:resize}}
export async function flushLayer(){for(let i=0;i<20;i++)await Promise.resolve();browserFixture().runtime.syncGeometry()}
