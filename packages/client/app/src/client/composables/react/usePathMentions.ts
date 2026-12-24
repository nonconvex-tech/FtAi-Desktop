import { useEffect, useMemo, useState } from 'react'
import type { WorkspaceMention } from '@/lib/workspace-mentions'
import { useApplication } from './useApplication'

interface PathMentions {
  paths: readonly WorkspaceMention[]
  status: 'idle' | 'loading' | 'failed'
}

/** 工作目录里匹配查询词的文件与文件夹；没有工作目录时不查。查询词变化或收起菜单时取消上一次搜索。 */
export function usePathMentions(cwd: string, query: string): PathMentions {
  const { composer } = useApplication()
  const lookup = useMemo(() => composer.createPathLookup(), [composer])
  const [result, setResult] = useState<PathMentions>({ paths: [], status: cwd ? 'loading' : 'idle' })
  useEffect(() => {
    if (!cwd) {
      setResult({ paths: [], status: 'idle' })
      return
    }
    let stale = false
    const settle = (next: PathMentions) => { if (!stale) setResult(next) }
    settle({ paths: [], status: 'loading' })
    const timer = setTimeout(
      () => {
        void lookup.search(cwd, query).then(
          (paths) => { if (paths) settle({ paths, status: 'idle' }) },
          () => settle({ paths: [], status: 'failed' }),
        )
      },
      // 列一层目录很快；搜索等打字停一下
      query && !query.endsWith('/') ? 150 : 0,
    )
    return () => {
      stale = true
      clearTimeout(timer)
      lookup.cancel()
    }
  }, [cwd, query, lookup])
  return result
}
