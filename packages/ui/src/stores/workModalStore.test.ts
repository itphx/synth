import { beforeEach, describe, expect, it } from 'vitest'

import { useWorkModalStore } from './workModalStore'

describe('workModalStore — разовый запрос WorkModal (ADR-166 §5)', () => {
  beforeEach(() => {
    useWorkModalStore.setState({ request: null })
  })

  it('requestWorkModal(tab): сохраняет вкладку и растит nonce на каждое нажатие', () => {
    useWorkModalStore.getState().requestWorkModal('board')
    expect(useWorkModalStore.getState().request).toEqual({ tab: 'board', nonce: 1 })

    useWorkModalStore.getState().requestWorkModal('board')
    expect(useWorkModalStore.getState().request).toEqual({ tab: 'board', nonce: 2 })

    useWorkModalStore.getState().requestWorkModal('journal')
    expect(useWorkModalStore.getState().request).toEqual({ tab: 'journal', nonce: 3 })
  })

  it('resetRequest(): сбрасывает запрос', () => {
    useWorkModalStore.getState().requestWorkModal('board')
    useWorkModalStore.getState().resetRequest()
    expect(useWorkModalStore.getState().request).toBeNull()
  })
})
