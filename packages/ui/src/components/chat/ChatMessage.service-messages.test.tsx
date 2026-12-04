/**
 * Служебные записи ядра (`role:'user'`, но не реплика человека) — **табличный
 * гейт** по единому списку `SERVICE_USER_MESSAGE_TYPES`
 * (`@itphx/synth-shared/types`).
 *
 * Репорт владельца: запись `subagent_resumed_result` («Resumed subagent "fixer"
 * failed: <task_result>…</task_result>») рисовалась правым пузырём пользователя
 * с шапкой «Subagent» и сырым XML в теле. Причина — свой список маркеров в
 * `ChatMessage.tsx`, разъехавшийся с ядром.
 *
 * Гейт держит инвариант: **любой** тип из общего списка рисуется системным
 * блоком (`Notice`, `role="group"`), а не пузырём человека. Новый тип в ядре
 * попадает под общий фоллбек и не требует правки UI — но требует фикстуры
 * здесь (иначе тест упадёт с «нет фикстуры»).
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

// persist (zustand) в useUIStore пишет в localStorage — в Node/vitest его нет.
vi.hoisted(() => {
  const data = new Map<string, string>()
  const ls = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
    clear: () => {
      data.clear()
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: ls, configurable: true })
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', { value: ls, configurable: true })
  }
})

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

import { SERVICE_USER_MESSAGE_TYPES } from '@itphx/synth-shared/types'
import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { dict as ruDict } from '@/lib/i18n/messages/ru'
import { ChatMessage } from './ChatMessage'
import { useAgentsStore } from '@/stores/agentsStore'
import type { MessageData } from '@/stores/chatStore'

function makeMessage(partial: Partial<MessageData>): MessageData {
  return {
    index: 0,
    role: 'user',
    content: '',
    disabled: false,
    pinned: false,
    hidden: false,
    created_at: '2026-12-02T10:00:00Z',
    ...partial,
  }
}

const roots: Array<{ root: Root; container: HTMLElement }> = []

async function renderChat(
  message: MessageData,
  props: Partial<React.ComponentProps<typeof ChatMessage>> = {},
): Promise<HTMLElement> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <ChatMessage
          message={message}
          onCopy={() => {}}
          onToggle={() => {}}
          onPin={() => {}}
          onDelete={() => {}}
          onRetry={() => {}}
          onDebug={() => {}}
          onFork={() => {}}
          {...props}
        />
      </I18nProvider>,
    )
  })
  return container
}

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
  useAgentsStore.setState({ agents: [] })
})

/** Пузырь человека: контейнер `data-role="user"` с внутренним `data-bubble`. */
function userBubble(container: HTMLElement): Element | null {
  return container.querySelector('[data-role="user"] [data-bubble]')
}

/** Системный блок (`Notice`). */
function noticeGroup(container: HTMLElement): HTMLElement | null {
  return container.querySelector('[role="group"]') as HTMLElement | null
}

/**
 * Фикстуры по типам: `author` — как его ставит ядро, `content` — как в
 * истории, `metadata` — реальные поля записи, `label` — ожидаемая подпись
 * блока (она всегда в DOM, в отличие от свёрнутого тела карточки).
 */
interface Fixture {
  author: string
  content: string
  metadata: Record<string, unknown>
  label: string
  /** Тело, которое обязано быть видно в блоке (если оно не свёрнуто). */
  body?: string
  /**
   * Тестовый хук блока (`Notice.testId`) — только у веток, добавленных вместе
   * с общим фоллбеком (у старых веток хука нет, и это не регресс).
   */
  testId?: string
}

