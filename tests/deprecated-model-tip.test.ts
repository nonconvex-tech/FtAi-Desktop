import { describe, expect, it } from 'vitest'
import type { ModelCatalogView } from '@/services/provider.service'
import { deprecatedModelTarget } from '@/stores/react/deprecated-model-tip'

const model = (id: string, tags: ('recommended' | 'not_recommended')[] = []) => ({ id, name: id.toUpperCase(), reasoningEfforts: [], profile: { tags } })
function catalog(patch: Partial<ModelCatalogView> = {}): ModelCatalogView {
  return {
    providers: [{ name: 'ftai', displayName: 'FTAI', models: [model('old', ['not_recommended']), model('older', ['not_recommended']), model('new', ['recommended'])] }],
    defaultSelection: { providerName: 'ftai', model: 'old' },
    routeDefaultSelection: { providerName: 'ftai', model: 'new' },
    ...patch,
  }
}
const pick = (id: string) => ({ providerName: 'ftai', model: id })

describe('deprecatedModelTarget', () => {
  it('当前模型不推荐时引去路由给的默认模型；默认模型缺失、不在目录、同样不推荐或就是当前模型时不提示', () => {
    expect(deprecatedModelTarget(catalog(), pick('old'))).toEqual({ target: pick('new'), label: 'NEW' })
    expect(deprecatedModelTarget(catalog(), pick('new'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: undefined }), pick('old'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: pick('missing') }), pick('old'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: pick('older') }), pick('old'))).toBeNull()
    expect(deprecatedModelTarget(catalog({ routeDefaultSelection: pick('old') }), pick('old'))).toBeNull()
    // 不看用户上次用的 defaultSelection
    expect(deprecatedModelTarget(catalog({ defaultSelection: pick('older') }), pick('old'))?.target).toEqual(pick('new'))
  })
})
