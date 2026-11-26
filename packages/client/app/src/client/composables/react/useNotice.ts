import { useStore } from 'zustand'
import type { NoticeController } from '@/stores/react/notices'

/** 组件只订阅提示，计时器和销毁归创建控制器的应用/页面所有者，StrictMode 不会重复建立资源。 */
export function useNotice(controller: NoticeController) {
  const notice = useStore(controller.store, state => state.notice)
  return { notice, showNotice: controller.showNotice, dismissNotice: controller.dismissNotice }
}