const FIXTURES: Record<string, Fixture> = {
  // ADR-111/ADR-113: завершение фонового прогона (тело — свёрнутая карточка).
  background_run_result: {
    author: 'System',
    content: '<process processID="proc_1" state="exited" command="npm test">\n5 passed\n</process>',
    metadata: {
      type: 'background_run_result',
      kind: 'process',
      state: 'completed',
      command: 'npm test',
    },
    label: 'Фоновый процесс · npm test · завершён',
  },
  // PROP-141 (Часть B): срабатывание таймера.
  timer_fired: {
    author: 'Timer',
    content: '<timer id="tmr_1">\nпроверить сборку\n</timer>',
    metadata: { type: 'timer_fired', timer_name: 'утро', comment: 'проверить сборку' },
    label: 'Таймер · утро',
    body: 'проверить сборку',
  },
  // PROP-141 (Часть D): перенос сессии между проектами.
  session_moved: {
    author: 'Session',
    content: 'Сессия перенесена',
    metadata: { type: 'session_moved', effects: [] },
    label: 'Сессия перенесена',
  },
  // ADR-150: durable-запись причины остановки хода.
  execution_stopped: {
    author: 'System',
    content: [
      '<execution_stopped reason="provider_error" error_type="rate_limit" retryable="true" attempts="3">',
      'RateLimitError: Request rate limit exceeded',
      '</execution_stopped>',
    ].join('\n'),
    metadata: { type: 'execution_stopped', reason: 'provider_error' },
    label: 'Остановлено: ошибка провайдера',
  },
  // ADR-041 × task: диагностика повторного пустого ответа саб-агента.
  empty_response_notice: {
    author: 'System',
    content: 'Пустой ответ модели (попытка 1 из 2): сократи вывод и разбей работу на части',
    metadata: { type: 'empty_response_notice', attempt: 1, max_attempts: 2 },
    label: 'Пустой ответ модели — повтор',
    body: 'сократи вывод',
    testId: 'service-empty-response',
  },
  // ADR-041 × continuation: инструкция продолжить после лимита вывода.
  output_limit_notice: {
    author: 'System',
    content: '[OUTPUT LIMIT] Ответ упёрся в лимит вывода — продолжение 1 из 2',
    metadata: { type: 'output_limit_notice', attempt: 1, max: 2 },
    label: 'Продолжение после лимита вывода',
    body: 'продолжение 1 из 2',
    testId: 'service-output-limit',
  },
  // ADR-149: результат возобновления саб-агента (репорт владельца).
  subagent_resumed_result: {
    author: 'Subagent',
    content: 'Resumed subagent "fixer" failed: TypeError: fetch failed',
    metadata: {
      type: 'subagent_resumed_result',
      agent_role: 'fixer',
      resume_status: 'failed',
      child_session_id: 'child-1',
    },
    label: 'Саб-агент · fixer · ошибка',
    body: 'TypeError: fetch failed',
    testId: 'service-subagent-resumed',
  },
  // ADR-149: служебное сообщение-продолжение после «Стопа»/падения.
  resume_notice: {
    author: 'System',
    content: 'Работа продолжена после остановки',
    metadata: { type: 'resume_notice', stream_id: 's1' },
    label: 'Продолжение работы',
    body: 'Работа продолжена после остановки',
    testId: 'service-resume-notice',
  },
  // ADR-155 (аддендум): ответ на вопрос получен после восстановления —
  // служебная реплика, поднимающая ход, а не слова человека. Тело блока —
  // человеческий текст (`chat.notice.questionAnswerNoticeBody`), а не
  // машинный конверт `questionanswer.notice` (тот уходит модели).
  question_answer_notice: {
    author: 'System',
    content:
      '[ОТВЕТ НА ВОПРОС] Пользователь ответил на вопрос выше. Продолжай работу с учётом этих ответов.',
    metadata: {
      type: 'question_answer_notice',
      stream_id: 's1',
      i18n: {
        key: 'question.answer.notice',
        params: {},
      },
    },
    label: 'Ответ на вопрос получен',
    body: 'Пользователь ответил на вопрос — продолжаю работу с учётом ответов.',
    testId: 'service-question-answer-notice',
  },
}

describe('ChatMessage: служебные записи ядра — табличный гейт', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    useAgentsStore.setState({ agents: [] })
  })

  it('фикстуры покрывают весь SERVICE_USER_MESSAGE_TYPES', () => {
    // Новый тип служебной записи в ядре обязан получить фикстуру: иначе гейт
    // молча перестал бы проверять именно этот тип.
    expect(Object.keys(FIXTURES).sort()).toEqual([...SERVICE_USER_MESSAGE_TYPES].sort())
  })

  for (const type of SERVICE_USER_MESSAGE_TYPES) {
    it(`${type} → системный блок, а не пузырь человека`, async () => {
      const fixture = FIXTURES[type]
      expect(fixture, `нет фикстуры для типа ${type}`).toBeDefined()

      const container = await renderChat(
        makeMessage({
          id: `m-${type}`,
          role: 'user',
          author: fixture.author,
          content: fixture.content,
          metadata: fixture.metadata,
        }),
      )

      // Главное: правого пузыря пользователя нет.
      expect(userBubble(container)).toBeNull()
      expect(container.querySelector('.items-end')).toBeNull()

      // Текст отрисован в системном блоке.
      const group = noticeGroup(container)
      expect(group).not.toBeNull()
      // У новых веток есть тестовый хук (`Notice.testId`).
      if (fixture.testId) {
        expect(group!.getAttribute('data-testid')).toBe(fixture.testId)
      }
      expect(group!.textContent).toContain(fixture.label)
      if (fixture.body) {
        expect(group!.textContent).toContain(fixture.body)
      }
    })
  }
})

