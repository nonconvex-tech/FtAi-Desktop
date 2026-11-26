import { createContext, useContext, type ReactNode } from 'react'
import type { ReactShell } from '@/stores/react/shell'
const Context = createContext<ReactShell | null>(null)
export function ShellProvider({ shell, children }: { shell: ReactShell; children: ReactNode }) {
  return <Context.Provider value={shell}>{children}</Context.Provider>
}
export const useOptionalShell = () => useContext(Context)
export function useShell() {
  const shell = useOptionalShell()
  if (!shell) throw new Error('ShellProvider is required')
  return shell
}
