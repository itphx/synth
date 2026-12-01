import { describe, it, expect, afterEach, beforeEach, vi, type MockInstance } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'
import { SYNTH_VERSION } from '@itphx/synth-shared/version'

const mocks = vi.hoisted(() => ({
  notify: vi.fn(),
  confirm: vi.fn(async () => true),
}))

vi.mock('@/hooks/useNotification', () => ({
  useNotification: () => ({ notify: mocks.notify }),
}))
vi.mock('@/lib/confirm', () => ({ confirm: mocks.confirm }))

import { I18nProvider, useI18nStore } from '@/lib/i18n'
import { TooltipProvider } from '@/components/ui/tooltip'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { synthApi } from '@/lib/api/synthApi'
import {
  updatesApi,
  type UpdateApplySnapshot,
  type UpdateCheckResult,
  type UpdateDoneEvent,
  type UpdatesSettings,
} from '@/lib/api/updates'
import type { RestartStatus } from '@/lib/api/synthApi'
import { useUpdatesApplyStore } from '@/stores/updatesApplyStore'
import { UpdatesCard } from './UpdatesCard'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; container: HTMLElement }> = []

const SETTINGS: UpdatesSettings = {
  check: false,
  source: 'default',
  envLocked: false,
  channel: 'auto',
  intervalHours: 24,
  stableRegistry: 'https://registry.npmjs.org',
  betaRegistry: 'https://git.itphx.ru/api/packages/itphx/npm/',
  lastCheck: null,
  restartRequired: false,
}

const LAST_CHECK: NonNullable<UpdatesSettings['lastCheck']> = {
  checkedAt: '2026-11-11T10:00:00.000Z',
  channel: 'stable',
  currentVersion: '0.19.0',
  latestVersion: '0.20.0',
  hasUpdate: true,
  stale: false,
}

const LAST_CHECK_FRESH: NonNullable<UpdatesSettings['lastCheck']> = {
  ...LAST_CHECK,
  checkedAt: '2026-11-11T12:30:00.000Z',
}

const CHECK_UPDATE: UpdateCheckResult = {
  currentVersion: '0.19.0',
  latestVersion: '0.20.0',
  channel: 'stable',
  prerelease: false,
  registry: 'https://registry.npmjs.org',
  hasUpdate: true,
  checkedAt: '2026-11-11T10:00:00.000Z',
}

const CHECK_CURRENT: UpdateCheckResult = {
  ...CHECK_UPDATE,
  latestVersion: '0.19.0',
  hasUpdate: false,
}

const RESTART_SUPPORTED: RestartStatus = {
  supported: true,
  mode: 'supervisor',
  startedAt: '2026-11-11T09:00:00.000Z',
  version: '0.19.0',
}

const RESTART_DISABLED: RestartStatus = {
  supported: false,
  mode: 'disabled',
  reason: 'restart mode is disabled',
  startedAt: '2026-11-11T09:00:00.000Z',
  version: '0.19.0',
}

const byTestId = (container: HTMLElement, testId: string): HTMLElement | null =>
  container.querySelector(`[data-testid="${testId}"]`)

async function flush(): Promise<void> {
  await act(async () => {})
}

async function renderCard(onReload: () => void = () => undefined): Promise<HTMLElement> {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <TooltipProvider>
          <UpdatesCard onReload={onReload} pollIntervalMs={1} restartTimeoutMs={200} />
        </TooltipProvider>
      </I18nProvider>,
    )
  })
  await flush()
  await flush()
  return container
}

async function clickElement(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
  })
  await flush()
  await flush()
}

async function click(container: HTMLElement, testId: string): Promise<void> {
  const el = byTestId(container, testId)
  expect(el, `элемент ${testId}`).toBeTruthy()
  await clickElement(el as HTMLElement)
}

/** Клик по самому тумблеру (обёртка `data-testid` клика не перехватывает). */
async function clickSwitch(container: HTMLElement, wrapperTestId: string): Promise<void> {
  const sw = byTestId(container, wrapperTestId)?.querySelector('[role="switch"]')
  expect(sw, `тумблер ${wrapperTestId}`).toBeTruthy()
  await clickElement(sw as HTMLElement)
}

const IDLE_SNAPSHOT: UpdateApplySnapshot = { state: 'idle', lines: [] }

/**
 * Шапка лога установки: её формирует **сервер** (в `lines`/кадре `snapshot`),
 * клиент шапку не реконструирует.
 */