describe('ChatMessage: результат возобновления саб-агента (ADR-149)', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    useAgentsStore.setState({ agents: [] })
  })

  it('историческая запись с сырым конвертом <task_result> — конверт не виден, причина видна', async () => {
    const content = [
      'Resumed subagent "fixer" failed: <task_result>',
      '<summary>Subtask: Фиксы по ревью: D1–D4</summary>',
      '<status>error</status>',
      '<child_session_id>mx53s05r-219-smxvncj3</child_session_id>',
      '<attempts>3</attempts> Subagent execution error "fixer" after 3 attempt(s): TypeError: fetch failed',
      '</task_result>',
    ].join('\n')

    const container = await renderChat(
      makeMessage({
        id: 'resumed-raw',
        role: 'user',
        author: 'Subagent',
        content,
        metadata: {
          type: 'subagent_resumed_result',
          agent_role: 'fixer',
          resume_status: 'failed',
          child_session_id: 'mx53s05r-219-smxvncj3',
        },
      }),
    )

    expect(userBubble(container)).toBeNull()
    const group = noticeGroup(container)!
    expect(group.textContent).toContain('Саб-агент · fixer · ошибка')
    // Машинный конверт в ленту не попадает.
    expect(container.textContent).not.toContain('<task_result>')
    expect(container.textContent).not.toContain('</task_result>')
    expect(container.textContent).not.toContain('<child_session_id>')
    expect(container.textContent).not.toContain('mx53s05r-219-smxvncj3')
    expect(container.textContent).not.toContain('<summary>')
    // Человеческая причина провала остаётся.
    expect(container.textContent).toContain('Subagent execution error "fixer"')
    expect(container.textContent).toContain('TypeError: fetch failed')
  })

  it('состояния completed/aborted — свои подписи', async () => {
    const completed = await renderChat(
      makeMessage({
        id: 'resumed-ok',
        role: 'user',
        author: 'Subagent',
        content: 'Resumed subagent "fixer" completed: готово',
        metadata: { type: 'subagent_resumed_result', agent_role: 'fixer', resume_status: 'completed' },
      }),
    )
    expect(noticeGroup(completed)!.textContent).toContain('Саб-агент · fixer · завершён')

    const aborted = await renderChat(
      makeMessage({
        id: 'resumed-abort',
        role: 'user',
        author: 'Subagent',
        content: 'Resumed subagent "fixer" aborted',
        metadata: { type: 'subagent_resumed_result', agent_role: 'fixer', resume_status: 'aborted' },
      }),
    )
    expect(noticeGroup(aborted)!.textContent).toContain('Саб-агент · fixer · остановлен')
  })

  it('completed с metadata.i18n — тело = выжимка отчёта, без машинного префикса; есть «Открыть сессию»', async () => {
    const container = await renderChat(
      makeMessage({
        id: 'resumed-i18n',
        role: 'user',
        author: 'Subagent',
        // `content` — машинно-полная форма для модели (английский шаблон + отчёт).
        content: 'Resumed subagent "fixer" completed. Result:\n\nГотово. Отчёт: длинный текст',
        metadata: {
          type: 'subagent_resumed_result',
          agent_role: 'fixer',
          resume_status: 'completed',
          child_session_id: 'child-42',
          i18n: {
            key: 'task.resume_result',
            params: { type: 'fixer', summary: 'Готово. Отчёт: длинный текст' },
          },
        },
      }),
    )
    expect(userBubble(container)).toBeNull()
    const group = noticeGroup(container)!
    // Тело — только выжимка: английский шаблон движка и полный отчёт ребёнка
    // в ленте родителя не дублируются (полный текст — в сессии ребёнка).
    expect(group.textContent).toContain('Готово. Отчёт: длинный текст')
    expect(group.textContent).not.toContain('Resumed subagent')
    expect(group.textContent).not.toContain('Result:')
    // Действие ведёт в сессию ребёнка.
    const open = Array.from(group.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Открыть сессию',
    )
    expect(open).toBeDefined()
  })

  it('без agent_role имя берётся из автора записи', async () => {
    const container = await renderChat(
      makeMessage({
        id: 'resumed-no-role',
        role: 'user',
        author: 'Subagent',
        content: 'Resumed subagent failed',
        metadata: { type: 'subagent_resumed_result', resume_status: 'failed' },
      }),
    )
    expect(noticeGroup(container)!.textContent).toContain('Саб-агент · Subagent · ошибка')
  })
})

