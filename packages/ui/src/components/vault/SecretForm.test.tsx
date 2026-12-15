import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import React from 'react'

import { VAULT_SECRET_DESCRIPTION_MAX } from '@itphx/synth-shared/types'
import { I18nProvider, formatMessage, useI18nStore } from '@/lib/i18n'
import { dict as enDict } from '@/lib/i18n/messages/en'
import { buildSecretCreateInput, buildSecretValue } from '@/lib/vault/secretValidation'
import { SecretForm, type SecretFormProps } from './SecretForm'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Значение, которое вводится в поля и **не должно** попасть в DOM/консоль. */
const SECRET_VALUE = 'super-secret-value-42'
const LOGIN = 'svc-user'
const PASSWORD = 'p@ssw0rd!'

const PRIVATE_PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo',
  '-----END RSA PRIVATE KEY-----',
].join('\n')

const roots: Array<{ root: Root; container: HTMLElement }> = []

type Rendered = {
  container: HTMLElement
  onSubmit: ReturnType<typeof vi.fn>
  /** Аргумент последнего вызова `onSubmit` (значения формы). */
  submitted: () => ReturnType<typeof lastSubmitted>
}

function lastSubmitted(...args: unknown[]) {
  return args[0] as Parameters<SecretFormProps['onSubmit']>[0]
}

async function renderForm(props: Partial<SecretFormProps> = {}): Promise<Rendered> {
  const onSubmit = vi.fn()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  roots.push({ root, container })
  await act(async () => {
    root.render(
      <I18nProvider>
        <SecretForm
          mode="create"
          onSubmit={onSubmit}
          onCancel={() => {}}
          {...props}
        />
      </I18nProvider>,
    )
  })
  await act(async () => {})
  return {
    container,
    onSubmit,
    submitted: () => lastSubmitted(...(onSubmit.mock.calls.at(-1) ?? [])),
  }
}

const query = (testId: string): HTMLElement | null =>
  document.body.querySelector(`[data-testid="${testId}"]`)

/**
 * Разметка **вне полей ввода**: у копии документа снимаются значения `input`/
 * `textarea` (React 19 держит их и в атрибуте `value`). Значение секрета не
 * должно встречаться нигде, кроме самого поля (PROP-145).
 */
function htmlOutsideFields(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement
  for (const field of [...clone.querySelectorAll('input, textarea')]) {
    field.removeAttribute('value')
    field.textContent = ''
  }
  return clone.innerHTML
}

const submitButton = (): HTMLButtonElement =>
  query('secret-form-submit') as HTMLButtonElement

async function setInputValue(testId: string, value: string) {
  const el = query(testId) as HTMLInputElement | HTMLTextAreaElement | null
  expect(el, `поле ${testId}`).toBeTruthy()
  await act(async () => {
    const proto =
      el!.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function setKind(kind: string) {
  const el = query('secret-form-kind') as HTMLSelectElement | null
  expect(el, 'селектор вида').toBeTruthy()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, kind)
    el!.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

async function clickSubmit() {
  await act(async () => {
    submitButton().click()
  })
  await act(async () => {})
}

/** Клик по кнопке по `data-testid` (добавление/удаление строк `kv`, глазик). */
async function clickTestId(testId: string) {
  const el = query(testId) as HTMLButtonElement | null
  expect(el, `кнопка ${testId}`).toBeTruthy()
  await act(async () => {
    el!.click()
  })
  await act(async () => {})
}

/** Клик по кнопке-глазику поля значения (PROP-145, шаг 2c). */
async function clickReveal(testId = 'secret-form-value') {
  const toggle = query(`${testId}-toggle`) as HTMLButtonElement | null
  expect(toggle, `кнопка-глазик поля ${testId}`).toBeTruthy()
  await act(async () => {
    toggle!.click()
  })
  await act(async () => {})
}

/**
 * Текст подписи поля (`SettingsField` рендерит `<label>` рядом с контролом).
 * Нужен, чтобы проверить, что дефолт не продублирован в подписи словами
 * «(по умолчанию …)» — он живёт подсказкой в `placeholder`.
 */
function labelTextOf(el: HTMLElement): string {
  // PanelField оборачивает контрол в собственный <label> (первый span — подпись).
  const ownLabel = el.closest('label')
  if (ownLabel) return ownLabel.querySelector('span')?.textContent?.trim() ?? ''
  return el.parentElement?.querySelector('label')?.textContent?.trim() ?? ''
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'en', dictionary: enDict, loadingLocale: null })
})

