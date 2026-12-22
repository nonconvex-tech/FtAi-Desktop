import { useCallback, useLayoutEffect } from 'react'
import { useApplication } from '@/composables/react/useApplication'

/** 层永不放进 hidden/inert 的主内容；StrictMode 只重复几何观察，Guest 由应用销毁。 */
export function BrowserLayer({ visible }: { visible: boolean }) {
  const { browserRuntime } = useApplication()
  const bind = useCallback((element: HTMLDivElement | null) => { if (element) browserRuntime.setLayer(element) }, [browserRuntime])
  useLayoutEffect(() => {
    const sync = () => browserRuntime.scheduleSyncGeometry()
    window.addEventListener('resize', sync)
    return () => { window.removeEventListener('resize', sync) }
  }, [browserRuntime])
  useLayoutEffect(() => { browserRuntime.syncGeometry() }, [browserRuntime, visible])
  return <div ref={bind} data-react-browser-layer className="pointer-events-none" />
}