describe('ChatMessage: результат пайплайна (ADR-101 §9)', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    useAgentsStore.setState({ agents: [] })
  })

  it('role:user + author:Pipeline + metadata.pipeline → системный блок', async () => {
    const container = await renderChat(
      makeMessage({
        id: 'pipeline-1',
        role: 'user',
        author: 'Pipeline',
        content: 'Пайплайн «Сборка» (pl_1@3) завершён.\n\nготово',
        metadata: { pipeline: { runId: 'run_1', pipelineId: 'pl_1', version: 3 } },
      }),
    )

    expect(userBubble(container)).toBeNull()
    const group = noticeGroup(container)!
    expect(group.textContent).toContain('Пайплайн · pl_1 · завершён')
    expect(group.textContent).toContain('готово')
  })
})

describe('ChatMessage: общий фоллбек служебных записей', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    useAgentsStore.setState({ agents: [] })
  })

  afterEach(() => {
    // Список — общий с ядром; тестовый тип из него убираем, иначе он «протёк»
    // бы в табличный гейт выше (порядок describe-блоков в файле).
    SERVICE_USER_MESSAGE_TYPES.delete('future_service_notice')
  })

  it('новый тип из SERVICE_USER_MESSAGE_TYPES без своей ветки → «Системное сообщение»', async () => {
    // Ровно тот случай, ради которого фоллбек и нужен: тип добавлен в ядре
    // (общий список), ветки рендера в UI ещё нет.
    SERVICE_USER_MESSAGE_TYPES.add('future_service_notice')

    const container = await renderChat(
      makeMessage({
        id: 'future-service',
        role: 'user',
        author: 'System',
        content: 'служебный текст движка',
        metadata: { type: 'future_service_notice' },
      }),
    )

    expect(userBubble(container)).toBeNull()
    const group = noticeGroup(container)!
    expect(group.textContent).toContain('Системное сообщение')
    expect(group.textContent).toContain('служебный текст движка')
  })

  it('фоллбек вырезает машинный конверт <task_result> из тела', async () => {
    SERVICE_USER_MESSAGE_TYPES.add('future_service_notice')

    const container = await renderChat(
      makeMessage({
        id: 'future-service-envelope',
        role: 'user',
        author: 'System',
        content: [
          '<task_result>',
          '<status>error</status>',
          '<child_session_id>c-1</child_session_id>',
          'Subagent execution error "fixer" after 3 attempt(s): TypeError: fetch failed',
          '</task_result>',
        ].join('\n'),
        metadata: { type: 'future_service_notice' },
      }),
    )

    expect(userBubble(container)).toBeNull()
    const group = noticeGroup(container)!
    expect(group.textContent).toContain('Системное сообщение')
    expect(container.textContent).not.toContain('<task_result>')
    expect(container.textContent).not.toContain('<child_session_id>')
    expect(container.textContent).toContain('TypeError: fetch failed')
  })
})

describe('ChatMessage: регресс-защита — steer и ephemeral остаются пузырями', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'ru', dictionary: ruDict, loadingLocale: null })
    useAgentsStore.setState({ agents: [] })
  })

  it('steer-инъекция (metadata.steer) — обычный пузырь человека', async () => {
    const container = await renderChat(
      makeMessage({
        id: 'steer-1',
        role: 'user',
        content: 'поправка по ходу',
        metadata: { steer: true },
      }),
    )
    expect(userBubble(container)).not.toBeNull()
    expect(noticeGroup(container)).toBeNull()
  })

  it('ephemeral-сообщение — обычный пузырь человека', async () => {
    const container = await renderChat({
      ...makeMessage({ id: 'ephemeral-1', role: 'user', content: 'ответ локальной команды' }),
      ephemeral: true,
    } as MessageData)
    expect(userBubble(container)).not.toBeNull()
    expect(noticeGroup(container)).toBeNull()
  })

  it('обычная реплика человека — пузырь, не Notice', async () => {
    const container = await renderChat(
      makeMessage({ id: 'plain-1', role: 'user', content: 'привет' }),
    )
    expect(userBubble(container)).not.toBeNull()
    expect(noticeGroup(container)).toBeNull()
  })
})
