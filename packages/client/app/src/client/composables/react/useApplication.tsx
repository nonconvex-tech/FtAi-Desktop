import { createContext, useContext, type PropsWithChildren } from 'react'
import type { ReactApplication } from '@/stores/react/application'

const ApplicationContext = createContext<ReactApplication | null>(null)
export function ApplicationProvider({ application, children }: PropsWithChildren<{ application: ReactApplication }>) {
  return <ApplicationContext.Provider value={application}>{children}</ApplicationContext.Provider>
}
/** 内部实现入口，不经 SDK 导出；插件只得到公开 hook 返回的最小值。 */
export function useApplication() {
  const application = useContext(ApplicationContext)
  if (!application) throw new Error('ApplicationProvider is required')
  return application
}