afterEach(async () => {
  while (roots.length > 0) {
    const { root, container } = roots.pop()!
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
  document.body.innerHTML = ''
})

/**
 * PROP-145: форма секрета — поля **по видам** и валидация.
 *
 * Проверяется то, что видит пользователь: набор полей зависит от вида,
 * по умолчанию у токена `Authorization`/`Bearer `, `basic` склеивается в
 * `login:password`, PEM вводится многострочно с понятной ошибкой формата,
 * refresh-токен OAuth уходит **отдельным** полем, а значение секрета не
 * появляется в DOM вне полей ввода и блокирует создание, пока невалидно.
 */
describe('SecretForm — поля по видам', () => {
  it('token: значение + заголовок и префикс по умолчанию', async () => {
    const form = await renderForm()

    expect(query('secret-form-value')).toBeTruthy()
    expect((query('secret-form-header') as HTMLInputElement).value).toBe('Authorization')
    expect((query('secret-form-prefix') as HTMLInputElement).value).toBe('Bearer ')

    await setInputValue('secret-form-name', 'gitverse')
    await setInputValue('secret-form-value', SECRET_VALUE)
    await clickSubmit()

    expect(form.onSubmit).toHaveBeenCalledTimes(1)
    const values = form.submitted()
    expect(values.name).toBe('gitverse')
    expect(buildSecretValue(values)).toEqual({
      value: SECRET_VALUE,
      kindSpec: { header: 'Authorization', prefix: 'Bearer ' },
    })
  })

  it('basic: рендерятся «Логин» и «Пароль» и склеиваются в value', async () => {
    const form = await renderForm()
    await setKind('basic')

    expect(query('secret-form-login')).toBeTruthy()
    expect(query('secret-form-password')).toBeTruthy()
    // Одного поля значения у `basic` нет.
    expect(query('secret-form-value')).toBeNull()
    expect((query('secret-form-password') as HTMLInputElement).type).toBe('password')

    await setInputValue('secret-form-name', 'db-user')
    await setInputValue('secret-form-login', LOGIN)
    await setInputValue('secret-form-password', PASSWORD)
    await clickSubmit()

    const values = form.submitted()
    expect(buildSecretValue(values)).toEqual({
      value: `${LOGIN}:${PASSWORD}`,
      kindSpec: { username: LOGIN },
    })
    // Значение вне полей ввода не появляется (ни в тексте, ни в подсказках).
    expect(htmlOutsideFields(form.container)).not.toContain(PASSWORD)
  })

  it('pem: многострочная textarea и ошибка при невалидном PEM', async () => {
    const form = await renderForm()
    await setKind('pem')

    const textarea = query('secret-form-value') as HTMLTextAreaElement
    expect(textarea.tagName).toBe('TEXTAREA')
    expect(textarea.rows).toBeGreaterThan(1)

    // Однострочная вставка — ошибка формата, создание заблокировано.
    await setInputValue('secret-form-name', 'cert')
    await setInputValue('secret-form-value', '-----BEGIN CERTIFICATE-----MIIB-----END CERTIFICATE-----')
    expect(form.container.textContent).toContain(enDict['secrets.form.error.pemSingleLine'])
    expect(submitButton().disabled).toBe(true)

    // Непарный BEGIN — своя расшифровка ошибки.
    await setInputValue('secret-form-value', '-----BEGIN CERTIFICATE-----\nMIIB')
    expect(form.container.textContent).toContain(enDict['secrets.form.error.pemNoEnd'])
    expect(submitButton().disabled).toBe(true)

    // Валидный PEM — ошибки нет, форма отправляется как есть.
    await setInputValue('secret-form-value', PRIVATE_PEM)
    expect(form.container.textContent).not.toContain(enDict['secrets.form.error.pemSingleLine'])
    expect(submitButton().disabled).toBe(false)
    await clickSubmit()
    expect(buildSecretValue(form.submitted()).value).toBe(PRIVATE_PEM)
  })

  it('oauth2: провайдер/scopes и refresh отдельным полем', async () => {
    const form = await renderForm()
    await setKind('oauth2')

    expect(query('secret-form-provider')).toBeTruthy()
    expect(query('secret-form-scopes')).toBeTruthy()
    expect(query('secret-form-refresh-token')).toBeTruthy()

    await setInputValue('secret-form-name', 'keycloak')
    await setInputValue('secret-form-provider', 'keycloak')
    await setInputValue('secret-form-scopes', 'openid, profile email')
    await setInputValue('secret-form-value', SECRET_VALUE)
    await setInputValue('secret-form-refresh-token', 'refresh-42')
    await clickSubmit()

    const payload = buildSecretValue(form.submitted())
    expect(payload).toEqual({
      value: SECRET_VALUE,
      kindSpec: { provider: 'keycloak', scopes: ['openid', 'profile', 'email'] },
      refreshValue: 'refresh-42',
    })
    // В DOM наружу не уходит ни значение, ни refresh-токен.
    expect(htmlOutsideFields(form.container)).not.toContain(SECRET_VALUE)
    expect(htmlOutsideFields(form.container)).not.toContain('refresh-42')
  })

  it('dsn: одна строка под маской; без хоста — ошибка', async () => {
    const form = await renderForm()
    await setKind('dsn')

    const field = query('secret-form-value') as HTMLInputElement
    expect(field.type).toBe('password')

    await setInputValue('secret-form-name', 'db')
    await setInputValue('secret-form-value', 'postgres://user:secret@db.local:5432/app')
    expect(submitButton().disabled).toBe(false)
    // Пароль из строки подключения виден только в поле под маской.
    expect(htmlOutsideFields(form.container)).not.toContain('user:secret@')

    await setInputValue('secret-form-value', 'postgres:///app')
    expect(form.container.textContent).toContain(enDict['secrets.form.error.dsnNoHost'])
    expect(submitButton().disabled).toBe(true)
  })

  it('hash: подпись о необратимости и обязательное значение', async () => {
    const form = await renderForm()
    await setKind('hash')

    expect(form.container.textContent).toContain(enDict['secrets.form.hashHint'])
    expect(submitButton().disabled).toBe(true)

    await setInputValue('secret-form-name', 'service-key')
    await setInputValue('secret-form-value', SECRET_VALUE)
    expect(submitButton().disabled).toBe(false)
    await clickSubmit()
    expect(buildSecretValue(form.submitted())).toEqual({ value: SECRET_VALUE })
  })
})

/**
 * ADR-151: виды-документы `text` и `kv` в форме создания.
 *
 * Владелец решил: `kv` вводится **списком строк** «ключ + значение» (не JSON
 * руками), `text` — одной многострочной `textarea` под маской. На сервер уходит
 * `kind: 'kv'` и JSON-объект в порядке строк; `kindSpec.keys` клиент не
 * заполняет — имена выводит сервер из значения.
 */
describe('SecretForm — виды text и kv (ADR-151)', () => {
  const KV_VALUE_ONE = 'https://api.local/v1'
  const KV_VALUE_TWO = 'line-A\nline-B'

  const rowKey = (index: number) => `secret-form-kv-row-${index}-key`
  const rowValue = (index: number) => `secret-form-kv-row-${index}-value`
  const removeRow = (index: number) => `secret-form-kv-remove-${index}`

  it('kv: строки «ключ + значение», добавление и удаление строк работает', async () => {
    const form = await renderForm()
    await setKind('kv')

    // Пустой список — одна пустая строка (есть куда вводить).
    expect(query(rowKey(0))).toBeTruthy()
    expect(query(rowKey(1))).toBeNull()
    // Ключ — однострочное поле без подсказок менеджера паролей, значение — textarea.
    expect((query(rowKey(0)) as HTMLInputElement).tagName).toBe('INPUT')
    expect(query(rowKey(0))!.getAttribute('autocomplete')).toBe('off')
    expect(query(rowKey(0))!.getAttribute('spellcheck')).toBe('false')
    expect((query(rowValue(0)) as HTMLTextAreaElement).tagName).toBe('TEXTAREA')
    expect(query(rowValue(0))!.getAttribute('autocomplete')).toBe('off')

    await clickTestId('secret-form-kv-add')
    expect(query(rowKey(1))).toBeTruthy()
    expect(query(rowValue(1))).toBeTruthy()

    await setInputValue(rowKey(0), 'API_URL')
    await setInputValue(rowValue(0), KV_VALUE_ONE)
    await setInputValue(rowKey(1), 'PRIVATE_NOTE')
    await setInputValue(rowValue(1), KV_VALUE_TWO)

    await clickTestId(removeRow(0))
    // Удаление убирает именно свою строку: осталась вторая.
    expect((query(rowKey(0)) as HTMLInputElement).value).toBe('PRIVATE_NOTE')
    expect(query(rowKey(1))).toBeNull()

    // Вернули первую строку — отправляем пару.
    await clickTestId('secret-form-kv-add')
    await setInputValue(rowKey(1), 'API_URL')
    await setInputValue(rowValue(1), KV_VALUE_ONE)
    await setInputValue('secret-form-name', 'service-env')
    await clickSubmit()

    const values = form.submitted()
    expect(values.kind).toBe('kv')
    const input = buildSecretCreateInput('instance', null, values)
    expect(input.kind).toBe('kv')
    // JSON-объект в порядке строк; многострочное значение экранируется как есть.
    expect(input.value).toBe(`{"PRIVATE_NOTE":"line-A\\nline-B","API_URL":"${KV_VALUE_ONE}"}`)
    // Имена ключей в `kind_spec` не отправляются — их выводит сервер.
    expect(input.kind_spec).toBeUndefined()
    // Значения не попадают в разметку вне полей ввода.
    expect(htmlOutsideFields(form.container)).not.toContain(KV_VALUE_ONE)
    expect(htmlOutsideFields(form.container)).not.toContain('line-A')
  })

  it('kv: пустой ключ, дубликат и невалидное имя блокируют создание', async () => {
    const form = await renderForm()
    await setKind('kv')

    await setInputValue('secret-form-name', 'service-env')
    // Одна пустая строка — нечего отправлять.
    expect(submitButton().disabled).toBe(true)

    await setInputValue(rowKey(0), 'API_URL')
    await setInputValue(rowValue(0), 'a')
    expect(submitButton().disabled).toBe(false)

    await clickTestId('secret-form-kv-add')
    await setInputValue(rowKey(1), 'API_URL')
    await setInputValue(rowValue(1), 'b')
    expect(form.container.textContent).toContain(enDict['secrets.form.error.kvKeyDuplicate'])
    expect(submitButton().disabled).toBe(true)

    // Имя не по шаблону — своя подпись.
    await setInputValue(rowKey(1), 'BAD KEY')
    expect(form.container.textContent).toContain(enDict['secrets.form.error.kvKeyInvalid'])
    expect(submitButton().disabled).toBe(true)

    // Валидное уникальное имя — ошибки нет, форма отправляется.
    await setInputValue(rowKey(1), 'TOKEN')
    expect(form.container.textContent).not.toContain(enDict['secrets.form.error.kvKeyDuplicate'])
    expect(form.container.textContent).not.toContain(enDict['secrets.form.error.kvKeyInvalid'])
    expect(submitButton().disabled).toBe(false)

    await clickSubmit()
    expect(buildSecretValue(form.submitted()).value).toBe('{"API_URL":"a","TOKEN":"b"}')
  })

  it('text: многострочная textarea под маской, счётчик длины и «показать»', async () => {
    const form = await renderForm()
    await setKind('text')

    const area = query('secret-form-value') as HTMLTextAreaElement
    expect(area.tagName).toBe('TEXTAREA')
    expect(area.rows).toBeGreaterThan(1)
    // Под маской: глифы не рисуются (текст прозрачный, вместо него — размытие).
    expect(area.style.textShadow).not.toBe('')
    expect(query('secret-form-value-toggle')).toBeTruthy()

    const TEXT_DOC = 'line-one\nline-two'
    await setInputValue('secret-form-name', 'service-config')
    await setInputValue('secret-form-value', TEXT_DOC)

    const counter = query('secret-form-value-counter')!.textContent?.trim() ?? ''
    expect(counter).toContain('lines: 2')
    expect(counter).toContain(String(TEXT_DOC.length))
    // Содержимого в счётчике и подсказках нет — только размеры.
    expect(htmlOutsideFields(form.container)).not.toContain('line-one')

    await clickTestId('secret-form-value-toggle')
    expect(query('secret-form-value-toggle')!.getAttribute('aria-pressed')).toBe('true')
    expect((query('secret-form-value') as HTMLTextAreaElement).style.textShadow).toBe('')

    await clickSubmit()
    expect(form.submitted().kind).toBe('text')
    expect(buildSecretValue(form.submitted())).toEqual({ value: TEXT_DOC })
  })

  it('подсказка вида объясняет формат значения', async () => {
    await renderForm()
    await setKind('kv')
    expect(query('secret-form-kind-hint')!.textContent).toBe(enDict['secrets.form.kindHint.kv'])
    await setKind('text')
    expect(query('secret-form-kind-hint')!.textContent).toBe(enDict['secrets.form.kindHint.text'])
    // Имя по умолчанию в подсказке — нейтральное, без конкретного коннектора.
    expect(enDict['secrets.form.namePlaceholder']).toBe('my-service-token')
    expect(enDict['secrets.form.namePlaceholder']).not.toContain('gitverse')
  })

  it('text/kv при правке показывают только метаданные — значение меняется ротацией', async () => {
    const form = await renderForm({
      mode: 'edit',
      secret: {
        id: 'sec_doc',
        name: 'service-env',
        scope: 'instance',
        projectId: null,
        kind: 'kv',
        kindSpec: { keys: ['API_URL', 'TOKEN'] },
        createdBy: 'u1',
        createdAt: '',
        updatedAt: '',
        mask: 'mask:1',
        hasRefresh: false,
        state: 'active',
        initialized: true,
        revealable: true,
      },
    })

    // Полей значения в правке нет вообще — ни строк kv, ни textarea.
    expect(query('secret-form-kv')).toBeNull()
    expect(query('secret-form-value')).toBeNull()
    expect(query('secret-form-kind')).toBeNull()
    expect((query('secret-form-name') as HTMLInputElement).value).toBe('service-env')
    expect(query('secret-form-expires')).toBeTruthy()

    await clickSubmit()
    expect(form.onSubmit).toHaveBeenCalledTimes(1)
    expect(form.submitted().value).toBe('')
    expect(form.submitted().rows).toEqual([
      { key: 'API_URL', value: '' },
      { key: 'TOKEN', value: '' },
    ])
  })

  it('счётчик text собирается из словаря (formatMessage)', () => {
    // Проверка шаблона без рендера: параметры — только числа, не значение.
    expect(
      formatMessage(enDict, 'secrets.form.textSize', { chars: 10, max: 65536, lines: 2 }, 'en'),
    ).toBe('10 / 65536 characters · lines: 2')
  })
})

describe('SecretForm — правка и write-only', () => {
  it('правка показывает метаданные и не показывает поля значения', async () => {
    const form = await renderForm({
      mode: 'edit',
      secret: {
        id: 'sec_1',
        name: 'gitverse',
        scope: 'instance',
        projectId: null,
        kind: 'token',
        kindSpec: { header: 'X-Api-Key', prefix: '' },
        createdBy: 'u1',
        createdAt: '',
        updatedAt: '',
        mask: 'mask:1',
        hasRefresh: false,
        state: 'active',
        initialized: true,
        revealable: true,
      },
    })

    // Поля значения при правке не рендерятся: значение меняет только ротация.
    expect(query('secret-form-value')).toBeNull()
    expect(query('secret-form-kind')).toBeNull()
    expect((query('secret-form-name') as HTMLInputElement).value).toBe('gitverse')
    expect((query('secret-form-header') as HTMLInputElement).value).toBe('X-Api-Key')

    await clickSubmit()
    expect(form.onSubmit).toHaveBeenCalledTimes(1)
    expect(form.submitted().value).toBe('')
  })

  it('поля значения без автозаполнения и без значения в разметке', async () => {
    const form = await renderForm()
    await setInputValue('secret-form-name', 'gitverse')

    const value = query('secret-form-value') as HTMLInputElement
    expect(value.type).toBe('password')
    expect(value.getAttribute('autocomplete')).toBe('off')
    expect(value.getAttribute('spellcheck')).toBe('false')
    expect(value.getAttribute('data-1p-ignore')).not.toBeNull()

    await setInputValue('secret-form-value', SECRET_VALUE)
    // Значение живёт только в поле ввода, а не в тексте/атрибутах документа.
    expect(htmlOutsideFields(form.container)).not.toContain(SECRET_VALUE)
    expect(form.container.textContent).not.toContain(SECRET_VALUE)
    expect((query('secret-form-value') as HTMLInputElement).value).toBe(SECRET_VALUE)
  })
})

/**
 * PROP-145 (шаг 2c): описание — необязательные **метаданные** записи.
 *
 * Проверяется то, что видит человек: многострочное поле с подписью «Описание»,
 * счётчик до `VAULT_SECRET_DESCRIPTION_MAX`, ошибка при превышении и блокировка
 * создания (лимит тот же, что у серверной схемы, — иначе UI пропускал бы ввод,
 * на который сервер отвечает `400 VALIDATION_ERROR`).
 */
describe('SecretForm — описание (PROP-145, шаг 2c)', () => {
  const counter = (): string =>
    query('secret-form-description-counter')?.textContent?.trim() ?? ''

  it('поле «Описание» — textarea со счётчиком', async () => {
    const form = await renderForm()

    const description = query('secret-form-description') as HTMLTextAreaElement
    expect(description).toBeTruthy()
    expect(description.tagName).toBe('TEXTAREA')
    expect(description.rows).toBe(2)
    expect(description.getAttribute('placeholder')).toBe(
      enDict['secrets.form.descriptionPlaceholder'],
    )
    // Подпись и подсказка — из словаря (не захардкоженный текст).
    expect(labelTextOf(description)).toBe(enDict['secrets.form.description'])
    expect(form.container.textContent).toContain(enDict['secrets.form.descriptionHint'])
    // Счётчик считает **значимые** символы (края обрезаются).
    expect(counter()).toBe(`0 / ${VAULT_SECRET_DESCRIPTION_MAX}`)

    await setInputValue('secret-form-description', '  for gitverse releases  ')
    expect(counter()).toBe(`21 / ${VAULT_SECRET_DESCRIPTION_MAX}`)
  })

  it('описание уходит в значения формы как метаданные', async () => {
    const form = await renderForm()

    await setInputValue('secret-form-name', 'gitverse')
    await setInputValue('secret-form-value', SECRET_VALUE)
    await setInputValue('secret-form-description', 'Токен публикаций в Gitea')
    await clickSubmit()

    expect(form.submitted().description).toBe('Токен публикаций в Gitea')
    // Описание — метаданные: в значении материала его нет.
    expect(buildSecretValue(form.submitted()).value).toBe(SECRET_VALUE)
  })

  it('длиннее лимита: ошибка под полем и «Создать» заблокирована', async () => {
    const form = await renderForm()

    await setInputValue('secret-form-name', 'gitverse')
    await setInputValue('secret-form-value', SECRET_VALUE)
    expect(submitButton().disabled).toBe(false)

    await setInputValue('secret-form-description', 'x'.repeat(VAULT_SECRET_DESCRIPTION_MAX + 1))
    expect(counter()).toBe(`${VAULT_SECRET_DESCRIPTION_MAX + 1} / ${VAULT_SECRET_DESCRIPTION_MAX}`)
    expect(form.container.textContent).toContain(enDict['secrets.form.error.descriptionTooLong'])
    expect(submitButton().disabled).toBe(true)

    // Вернулись в лимит — ошибки нет, форма снова отправляется.
    await setInputValue('secret-form-description', 'x'.repeat(VAULT_SECRET_DESCRIPTION_MAX))
    expect(form.container.textContent).not.toContain(
      enDict['secrets.form.error.descriptionTooLong'],
    )
    expect(submitButton().disabled).toBe(false)
  })

  it('при правке описание приходит из записи и меняется в PATCH-значениях', async () => {
    const form = await renderForm({
      mode: 'edit',
      secret: {
        id: 'sec_1',
        name: 'gitverse',
        description: 'Токен публикаций',
        scope: 'instance',
        projectId: null,
        kind: 'token',
        kindSpec: { header: 'X-Api-Key', prefix: '' },
        createdBy: 'u1',
        createdAt: '',
        updatedAt: '',
        mask: 'mask:1',
        hasRefresh: false,
        state: 'active',
        initialized: true,
        revealable: true,
      },
    })

    expect((query('secret-form-description') as HTMLTextAreaElement).value).toBe(
      'Токен публикаций',
    )

    await setInputValue('secret-form-description', '')
    await clickSubmit()
    // Пустая строка — «описания нет» (сервер удаляет его по `description: ''`).
    expect(form.submitted().description).toBe('')
  })
})

/**
 * PROP-145 (шаг 2c): кнопка «показать значение» у полей под маской.
 *
 * Значение остаётся write-only: кнопка переключает только `type` поля, а в её
 * `title`/`aria-label` попадает подпись действия, не материал. Раскрытое
 * значение не «переживает» смену вида записи и отправку формы.
 */
describe('SecretForm — кнопка «показать значение» (PROP-145, шаг 2c)', () => {
  const valueField = (): HTMLInputElement => query('secret-form-value') as HTMLInputElement
  const toggle = (): HTMLButtonElement =>
    query('secret-form-value-toggle') as HTMLButtonElement

  it('переключает type password ↔ text и aria-pressed', async () => {
    const form = await renderForm()
    await setInputValue('secret-form-value', SECRET_VALUE)

    expect(valueField().type).toBe('password')
    expect(valueField().getAttribute('autocomplete')).toBe('off')
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
    expect(toggle().getAttribute('aria-label')).toBe(enDict['secrets.form.showValue'])

    await clickReveal()
    expect(valueField().type).toBe('text')
    expect(toggle().getAttribute('aria-pressed')).toBe('true')
    expect(toggle().getAttribute('aria-label')).toBe(enDict['secrets.form.hideValue'])
    expect(toggle().getAttribute('title')).toBe(enDict['secrets.form.hideValue'])

    // Раскрытие не выносит значение за пределы поля ввода.
    expect(htmlOutsideFields(form.container)).not.toContain(SECRET_VALUE)

    await clickReveal()
    expect(valueField().type).toBe('password')
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
    expect(toggle().getAttribute('title')).toBe(enDict['secrets.form.showValue'])
  })

  it('в title/aria-label кнопки нет значения и его фрагментов', async () => {
    await renderForm()
    await setInputValue('secret-form-value', SECRET_VALUE)

    for (const revealed of [false, true]) {
      if (revealed) await clickReveal()
      const button = toggle()
      const label = button.getAttribute('aria-label') ?? ''
      const title = button.getAttribute('title') ?? ''
      expect(label).not.toBe('')
      expect(label).not.toContain(SECRET_VALUE)
      expect(title).not.toContain(SECRET_VALUE)
      // Ни фрагмента материала: первые символы значения тоже не утекают.
      expect(label).not.toContain(SECRET_VALUE.slice(0, 6))
      expect(title).not.toContain(SECRET_VALUE.slice(0, 6))
      expect(button.outerHTML).not.toContain(SECRET_VALUE)
    }
  })

  it('смена вида возвращает значение под маску', async () => {
    await renderForm()
    await setInputValue('secret-form-value', SECRET_VALUE)
    await clickReveal()
    expect(valueField().type).toBe('text')

    await setKind('dsn')
    expect((query('secret-form-value') as HTMLInputElement).type).toBe('password')
  })

  it('после отправки формы значение снова скрыто', async () => {
    await renderForm()
    await setInputValue('secret-form-name', 'gitverse')
    await setInputValue('secret-form-value', SECRET_VALUE)
    await clickReveal()
    expect(valueField().type).toBe('text')

    await clickSubmit()
    expect(valueField().type).toBe('password')
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
  })

  it('basic: глазик у пароля, без значения в разметке', async () => {
    const form = await renderForm()
    await setKind('basic')
    await setInputValue('secret-form-password', PASSWORD)

    expect((query('secret-form-password') as HTMLInputElement).type).toBe('password')
    await clickReveal('secret-form-password')
    expect((query('secret-form-password') as HTMLInputElement).type).toBe('text')
    expect(htmlOutsideFields(form.container)).not.toContain(PASSWORD)
  })

  it('pem: кнопки-глазика нет — это многострочный текст', async () => {
    await renderForm()
    await setKind('pem')

    expect((query('secret-form-value') as HTMLTextAreaElement).tagName).toBe('TEXTAREA')
    expect(query('secret-form-value-toggle')).toBeNull()
  })
})

/**
 * PROP-145 (шаг 2c): пары полей метаданных.
 *
 * Дефолт (`Authorization`/`Bearer `) показывается подсказкой **внутри** поля, а
 * подпись остаётся названием поля: «(по умолчанию …)» в подписи — это шум,
 * который к тому же расходится с фактическим значением после правки.
 */
describe('SecretForm — подписи и дефолты парных полей (PROP-145, шаг 2c)', () => {
  it('подписи без «по умолчанию», дефолты — в placeholder', async () => {
    await renderForm()

    const header = query('secret-form-header') as HTMLInputElement
    const prefix = query('secret-form-prefix') as HTMLInputElement

    expect(labelTextOf(header)).toBe(enDict['secrets.form.header'])
    expect(labelTextOf(prefix)).toBe(enDict['secrets.form.prefix'])
    for (const label of [labelTextOf(header), labelTextOf(prefix)]) {
      expect(label.toLowerCase()).not.toContain('default')
      expect(label.toLowerCase()).not.toContain('по умолчанию')
      // В подписи нет и самого значения дефолта — оно в подсказке поля.
      expect(label).not.toContain('Authorization')
      expect(label).not.toContain('Bearer')
    }

    expect(header.getAttribute('placeholder')).toBe('Authorization')
    expect(prefix.getAttribute('placeholder')).toBe('Bearer ')
    // Дефолт подставлен и значением: подсказка не единственный его источник.
    expect(header.value).toBe('Authorization')
    expect(prefix.value).toBe('Bearer ')
  })

  it('правка: подписи те же, дефолты — только подсказкой', async () => {
    await renderForm({
      mode: 'edit',
      secret: {
        id: 'sec_1',
        name: 'gitverse',
        scope: 'instance',
        projectId: null,
        kind: 'token',
        kindSpec: {},
        createdBy: 'u1',
        createdAt: '',
        updatedAt: '',
        mask: 'mask:1',
        hasRefresh: false,
        state: 'active',
        initialized: true,
        revealable: true,
      },
    })

    const header = query('secret-form-header') as HTMLInputElement
    const prefix = query('secret-form-prefix') as HTMLInputElement
    expect(labelTextOf(header)).toBe(enDict['secrets.form.header'])
    expect(labelTextOf(prefix)).toBe(enDict['secrets.form.prefix'])
    expect(header.getAttribute('placeholder')).toBe('Authorization')
    expect(prefix.getAttribute('placeholder')).toBe('Bearer ')
  })
})