const LOG_HEADER = [
  'Установка @itphx/synth@0.20.0 (канал stable, реестр https://registry.npmjs.org)...',
  '$ npm install -g @itphx/synth@0.20.0 --@itphx:registry=https://registry.npmjs.org --prefer-online (npm 10.9.0)',
]

let getSettings: MockInstance
let putSettings: MockInstance
let handleCheckUpdates: MockInstance
let applyUpdates: MockInstance
let subscribeApply: MockInstance
let getApplyStatus: MockInstance
let cancelApply: MockInstance
let getRestart: MockInstance
let getHealth: MockInstance

/** Снять с экрана последнюю отрисованную карточку (уход в другой раздел). */
async function unmountLastCard(): Promise<void> {
  const entry = roots.pop()
  if (!entry) return
  await act(async () => {
    entry.root.unmount()
  })
  entry.container.remove()
}

beforeEach(() => {
  vi.clearAllMocks()
  useUpdatesApplyStore.getState().reset()
  mocks.confirm.mockResolvedValue(true)
  getSettings = vi
    .spyOn(updatesApi, 'getUpdatesSettings')
    .mockResolvedValue(SETTINGS)
  putSettings = vi
    .spyOn(updatesApi, 'putUpdatesSettings')
    .mockResolvedValue({ ...SETTINGS, check: true, source: 'runtime' })
  handleCheckUpdates = vi
    .spyOn(updatesApi, 'checkUpdates')
    .mockResolvedValue(CHECK_UPDATE)
  applyUpdates = vi
    .spyOn(updatesApi, 'applyUpdate')
    .mockImplementation(async (_input, onEvent) => {
      // Реальный поток: `start` (метаданные) → `snapshot` с логом сервера (шапка)
      // → live-вывод → `done`.
      onEvent({ type: 'start', message: LOG_HEADER[0] })
      onEvent({ type: 'snapshot', lines: [...LOG_HEADER] })
      onEvent({ type: 'progress', data: 'added 1 package' })
      onEvent({ type: 'stderr', data: 'npm warn deprecated' })
      onEvent({
        type: 'done',
        version: '0.20.0',
        restartScheduled: false,
        message: 'installed',
      } satisfies UpdateDoneEvent)
    })
  getApplyStatus = vi.spyOn(updatesApi, 'getApplyStatus').mockResolvedValue(IDLE_SNAPSHOT)
  subscribeApply = vi
    .spyOn(updatesApi, 'subscribeApply')
    .mockImplementation(async () => undefined)
  cancelApply = vi.spyOn(updatesApi, 'cancelApply').mockResolvedValue(IDLE_SNAPSHOT)
  getRestart = vi.spyOn(synthApi, 'getRestartStatus').mockResolvedValue(RESTART_SUPPORTED)
  getHealth = vi.spyOn(synthApi, 'getHealth').mockResolvedValue({
    status: 'ok',
    version: '0.19.0',
    time: '2026-11-11T10:00:00.000Z',
    startedAt: '2026-11-11T09:00:00.000Z',
  })
})

