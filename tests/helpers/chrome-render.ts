import { createElement } from 'react'
import { BrowserSettings } from '@/components/react/settings/BrowserSettings'
import type { ExternalBrowserStatus } from '@shared/browser/external/protocol'
import { browserSettingsFixture } from './react-browser-settings'
import { renderFixture } from './react-render'

export async function chromeRender(status: ExternalBrowserStatus) {
  const ports=browserSettingsFixture()
  ports.chrome.status.mockResolvedValue({ok:true,data:status})
  const f=await renderFixture(ports)
  f.shell.openSettings('browserData')
  await f.render(createElement(BrowserSettings))
  const t=f.app.foundation.messages.t
  const rows=()=>[...f.el.querySelectorAll<HTMLElement>('.settings-row')]
  // 浏览器页还有内置浏览器的分组，Chrome 的断言只看自己这一组。
  const section=()=>[...f.el.querySelectorAll('section')].find(section=>section.querySelector('h3')?.textContent===t('settings.browserExtension.extension'))!
  const row=(key:string)=>rows().find(row=>row.querySelector('.font-medium')?.textContent===t('settings.browserExtension.guide.'+key))!
  return {...f,...ports,app:f.app,shell:f.shell,el:f.el,dispose:f.dispose,row,rows,section,t}
}
