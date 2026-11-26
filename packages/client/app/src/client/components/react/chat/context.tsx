import { createContext, useContext, type PropsWithChildren } from 'react'
import type { FeatureHost } from '@/stores/react/feature-host'
const Context = createContext<FeatureHost | null>(null)
export function ChatFeatures({ host, children }: PropsWithChildren<{ host: FeatureHost }>) { return <Context.Provider value={host}>{children}</Context.Provider> }
export function useChatFeatures() { const host = useContext(Context); if (!host) throw Error('ChatFeatures is required'); return host }