afterEach(async () => {
  while (roots.length > 0) {
    const entry = roots.pop()!
    await act(async () => {
      entry.root.unmount()
    })
    entry.container.remove()
  }
  useUpdatesApplyStore.getState().reset()
  vi.useRealTimers()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('UpdatesCard (ADR-133)', () => {
  it('показывает текущую версию, канал и выключенную автопроверку', async () => {
    const container = await renderCard()

    expect(getSettings).toHaveBeenCalledTimes(1)
    expect(byTestId(container, 'updates-current')?.textContent).toContain('Current version')
    // Канал установленной версии — badge (в тестовой сборке версия стабильная).
    expect(byTestId(container, 'updates-channel-badge')?.textContent).toBe('stable')

    const toggle = byTestId(container, 'updates-auto-check-toggle')?.querySelector('[role="switch"]')
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-checked')).toBe('false')
    expect(toggle!.hasAttribute('disabled')).toBe(false)
  })

  it('описания секции/автопроверки — в подсказках ⓘ, удалённые тексты не рендерятся', async () => {
    const container = await renderCard()

    const tooltips = Array.from(
      container.querySelectorAll('[data-testid="settings-field-tooltip"]'),
    ).map((el) => el.getAttribute('aria-label'))
    expect(tooltips).toContain(
      'Update channel, automatic checks and installing a new version.',
    )
    expect(tooltips).toContain(
      'The server checks the registry on a schedule. Updates are never installed automatically.',
    )

    // Описания больше не выводятся простым текстом — только в подсказке.
    expect(container.textContent).not.toContain(
      'Update channel, automatic checks and installing a new version.',
    )
    expect(container.textContent).not.toContain(
      'The server checks the registry on a schedule.',
    )
    // Удалённые подсказки канала (beta/auto) не показываются.
    expect(container.textContent).not.toContain('beta — pre-releases from Gitea')
    expect(container.textContent).not.toContain('Auto follows the installed version')
  })

  it('тумблер автопроверки сохраняет значение через PUT и показывает тост', async () => {
    const container = await renderCard()

    await clickSwitch(container, 'updates-auto-check-toggle')

    expect(putSettings).toHaveBeenCalledWith({ check: true })
    const toggle = byTestId(container, 'updates-auto-check-toggle')?.querySelector('[role="switch"]')
    expect(toggle!.getAttribute('aria-checked')).toBe('true')
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Update settings saved', type: 'success' }),
    )
  })

  it('при envLocked тумблер заблокирован и показана подсказка', async () => {
    getSettings.mockResolvedValue({ ...SETTINGS, envLocked: true, source: 'env', check: true })
    const container = await renderCard()

    const toggle = byTestId(container, 'updates-auto-check-toggle')?.querySelector('[role="switch"]')
    expect(toggle!.hasAttribute('disabled')).toBe(true)
    expect(toggle!.getAttribute('aria-checked')).toBe('true')
    expect(byTestId(container, 'updates-env-locked')?.textContent).toContain(
      'Set by an environment variable',
    )
    expect(putSettings).not.toHaveBeenCalled()
  })

  it('«Проверить» всегда форсирует проверку и показывает доступную версию', async () => {
    const container = await renderCard()

    await click(container, 'updates-check')

    expect(handleCheckUpdates).toHaveBeenCalledWith({ channel: 'auto', force: true })
    expect(byTestId(container, 'updates-check-summary')?.textContent).toBe(
      'Version 0.20.0 is available',
    )
    // Кнопка «Обновить» появляется только при hasUpdate.
    expect(byTestId(container, 'updates-apply')).not.toBeNull()
  })

  it('«Обновить» отправляет версию/канал/рестарт и обрабатывает done', async () => {
    const container = await renderCard()

    await click(container, 'updates-check')
    await click(container, 'updates-apply')

    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(applyUpdates).toHaveBeenCalledTimes(1)
    const [input, , signal] = applyUpdates.mock.calls[0]!
    expect(input).toEqual({ version: '0.20.0', channel: 'stable', restart: true })
    expect(signal).toBeInstanceOf(AbortSignal)

    expect(byTestId(container, 'updates-done')?.textContent).toContain(
      'Update installed. Restart the instance',
    )
    expect(byTestId(container, 'updates-done')?.textContent).toContain('Installed version: 0.20.0')
    // Без restartScheduled оверлея нет, перезагрузка не запрашивается.
    expect(byTestId(container, 'updates-restart-overlay')).toBeNull()
  })

  it('409 UPDATE_UNSUPPORTED — причина показана, кнопка недоступна', async () => {
    applyUpdates.mockRejectedValue(
      Object.assign(new Error('instance is managed by Kubernetes'), {
        status: 409,
        code: 'UPDATE_UNSUPPORTED',
      }),
    )
    const container = await renderCard()

    await click(container, 'updates-check')
    await click(container, 'updates-apply')

    expect(byTestId(container, 'updates-unsupported')?.textContent).toContain(
      'instance is managed by Kubernetes',
    )
    const apply = byTestId(container, 'updates-apply') as HTMLButtonElement
    expect(apply.hasAttribute('disabled')).toBe(true)
  })

  it('не показывает «Обновить», если установлена последняя версия', async () => {
    // Кэш сервера говорит об обновлении, но явная проверка авторитетнее него.
    getSettings.mockResolvedValue({ ...SETTINGS, check: true, lastCheck: LAST_CHECK })
    handleCheckUpdates.mockResolvedValue(CHECK_CURRENT)
    const container = await renderCard()

    // До ручной проверки кнопку даёт кэш сервера.
    expect(byTestId(container, 'updates-apply')).not.toBeNull()

    await click(container, 'updates-check')

    expect(byTestId(container, 'updates-check-summary')?.textContent).toBe(
      'The latest version is installed',
    )
    expect(byTestId(container, 'updates-apply')).toBeNull()
  })

  it('после установки с рестартом ждёт новый startedAt и перезагружает страницу', async () => {
    applyUpdates.mockImplementation(async (_input, onEvent) => {
      onEvent({ type: 'done', version: '0.20.0', restartScheduled: true, message: 'installed' })
    })
    const onReload = vi.fn()
    const container = await renderCard(onReload)

    await click(container, 'updates-check')
    // Baseline (до установки) — старый старт, дальше — новый процесс.
    getHealth.mockResolvedValueOnce({
      status: 'ok',
      version: '0.19.0',
      time: '2026-11-11T10:00:00.000Z',
      startedAt: '2026-11-11T09:00:00.000Z',
    })
    getHealth.mockResolvedValue({
      status: 'ok',
      version: '0.20.0',
      time: '2026-11-11T10:05:00.000Z',
      startedAt: '2026-11-11T10:05:00.000Z',
    })

    await click(container, 'updates-apply')
    expect(byTestId(container, 'updates-restart-overlay')).not.toBeNull()

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    await flush()

    expect(getHealth).toHaveBeenCalled()
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  /**
   * D5: вкладку перезагрузили во время установки, при возврате `resume()` читает
   * `/health` — если он уже отдаёт установленную версию, рестарт применён:
   * оверлея и авто-перезагрузки нет (перезагрузка — по действию пользователя).
   */
  it('D5: восстановленный done с применённым рестартом — без оверлея и авто-перезагрузки', async () => {
    getSettings.mockResolvedValue({ ...SETTINGS, check: true, lastCheck: LAST_CHECK })
    getApplyStatus.mockResolvedValue({
      state: 'done',
      version: '0.20.0',
      channel: 'stable',
      restartScheduled: true,
      message: 'installed',
      lines: [],
    })
    getHealth.mockResolvedValue({
      status: 'ok',
      version: '0.20.0',
      time: '2026-11-11T10:05:00.000Z',
      startedAt: '2026-11-11T10:05:00.000Z',
    })
    const onReload = vi.fn()
    const container = await renderCard(onReload)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40))
    })
    await flush()

    expect(getHealth).toHaveBeenCalled()
    expect(byTestId(container, 'updates-restart-overlay')).toBeNull()
    expect(onReload).not.toHaveBeenCalled()
    expect(byTestId(container, 'updates-done')?.textContent).toContain(
      'Update installed and applied',
    )

    // Перезагрузка доступна как явное действие.
    await click(container, 'updates-reload-page')
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('перезапуск недоступен — чекбокс рестарта заблокирован с причиной', async () => {
    getRestart.mockResolvedValue(RESTART_DISABLED)
    const container = await renderCard()

    await click(container, 'updates-check')

    const checkbox = byTestId(container, 'updates-restart-after') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.hasAttribute('disabled')).toBe(true)
    expect(byTestId(container, 'updates-restart-option')?.textContent).toContain(
      'Restart is unavailable: restart mode is disabled',
    )
  })

  it('показывает время последней проверки из настроек', async () => {
    getSettings.mockResolvedValue({ ...SETTINGS, check: true, lastCheck: LAST_CHECK })
    const container = await renderCard()

    const time = byTestId(container, 'updates-last-check-time')?.textContent ?? ''
    expect(time).not.toBe('Not checked yet')
    expect(time).toContain('2026')
    expect(byTestId(container, 'updates-last-check-status')?.textContent).toBe(
      'Version 0.20.0 is available',
    )
    // Автопроверка включена — пометки «проверки выключены» нет.
    expect(byTestId(container, 'updates-last-check-scheduled')).toBeNull()
  })

  it('нет данных — «ещё не проверялось» и пометка о выключенных проверках', async () => {
    const container = await renderCard()

    expect(byTestId(container, 'updates-last-check-time')?.textContent).toBe('Not checked yet')
    expect(byTestId(container, 'updates-last-check-status')).toBeNull()
    expect(byTestId(container, 'updates-last-check-scheduled')?.textContent).toBe(
      'Scheduled checks are disabled',
    )
  })

  it('после включения автопроверки карточка перечитывается и показывает свежее время', async () => {
    vi.useFakeTimers()
    getSettings
      .mockResolvedValueOnce(SETTINGS)
      .mockResolvedValue({ ...SETTINGS, check: true, source: 'runtime', lastCheck: LAST_CHECK_FRESH })
    const container = await renderCard()
    expect(byTestId(container, 'updates-last-check-time')?.textContent).toBe('Not checked yet')

    await clickSwitch(container, 'updates-auto-check-toggle')
    expect(getSettings).toHaveBeenCalledTimes(1)

    // Сервер запускает проверку в фоне — карточка перечитывается сама (без «Проверить»).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    await flush()

    expect(getSettings).toHaveBeenCalledTimes(2)
    const time = byTestId(container, 'updates-last-check-time')?.textContent ?? ''
    expect(time).not.toBe('Not checked yet')
    expect(time).toContain('2026')
  })

  it('устаревшая запись помечена', async () => {
    getSettings.mockResolvedValue({
      ...SETTINGS,
      check: true,
      intervalHours: 6,
      lastCheck: { ...LAST_CHECK, stale: true },
    })
    const container = await renderCard()

    expect(byTestId(container, 'updates-last-check-stale')?.textContent).toBe(
      'Data is stale — interval 6 h',
    )
  })

  it('кэш сервера (lastCheck) включает «Обновить» без ручной проверки', async () => {
    getSettings.mockResolvedValue({ ...SETTINGS, check: true, lastCheck: LAST_CHECK })
    const container = await renderCard()

    expect(handleCheckUpdates).not.toHaveBeenCalled()
    // Данные автопроверки — уже достаточное основание для установки.
    expect(byTestId(container, 'updates-apply')).not.toBeNull()
    expect(byTestId(container, 'updates-restart-option')).not.toBeNull()

    await click(container, 'updates-apply')
    expect(applyUpdates).toHaveBeenCalledTimes(1)
    const [input] = applyUpdates.mock.calls[0]!
    expect(input).toEqual({ version: '0.20.0', channel: 'stable', restart: true })
  })

  it('кэш сервера без обновления — кнопки нет', async () => {
    getSettings.mockResolvedValue({
      ...SETTINGS,
      check: true,
      lastCheck: { ...LAST_CHECK, latestVersion: SYNTH_VERSION, hasUpdate: false },
    })
    const container = await renderCard()

    expect(byTestId(container, 'updates-last-check-status')?.textContent).toBe(
      'The latest version is installed',
    )
    expect(byTestId(container, 'updates-apply')).toBeNull()
    expect(byTestId(container, 'updates-restart-option')).toBeNull()
  })

  it('кэш сервера с ошибкой проверки — кнопки нет', async () => {
    getSettings.mockResolvedValue({
      ...SETTINGS,
      check: true,
      lastCheck: { ...LAST_CHECK, error: 'ECONNREFUSED' },
    })
    const container = await renderCard()

    expect(byTestId(container, 'updates-last-check-status')?.textContent).toContain('ECONNREFUSED')
    expect(byTestId(container, 'updates-apply')).toBeNull()
  })

  /**
   * Баг владельца: карточка предлагала «обновление» на уже установленную версию
   * (кэш содержал `hasUpdate:true` с момента до установки). Сервер пересчитывает
   * флаг при чтении, а здесь — клиентская страховка на случай старого сервера.
   */
  it('кэш с latestVersion == SYNTH_VERSION установку не предлагает', async () => {
    getSettings.mockResolvedValue({
      ...SETTINGS,
      check: true,
      lastCheck: { ...LAST_CHECK, latestVersion: SYNTH_VERSION, hasUpdate: true },
    })
    const container = await renderCard()

    expect(byTestId(container, 'updates-apply')).toBeNull()
    expect(byTestId(container, 'updates-restart-option')).toBeNull()
    // И статус не выдаёт установленную версию за доступное обновление.
    expect(byTestId(container, 'updates-last-check-status')?.textContent).toBe(
      'The latest version is installed',
    )
  })

  it('явная проверка на установленную версию установку не предлагает', async () => {
    handleCheckUpdates.mockResolvedValue({
      ...CHECK_UPDATE,
      latestVersion: SYNTH_VERSION,
      hasUpdate: true,
    })
    const container = await renderCard()

    await click(container, 'updates-check')

    expect(byTestId(container, 'updates-apply')).toBeNull()
    expect(byTestId(container, 'updates-check-summary')?.textContent).toBe(
      'The latest version is installed',
    )
  })

  /**
   * Баг владельца: «прогресс пропадает при переходе в другой раздел, после F5
   * появляется». При возврате `resume()` переподписывается, а догон приходит
   * одним кадром `snapshot` — лог не остаётся пустым.
   */
  it('после возврата в раздел лог восстанавливается кадром snapshot', async () => {
    applyUpdates.mockImplementation((_input, onEvent) => {
      onEvent({
        type: 'start',
        message: 'Установка @itphx/synth@0.20.0...',
        version: '0.20.0',
        channel: 'stable',
        registry: 'https://registry.npmjs.org',
      })
      onEvent({ type: 'progress', data: 'added 1 package' })
      // Установка идёт на сервере: поток не завершается.
      return new Promise<void>(() => undefined)
    })

    const container = await renderCard()
    await click(container, 'updates-check')
    await click(container, 'updates-apply')
    expect(byTestId(container, 'updates-progress')).not.toBeNull()

    await unmountLastCard()

    // Возврат: снапшот идущей операции без хвоста + переподписка на поток.
    getApplyStatus.mockResolvedValue({
      state: 'running',
      version: '0.20.0',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
      lines: [],
    })
    subscribeApply.mockImplementation(
      (onEvent: Parameters<typeof updatesApi.subscribeApply>[0]) => {
        onEvent({
          type: 'start',
          version: '0.20.0',
          channel: 'stable',
          registry: 'https://registry.npmjs.org',
        })
        onEvent({ type: 'snapshot', lines: ['added 1 package', 'added 2 packages'] })
        return new Promise<void>(() => undefined)
      },
    )

    const again = await renderCard()
    await flush()
    await flush()

    // Спиннер и непустой лог: прогресс на месте после возврата в раздел.
    expect(byTestId(again, 'updates-progress')).not.toBeNull()
    expect(byTestId(again, 'updates-log')?.textContent).toContain('added 2 packages')
    expect(byTestId(again, 'updates-cancel')).not.toBeNull()
  })

  it('уход из раздела не прерывает установку; при возврате прогресс на месте', async () => {
    const signals: AbortSignal[] = []
    let emit: ((event: Parameters<Parameters<typeof updatesApi.applyUpdate>[1]>[0]) => void) | null =
      null
    applyUpdates.mockImplementation((_input, onEvent, signal: AbortSignal) => {
      signals.push(signal)
      emit = onEvent as typeof emit
      onEvent({
        type: 'start',
        message: 'Установка @itphx/synth@0.20.0...',
        version: '0.20.0',
        channel: 'stable',
        registry: 'https://registry.npmjs.org',
        command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
      })
      onEvent({ type: 'progress', data: 'added 1 package' })
      // Поток не завершается: установка ещё идёт на сервере.
      return new Promise<void>(() => undefined)
    })

    const container = await renderCard()
    await click(container, 'updates-check')
    await click(container, 'updates-apply')
    expect(byTestId(container, 'updates-progress')).not.toBeNull()

    // Переход в другой раздел настроек: карточка размонтирована. Подписка
    // (AbortController стора) принадлежит не карточке — установка не рвётся.
    await unmountLastCard()
    expect(signals[0]?.aborted).toBe(false)

    // Установка идёт дальше: события продолжают приходить в стор без карточки.
    await act(async () => {
      emit?.({ type: 'progress', data: 'added 2 packages' })
    })
    expect(useUpdatesApplyStore.getState().lines).toContain('added 2 packages')

    // Возврат в раздел: снапшот идущей операции восстанавливает прогресс.
    getApplyStatus.mockResolvedValue({
      state: 'running',
      version: '0.20.0',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
      lines: ['Установка @itphx/synth@0.20.0...', 'added 1 package', 'added 2 packages'],
    })

    const again = await renderCard()
    await flush()
    await flush()

    expect(getApplyStatus).toHaveBeenCalled()
    // Прогресс на месте, отмена доступна — установка продолжается.
    expect(byTestId(again, 'updates-log')?.textContent).toContain('added 2 packages')
    expect(byTestId(again, 'updates-cancel')).not.toBeNull()
    // Второго npm не запущено: подписка та же, POST был один.
    expect(applyUpdates).toHaveBeenCalledTimes(1)
  })

  it('«Отмена» вызывает явный эндпоинт отмены, устанавливая состояние cancelled', async () => {
    applyUpdates.mockImplementation((_input, onEvent) => {
      onEvent({ type: 'start', message: 'Установка @itphx/synth@0.20.0...' })
      return new Promise<void>(() => undefined)
    })
    cancelApply.mockResolvedValue({
      state: 'cancelled',
      lines: [],
      message: 'Установка отменена',
    })

    const container = await renderCard()
    await click(container, 'updates-check')
    await click(container, 'updates-apply')
    expect(byTestId(container, 'updates-cancel')).not.toBeNull()

    await click(container, 'updates-cancel')

    expect(cancelApply).toHaveBeenCalledTimes(1)
    expect(byTestId(container, 'updates-error')?.textContent).toContain('Installation cancelled')
    expect(byTestId(container, 'updates-progress')).toBeNull()
  })

  it('пустое поле lastCheck от старого сервера не ломает карточку', async () => {
    const withoutLastCheck = { ...SETTINGS } as Partial<UpdatesSettings>
    delete withoutLastCheck.lastCheck
    getSettings.mockResolvedValue(withoutLastCheck as UpdatesSettings)
    const container = await renderCard()

    expect(byTestId(container, 'updates-last-check')).not.toBeNull()
    expect(byTestId(container, 'updates-last-check-time')?.textContent).toBe('Not checked yet')
    expect(byTestId(container, 'updates-current')?.textContent).toContain('Current version')
  })

  /**
   * D1: снапшот `done` живёт на сервере до перезапуска процесса, поэтому
   * блокировка «есть done → кнопка недоступна» навсегда закрывала установку
   * следующей версии (SYNTH_RESTART_MODE=disabled — дефолт).
   */
  it('D1: `done` прошлой версии не блокирует установку новой', async () => {
    getSettings.mockResolvedValue({
      ...SETTINGS,
      check: true,
      // Доступна 0.21.0, а снапшот помнит установку 0.20.0.
      lastCheck: { ...LAST_CHECK, latestVersion: '0.21.0' },
    })
    getApplyStatus.mockResolvedValue({
      state: 'done',
      version: '0.20.0',
      channel: 'stable',
      restartScheduled: false,
      message: 'installed',
      lines: ['added 1 package'],
    })
    const container = await renderCard()

    const apply = byTestId(container, 'updates-apply') as HTMLButtonElement
    expect(apply).not.toBeNull()
    expect(apply.hasAttribute('disabled')).toBe(false)
    // Блок `done` не выдаёт прошлую установку за текущую цель.
    expect(byTestId(container, 'updates-done')).toBeNull()
    expect(byTestId(container, 'updates-done-previous')?.textContent).toContain(
      'Last installation: 0.20.0',
    )
    // Восстановленный прогресс не выглядит идущей установкой.
    expect(byTestId(container, 'updates-progress')).toBeNull()

    await click(container, 'updates-apply')
    expect(applyUpdates).toHaveBeenCalledTimes(1)
    expect(applyUpdates.mock.calls[0]![0]).toEqual({
      version: '0.21.0',
      channel: 'stable',
      restart: true,
    })
  })

  it('D1: `done` той же версии, что доступна, блокирует повторную установку', async () => {
    getSettings.mockResolvedValue({ ...SETTINGS, check: true, lastCheck: LAST_CHECK })
    getApplyStatus.mockResolvedValue({
      state: 'done',
      version: '0.20.0',
      channel: 'stable',
      restartScheduled: false,
      message: 'installed',
      lines: [],
    })
    const container = await renderCard()

    const apply = byTestId(container, 'updates-apply') as HTMLButtonElement
    expect(apply.hasAttribute('disabled')).toBe(true)
    expect(byTestId(container, 'updates-done')).not.toBeNull()
    expect(byTestId(container, 'updates-done-previous')).toBeNull()
  })

  /**
   * D3: догон идущей установки идёт потоком-**подпиской**
   * (`GET /updates/apply/stream`), а не повторным `POST /apply` — подписка не
   * может запустить второй `npm install`.
   */
  it('D3: догон идущей установки подписывается на поток, а не на POST /apply', async () => {
    getApplyStatus.mockResolvedValue({
      state: 'running',
      version: '0.20.0',
      channel: 'stable',
      registry: 'https://registry.npmjs.org',
      command: 'npm install -g @itphx/synth@0.20.0 --prefer-online',
      lines: ['added 1 package'],
    })
    subscribeApply.mockImplementation(
      (onEvent: Parameters<typeof updatesApi.subscribeApply>[0]) => {
        onEvent({
          type: 'start',
          version: '0.20.0',
          channel: 'stable',
          registry: 'https://registry.npmjs.org',
        })
        onEvent({ type: 'progress', data: 'added 2 packages' })
        // Установка ещё идёт на сервере — поток не завершается.
        return new Promise<void>(() => undefined)
      },
    )

    const container = await renderCard()

    expect(subscribeApply).toHaveBeenCalledTimes(1)
    expect(applyUpdates).not.toHaveBeenCalled()
    expect(byTestId(container, 'updates-log')?.textContent).toContain('added 2 packages')
    expect(byTestId(container, 'updates-cancel')).not.toBeNull()
  })

  /**
   * D2: терминальные `cancelled`/`error` из восстановленного снапшота — это
   * исторический факт, а не событие «только что»: алерт свежей ошибки не
   * поднимается (живые события показываются как раньше).
   */
  it('D2: отменённый/упавший снапшот не показывает свежую ошибку', async () => {
    getApplyStatus.mockResolvedValue({
      state: 'cancelled',
      version: '0.20.0',
      channel: 'stable',
      message: 'Установка отменена',
      lines: ['added 1 package'],
    })
    const container = await renderCard()

    expect(byTestId(container, 'updates-error')).toBeNull()
    expect(byTestId(container, 'updates-progress')).toBeNull()

    await unmountLastCard()

    getApplyStatus.mockResolvedValue({
      state: 'error',
      version: '0.20.0',
      channel: 'stable',
      error: 'npm ERR! ETARGET',
      message: 'npm ERR! ETARGET',
      lines: ['npm ERR! ETARGET'],
    })
    const again = await renderCard()
    expect(byTestId(again, 'updates-error')).toBeNull()
    expect(byTestId(again, 'updates-progress')).toBeNull()
  })

  /**
   * Баг владельца: «в логе обновления вообще ничего не отображается». Лог (шапка
   * + вывод npm) — серверный, и пока установка идёт, он открыт в активном блоке.
   */
  it('во время установки лог открыт и начинается шапкой', async () => {
    applyUpdates.mockImplementation((_input, onEvent) => {
      onEvent({ type: 'start', message: LOG_HEADER[0] })
      onEvent({ type: 'snapshot', lines: [...LOG_HEADER] })
      onEvent({ type: 'progress', data: 'added 1 package' })
      // Установка идёт на сервере — поток не завершается.
      return new Promise<void>(() => undefined)
    })

    const container = await renderCard()
    await click(container, 'updates-check')
    await click(container, 'updates-apply')

    expect(byTestId(container, 'updates-progress')).not.toBeNull()
    // Завершённого лога пока нет — свёрнутого блока тоже.
    expect(byTestId(container, 'updates-log-details')).toBeNull()
    const log = byTestId(container, 'updates-log')?.textContent ?? ''
    expect(log).toContain(LOG_HEADER[0])
    expect(log).toContain(LOG_HEADER[1])
    expect(log).toContain('added 1 package')
  })

  it('после завершения лог свёрнут в details и раскрывается по клику', async () => {
    const container = await renderCard()
    await click(container, 'updates-check')
    await click(container, 'updates-apply')

    // Активного блока (спиннер/отмена) больше нет: установка завершена.
    expect(byTestId(container, 'updates-progress')).toBeNull()
    const details = byTestId(container, 'updates-log-details') as HTMLDetailsElement | null
    expect(details).not.toBeNull()
    // По умолчанию закрыт: карточка не выглядит как «установка идёт».
    expect(details!.open).toBe(false)
    expect(byTestId(container, 'updates-log-summary')?.textContent).toContain('Installation log')
    // Лог доступен без перезагрузки: шапка и вывод npm внутри.
    const log = byTestId(container, 'updates-log')?.textContent ?? ''
    expect(log).toContain(LOG_HEADER[0])
    expect(log).toContain('added 1 package')

    await clickElement(details!.querySelector('summary') as HTMLElement)
    expect(details!.open).toBe(true)
  })

  it('восстановленный терминальный снапшот даёт свёрнутый лог, а не «идёт установка»', async () => {
    getApplyStatus.mockResolvedValue({
      state: 'done',
      version: '0.19.0',
      channel: 'stable',
      restartScheduled: false,
      message: 'installed',
      lines: [...LOG_HEADER, 'added 1 package'],
    })
    const container = await renderCard()

    expect(byTestId(container, 'updates-progress')).toBeNull()
    expect(byTestId(container, 'updates-cancel')).toBeNull()
    const details = byTestId(container, 'updates-log-details') as HTMLDetailsElement | null
    expect(details).not.toBeNull()
    expect(details!.open).toBe(false)
    expect(byTestId(container, 'updates-log')?.textContent).toContain('added 1 package')
  })
})
