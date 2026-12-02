import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  findVaultSecretTokens,
  parseVaultSecretToken,
  VAULT_SECRET_TOKEN_REGEX,
  type VaultSecretMeta,
  type VaultSecretState,
  type VaultSecretTokenRef,
} from '@itphx/synth-shared/types'
import { cn, resolveColor } from '@/lib/utils'
import { synthApi, type AgentInfo } from '@/lib/api/synthApi'
import { useI18n } from '@/lib/i18n'
import { STATE_LABEL_KEYS, resolveSecretState } from '@/lib/vault/secretState'
import { SECRETS_INSTANCE_KEY, useSecretsStore } from '@/stores/secretsStore'
import { MarkdownContent, MENTION_TOKEN_REGEX } from './MarkdownContent'
import type { MediaPlaceholderHint } from './MarkdownContent'

/**
 * Плейсхолдер секрета LLM Gateway (ADR-036): ⟦SYNTH_SECRET_N⟧.
 * Реальные значения приходят в message.metadata.secrets как { placeholder: value }.
 */
export const SECRET_PLACEHOLDER_REGEX = /⟦SYNTH_SECRET_(\d+)⟧/g

/**
 * ADR-153 §2: **ссылка** на секрет в тексте — `⟦SYNTH_SECRET:<адрес>⟧`.
 *
 * Независимая копия шаблона shared: у экспортируемого есть состояние
 * (`lastIndex`), а нам нужны повторные проходы с `replace`.
 */
const SECRET_REF_TOKEN_REGEX = new RegExp(VAULT_SECRET_TOKEN_REGEX.source, 'gu')

export interface SecretSegment {
  type: 'text' | 'secret' | 'secret-ref'
  value: string
}

/** v2-токены внутри текстового куска → сегменты `text`/`secret-ref`. */
function splitRefTokens(text: string): SecretSegment[] {
  if (!text) return []
  const out: SecretSegment[] = []
  let last = 0
  SECRET_REF_TOKEN_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SECRET_REF_TOKEN_REGEX.exec(text)) !== null) {
    // Невалидный адрес — обычный текст (как и в `findVaultSecretTokens`).
    if (!parseVaultSecretToken(match[0])) continue
    if (match.index > last) out.push({ type: 'text', value: text.slice(last, match.index) })
    out.push({ type: 'secret-ref', value: match[0] })
    last = match.index + match[0].length
  }
  if (last < text.length) out.push({ type: 'text', value: text.slice(last) })
  return out
}

/**
 * Разбивает текст на сегменты «обычный текст» / legacy-плейсхолдер /
 * v2-ссылка на секрет (ADR-153 §2).
 */
export function splitBySecretPlaceholders(content: string): SecretSegment[] {
  if (!content) return []
  const segments: SecretSegment[] = []
  let lastIndex = 0
  SECRET_PLACEHOLDER_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SECRET_PLACEHOLDER_REGEX.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push(...splitRefTokens(content.slice(lastIndex, match.index)))
    }
    segments.push({ type: 'secret', value: match[0] })
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < content.length) {
    segments.push(...splitRefTokens(content.slice(lastIndex)))
  }
  return segments
}

interface SecretPlaceholderProps {
  /** Полный плейсхолдер вида ⟦SYNTH_SECRET_N⟧. */
  placeholder: string
  /** Реальное значение из message.metadata.secrets (может отсутствовать). */
  value?: string
  /** Сессия для аудита раскрытия (fire-and-forget). */
  sessionId?: string
}

export function SecretPlaceholder({ placeholder, value, sessionId }: SecretPlaceholderProps) {
  const { t } = useI18n()
  const [revealed, setRevealed] = useState(false)
  const canReveal = value != null && value !== ''

  const handleClick = () => {
    if (!canReveal) return
    const next = !revealed
    setRevealed(next)
    if (next) {
      // Аудит раскрытия: fire-and-forget, не блокируем UI при отсутствии эндпоинта.
      synthApi.auditRevealed(sessionId, placeholder).catch(() => {})
    }
  }

  if (!canReveal) {
    return (
      <span
        title={placeholder}
        className="secret-placeholder [font:inherit] select-none align-baseline text-muted-foreground"
      >
        {t('gateway.secret.hidden')}
      </span>
    )
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      title={revealed ? 'Скрыть значение' : `Показать значение: ${placeholder}`}
      className={cn(
        'secret-placeholder [font:inherit] cursor-pointer select-none align-baseline transition-colors',
        revealed
          ? 'text-[color:var(--palette-3)]'
          : 'text-[color:var(--palette-13)] hover:opacity-80',
      )}
    >
      {revealed ? value : t('gateway.secret.hidden')}
    </button>
  )
}

/**
 * ADR-153 §2: видимая подпись ссылки на секрет — `&имя` либо `&имя:ключ`.
 *
 * Сам токен `⟦SYNTH_SECRET:<адрес>⟧` человеку не показываем: адрес длинный, а
 * скоуп/описание живут в подсказке чипа.
 */
export function secretRefLabel(ref: Pick<VaultSecretTokenRef, 'name' | 'key'>): string {
  return ref.key === null ? `&${ref.name}` : `&${ref.name}:${ref.key}`
}

/**
 * Метаданные ссылки из стора секретов — **без значения**: в сторе его нет и
 * быть не может (наружу отдаётся только маска, ADR-151).
 */
export interface SecretRefMeta {
  scope: 'instance' | 'project'
  /** Состояние записи; `null` — записи в сторе нет (удалена либо не прочитана). */
  state: VaultSecretState | null
  /** Список скоупа прочитан — значит `state: null` читается как «записи нет». */
  loaded: boolean
  description?: string
}

/** Модель чипа: то, что реально попадает в DOM (имя, скоуп, состояние). */
export interface SecretRefChipModel {
  /** Видимая подпись: `&имя` либо `&имя:ключ`. */
  label: string
  /** Подсказка: скоуп/состояние/описание. Значение секрета сюда не попадает. */
  title: string
  /** Пометка «недоступен»; пустая строка — запись в строю. */
  mark: string
}

/** Подписи чипа (i18n подставляет вызывающий код — модуль остаётся чистым). */
export interface SecretRefChipTexts {
  scopeInstance: string
  scopeProject: string
  unavailable: string
  stateLabel: (state: VaultSecretState) => string
}

/** Скоуп-ключ стора секретов: `instance` либо `projectId` (`secretsStore`). */
export function secretScopeKeyOf(projectId: string | null): string {
  return projectId ?? SECRETS_INSTANCE_KEY
}

/** Метаданные ссылки по прочитанным спискам стора (значений в них нет). */
export function resolveSecretRefMeta(
  ref: VaultSecretTokenRef,
  items: Record<string, VaultSecretMeta[] | undefined>,
): SecretRefMeta {
  const list = items[secretScopeKeyOf(ref.projectId)]
  const found = list?.find((item) => item.name === ref.name)
  const meta: SecretRefMeta = {
    scope: ref.projectId ? 'project' : 'instance',
    state: found ? resolveSecretState(found.state) : null,
    loaded: list !== undefined,
  }
  if (found?.description) meta.description = found.description
  return meta
}

/**
 * Модель чипа по адресу и метаданным.
 *
 * Имя и ключ берутся из адреса токена, описание/состояние — из метаданных; ни в
 * одном поле чипа нет значения секрета.
 */
export function buildSecretRefChipModel(
  ref: VaultSecretTokenRef,
  meta: SecretRefMeta,
  texts: SecretRefChipTexts,
): SecretRefChipModel {
  const label = secretRefLabel(ref)
  const scope = meta.scope === 'project' ? texts.scopeProject : texts.scopeInstance
  if (meta.state === null) {
    // Список прочитан, записи нет — секрет удалён (или недоступен этому читателю).
    const gone = meta.loaded
    return {
      label,
      title: gone ? `${scope} · ${texts.unavailable}` : scope,
      mark: gone ? texts.unavailable : '',
    }
  }
  const state = resolveSecretState(meta.state)
  const available = state === 'active'
  return {
    label,
    title: available
      ? [scope, texts.stateLabel(state), meta.description].filter(Boolean).join(' · ')
      : [scope, texts.unavailable].join(' · '),
    mark: available ? '' : texts.unavailable,
  }
}

/**
 * Классы чипа ссылки: один набор на оба пути рендера (React-элемент и HTML
 * после `marked`), иначе чип в истории выглядел бы по-разному в plain- и
 * markdown-режимах пользовательского сообщения.
 */
const SECRET_REF_CHIP_CLASS =
  'synth-secret-ref inline-flex max-w-full items-baseline gap-1 rounded bg-muted px-1 py-0.5 align-baseline [font:inherit] text-[0.8125rem] text-foreground'
const SECRET_REF_LABEL_CLASS = 'font-mono break-all'
const SECRET_REF_MARK_CLASS = 'shrink-0 text-[0.6875rem] text-muted-foreground'

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Экранирование текста чипа перед вставкой в HTML (адрес приходит из текста). */
function escapeChipHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch)
}

/** Чип ссылки как HTML-строка — для пути `marked` → `DOMPurify.sanitize`. */
export function secretRefChipHtml(model: SecretRefChipModel): string {
  const mark = model.mark
    ? `<span class="${SECRET_REF_MARK_CLASS}">${escapeChipHtml(model.mark)}</span>`
    : ''
  return (
    `<span class="${SECRET_REF_CHIP_CLASS}"` +
    ` data-secret-ref="${escapeChipHtml(model.label)}"` +
    ` data-secret-state="${mark ? 'unavailable' : 'active'}"` +
    ` title="${escapeChipHtml(model.title)}">` +
    `<span class="${SECRET_REF_LABEL_CLASS}">${escapeChipHtml(model.label)}</span>` +
    `${mark}</span>`
  )
}

/** Чип ссылки на секрет (React): `&имя` (+ пометка), значения в разметке нет. */
export function SecretRefChip({ model }: { model: SecretRefChipModel }) {
  return (
    <span
      data-secret-ref={model.label}
      data-secret-state={model.mark ? 'unavailable' : 'active'}
      title={model.title}
      className={SECRET_REF_CHIP_CLASS}
    >
      <span className={SECRET_REF_LABEL_CLASS}>{model.label}</span>
      {model.mark && <span className={SECRET_REF_MARK_CLASS}>{model.mark}</span>}
    </span>
  )
}

/**
 * Скоупы, по которым метаданные уже запрошены (один запрос на страницу).
 *
 * Без этой защиты каждый чип в истории дёргал бы `/secrets` — а значения нам
 * не нужны вовсе, только имена/описания/состояния.
 */
const requestedSecretScopes = new Set<string>()

/**
 * Просит прочитать список метаданных скоупа (значений в ответе нет).
 *
 * Ошибка чтения гасится стором (`secretsStore.fetchSecrets`), поэтому чип
 * остаётся с именем из адреса, без описания.
 */
export function requestSecretScope(projectId: string | null): void {
  const key = secretScopeKeyOf(projectId)
  if (requestedSecretScopes.has(key)) return
  requestedSecretScopes.add(key)
  if (useSecretsStore.getState().items[key] !== undefined) return
  void useSecretsStore.getState().fetchSecrets({
    scope: projectId ? 'project' : 'instance',
    projectId,
  })
}

/** Подписи чипа из текущего словаря. */
function useSecretRefChipTexts(): SecretRefChipTexts {
  const { t } = useI18n()
  return {
    scopeInstance: t('chat.secretChip.scope.instance'),
    scopeProject: t('chat.secretChip.scope.project'),
    unavailable: t('chat.secretChip.unavailable'),
    stateLabel: (state: VaultSecretState) => t(STATE_LABEL_KEYS[state]),
  }
}

/** Модель чипа по самому токену (React-путь: `SecretRefChip`). */
export function useSecretRefChipModel(token: string): SecretRefChipModel | null {
  const ref = useMemo(() => parseVaultSecretToken(token), [token])
  const items = useSecretsStore((s) => s.items)
  const texts = useSecretRefChipTexts()

  useEffect(() => {
    if (ref) requestSecretScope(ref.projectId)
  }, [ref])

  if (!ref) return null
  return buildSecretRefChipModel(ref, resolveSecretRefMeta(ref, items), texts)
}

/**
 * Фабрика чипов для HTML-пути.
 *
 * Стабильна между рендерами (зависит от словаря и прочитанных метаданных):
 * `MarkdownContent` пересобирает разметку на каждое новое значение
 * `transformHtml` — нестабильная фабрика гоняла бы полный парс markdown зря.
 */
function useSecretRefChipFactory(): (token: string) => SecretRefChipModel | null {
  const { t } = useI18n()
  const items = useSecretsStore((s) => s.items)
  return useCallback(
    (token: string) => {
      const ref = parseVaultSecretToken(token)
      if (!ref) return null
      const texts: SecretRefChipTexts = {
        scopeInstance: t('chat.secretChip.scope.instance'),
        scopeProject: t('chat.secretChip.scope.project'),
        unavailable: t('chat.secretChip.unavailable'),
        stateLabel: (state: VaultSecretState) => t(STATE_LABEL_KEYS[state]),
      }
      return buildSecretRefChipModel(ref, resolveSecretRefMeta(ref, items), texts)
    },
    [items, t],
  )
}

interface SecretMarkdownProps {
  content: string
  secrets?: Record<string, string>
  sessionId?: string
  className?: string
  /** Идёт стриминг ответа — markdown парсится отложенно (см. `MarkdownContent`). */
  streaming?: boolean
  /** Реестр агентов — для подсветки `@`-упоминаний в ответе. */
  agents?: AgentInfo[]
  /** Подсвечивать `@`-упоминания известных агентов цветом агента. */
  highlightMentions?: boolean
}

/** Базовые классы inline-маркера секрета в markdown (наследует шрифт от .markdown-content). */
const SECRET_PH_BASE_CLASS =
  'synth-secret-ph cursor-pointer select-none [font:inherit] align-baseline transition-colors'
const SECRET_PH_HIDDEN_CLASS = `${SECRET_PH_BASE_CLASS} text-[color:var(--palette-13)] hover:opacity-80`
const SECRET_PH_REVEALED_CLASS = `${SECRET_PH_BASE_CLASS} text-[color:var(--palette-3)]`
const SECRET_PH_UNAVAILABLE_CLASS = `${SECRET_PH_BASE_CLASS} cursor-default text-muted-foreground`

/**
 * Заменяет плейсхолдеры ⟦SYNTH_SECRET_N⟧ в HTML-строке (результат marked.parser)
 * на inline-маркер `<span class="synth-secret-ph" ...>`. Вызывается ПОСЛЕ парсинга
 * markdown и ДО DOMPurify.sanitize: в обычном тексте, внутри <pre><code> и <code>
 * спан становится настоящим элементом (DOMPurify пропускает span), а не
 * экранированным текстом (ADR-036).
 *
 * ADR-153 §2: если передан `chipFor`, тем же проходом заменяются v2-ссылки
 * `⟦SYNTH_SECRET:<адрес>⟧` — на чип `&имя` (`&имя:ключ`). Значения в чип не
 * попадают: у v2-токена его нет на клиенте вообще, а в чипе живут только имя,
 * скоуп, состояние и описание.
 */
export function replaceSecretsInHtml(
  html: string,
  secrets: Record<string, string> | undefined,
  hiddenText: string,
  chipFor?: (token: string) => SecretRefChipModel | null,
): string {
  // SECRET_PLACEHOLDER_REGEX — global regex c lastIndex: сбросить перед replace.
  SECRET_PLACEHOLDER_REGEX.lastIndex = 0
  const withLegacy = html.replace(SECRET_PLACEHOLDER_REGEX, (ph) => {
    const value = secrets?.[ph]
    const title = value ? `Показать значение: ${ph}` : 'Значение недоступно'
    const cls = value ? SECRET_PH_HIDDEN_CLASS : SECRET_PH_UNAVAILABLE_CLASS
    return `<span class="${cls}" data-ph="${ph}" data-revealed="0" title="${title}">${hiddenText}</span>`
  })
  if (!chipFor) return withLegacy

  SECRET_REF_TOKEN_REGEX.lastIndex = 0
  return withLegacy.replace(SECRET_REF_TOKEN_REGEX, (token) => {
    const model = chipFor(token)
    // Невалидный адрес — оставляем литерал текстом (сообщение не ломается).
    return model ? secretRefChipHtml(model) : token
  })
}

/**
 * Клик по inline-маркеру секрета в готовом HTML: раскрыть значение или
 * свернуть его обратно. Общий обработчик для `SecretMarkdown` и
 * `SecretUserMarkdown` — разметка секретов у них одна и та же (ADR-036).
 *
 * Значение подставляется прямой правкой DOM (без React-состояния): маркеры
 * живут внутри `dangerouslySetInnerHTML`, их нет в React-дереве.
 */
function useSecretRevealHandler(
  secrets: Record<string, string> | undefined,
  sessionId?: string,
): (e: React.MouseEvent<HTMLDivElement>) => void {
  const { t } = useI18n()
  return useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('.synth-secret-ph')
      if (!el) return
      const placeholder = el.getAttribute('data-ph')
      if (!placeholder) return
      const value = secrets?.[placeholder]
      if (!value) return

      const revealed = el.getAttribute('data-revealed') === '1'
      if (!revealed) {
        // Раскрытие: «Значение скрыто» → реальное значение (слот палитры, «янтарный»), аудит fire-and-forget.
        el.textContent = value
        el.setAttribute('data-revealed', '1')
        el.className = SECRET_PH_REVEALED_CLASS
        el.title = 'Скрыть значение'
        synthApi.auditRevealed(sessionId, placeholder).catch(() => {})
      } else {
        // Сворачивание: значение → «Значение скрыто» (слот палитры, «фиолетовый»).
        el.textContent = t('gateway.secret.hidden')
        el.setAttribute('data-revealed', '0')
        el.className = SECRET_PH_HIDDEN_CLASS
        el.title = `Показать значение: ${placeholder}`
      }
    },
    [secrets, sessionId, t],
  )
}

/**
 * Markdown-контент с плейсхолдерами секретов (ADR-036).
 * Рендерится ОДИН раз через MarkdownContent: плейсхолдеры заменяются на inline-маркеры
 * `<span class="synth-secret-ph" data-ph="…">` ПОСЛЕ marked.parser и ДО DOMPurify.sanitize,
 * поэтому текст остаётся слитным, без переносов, а маркер работает и в обычном тексте,
 * и внутри fenced/inline code (span становится настоящим элементом).
 * Клик по маркеру раскрывает значение через прямую DOM-манипуляцию (без React-состояния).
 */
export function SecretMarkdown({
  content,
  secrets,
  sessionId,
  className = '',
  streaming = false,
  agents,
  highlightMentions = false,
}: SecretMarkdownProps) {
  const { t } = useI18n()
  // SECRET_PLACEHOLDER_REGEX — global regex c lastIndex: сбросить и до test, и до replace.
  SECRET_PLACEHOLDER_REGEX.lastIndex = 0
  const hasPlaceholder = SECRET_PLACEHOLDER_REGEX.test(content)
  SECRET_PLACEHOLDER_REGEX.lastIndex = 0
  // ADR-153 §2: v2-ссылки тоже требуют прохода трансформации — без него чипов
  // не будет (в тексте нет legacy-плейсхолдеров).
  const refScopes = useMemo(() => {
    const keys = new Set<string>()
    for (const token of findVaultSecretTokens(content)) keys.add(secretScopeKeyOf(token.projectId))
    return [...keys].join('\n')
  }, [content])

  useEffect(() => {
    if (!refScopes) return
    for (const key of refScopes.split('\n')) {
      requestSecretScope(key === SECRETS_INSTANCE_KEY ? null : key)
    }
  }, [refScopes])

  const hiddenText = t('gateway.secret.hidden')
  const chipFor = useSecretRefChipFactory()

  const transformHtml = useCallback(
    (html: string): string => replaceSecretsInHtml(html, secrets, hiddenText, chipFor),
    [secrets, hiddenText, chipFor],
  )

  const handleSecretClick = useSecretRevealHandler(secrets, sessionId)

  // Нет ни плейсхолдеров, ни v2-ссылок — обычный markdown без обвязки.
  if (!hasPlaceholder && !refScopes) {
    return (
      <MarkdownContent
        content={content}
        className={className}
        streaming={streaming}
        agents={agents}
        highlightMentions={highlightMentions}
      />
    )
  }

  return (
    <div onClick={handleSecretClick}>
      <MarkdownContent
        content={content}
        transformHtml={transformHtml}
        className={className}
        streaming={streaming}
        agents={agents}
        highlightMentions={highlightMentions}
      />
    </div>
  )
}

interface SecretPlainTextProps {
  content: string
  secrets?: Record<string, string>
  sessionId?: string
  /** Реестр агентов — для подсветки `@`-упоминаний в пользовательском сообщении. */
  agents?: AgentInfo[]
}

/**
 * Токен упоминания агента в тексте: `@<agentId>`.
 * id может содержать дефис (`security-auditor`) — поэтому класс символов шире
 * `\w`. Регулярка общая с markdown-рендером (`MarkdownContent`), чтобы граница
 * упоминания не расходилась в plain-тексте и в разметке.
 */
export const MENTION_REGEX = MENTION_TOKEN_REGEX

export interface MentionSegment {
  type: 'text' | 'mention'
  value: string
  agent?: AgentInfo
}

/**
 * Разбивает текст на сегменты «обычный текст» / «упоминание агента».
 * Упоминанием считается только `@<id>` известного агента; неизвестные токены
 * остаются обычным текстом — сообщение не ломается.
 */
export function splitMentions(text: string, agents: AgentInfo[]): MentionSegment[] {
  if (!text || agents.length === 0) return [{ type: 'text', value: text }]
  const segments: MentionSegment[] = []
  let lastIndex = 0
  MENTION_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MENTION_REGEX.exec(text)) !== null) {
    const agent = agents.find((a) => a.id === match![1])
    if (!agent) continue
    if (match.index > lastIndex) {
      segments.push({ type: 'text', value: text.slice(lastIndex, match.index) })
    }
    segments.push({ type: 'mention', value: match[0], agent })
    lastIndex = match.index + match[0].length
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) })
  }
  return segments.length > 0 ? segments : [{ type: 'text', value: text }]
}

/** Инлайн-подсветка `@`-упоминаний цветом иконки/агента. */
function renderMentions(text: string, agents: AgentInfo[], keyBase: string) {
  return splitMentions(text, agents).map((seg, i) =>
    seg.type === 'mention' && seg.agent ? (
      <span
        key={`${keyBase}-${i}`}
        data-mention={seg.agent.id}
        className="font-medium"
        style={{ color: resolveColor(seg.agent.color) }}
      >
        {seg.value}
      </span>
    ) : (
      <span key={`${keyBase}-${i}`}>{seg.value}</span>
    ),
  )
}

/** Plain-text контент (сообщения пользователя): плейсхолдеры/ссылки секретов + подсветка `@`-упоминаний. */
export function SecretPlainText({ content, secrets, sessionId, agents = [] }: SecretPlainTextProps) {
  const segments = splitBySecretPlaceholders(content)
  if (agents.length === 0 && segments.length === 1 && segments[0]!.type === 'text') {
    return <p className="text-sm whitespace-pre-wrap">{content}</p>
  }
  return (
    <p className="text-sm whitespace-pre-wrap">
      {segments.map((seg, i) =>
        seg.type === 'text' ? (
          <span key={i}>
            {agents.length === 0 ? seg.value : renderMentions(seg.value, agents, `t${i}`)}
          </span>
        ) : seg.type === 'secret-ref' ? (
          <SecretRefChipToken key={i} token={seg.value} />
        ) : (
          <SecretPlaceholder
            key={i}
            placeholder={seg.value}
            value={secrets?.[seg.value]}
            sessionId={sessionId}
          />
        ),
      )}
    </p>
  )
}

/**
 * Чип v2-ссылки по самому токену: адрес разбирается, метаданные берутся из
 * стора секретов (только имена/описания/состояния — значения в сторе нет).
 */
export function SecretRefChipToken({ token }: { token: string }) {
  const model = useSecretRefChipModel(token)
  if (!model) return <span className="[font:inherit]">{token}</span>
  return <SecretRefChip model={model} />
}

interface SecretUserMarkdownProps {
  content: string
  secrets?: Record<string, string>
  sessionId?: string
  /** Реестр агентов — для подсветки `@`-упоминаний. */
  agents?: AgentInfo[]
  /** `markdown` — разметка (по умолчанию), `plain` — текст как набран. */
  mode: 'markdown' | 'plain'
  /**
   * Вложения сообщения — для подсветки их плейсхолдеров в тексте
   * (`[image: photo.png]`): подсвечивается только реально прикреплённое и
   * доступное вложение (см. `MarkdownContent`).
   */
  mediaPlaceholders?: MediaPlaceholderHint[]
}

/**
 * Текст сообщения пользователя: markdown-разметка или обычный текст.
 *
 * `plain` — прежнее поведение (`SecretPlainText`): текст как набран,
 * переносы сохраняются, `@`-упоминания подсвечены цветом агента.
 *
 * `markdown` — тот же рендер, что у ответа агента (`MarkdownContent`):
 *  - `escapeRawHtml` — сырой HTML текста остаётся **текстом** (человек видит
 *    ровно то, что набрал); fenced-код и инлайн-код не затрагиваются;
 *  - `highlightMentions` — `@<id>` известных агентов подсвечиваются цветом
 *    агента (тот же контракт, что у ответа агента: «везде»);
 *  - плейсхолдеры секретов (ADR-036) заменяются на inline-маркеры тем же
 *    `replaceSecretsInHtml`, что и в `SecretMarkdown`, и раскрываются кликом;
 *  - v2-ссылки (ADR-153 §2) заменяются чипами `&имя` — тем же проходом.
 *
 * Хуки вызываются **всегда** (без раннего `return`): режим переключается
 * пользователем прямо в открытом чате, порядок хуков меняться не должен.
 */
export function SecretUserMarkdown({
  content,
  secrets,
  sessionId,
  agents = [],
  mode,
  mediaPlaceholders,
}: SecretUserMarkdownProps) {
  const { t } = useI18n()
  const hiddenText = t('gateway.secret.hidden')
  const chipFor = useSecretRefChipFactory()
  // ADR-153 §2: скоупы v2-ссылок нужны и в plain-режиме (`SecretRefChipToken`
  // просит метаданные сам, но здесь мы собираем их одним запросом на сообщение).
  const refScopes = useMemo(() => {
    const keys = new Set<string>()
    for (const token of findVaultSecretTokens(content)) keys.add(secretScopeKeyOf(token.projectId))
    return [...keys].join('\n')
  }, [content])

  useEffect(() => {
    if (!refScopes) return
    for (const key of refScopes.split('\n')) {
      requestSecretScope(key === SECRETS_INSTANCE_KEY ? null : key)
    }
  }, [refScopes])

  const transformHtml = useCallback(
    (html: string): string => replaceSecretsInHtml(html, secrets, hiddenText, chipFor),
    [secrets, hiddenText, chipFor],
  )

  const handleSecretClick = useSecretRevealHandler(secrets, sessionId)

  if (mode === 'plain') {
    return (
      <SecretPlainText content={content} secrets={secrets} sessionId={sessionId} agents={agents} />
    )
  }

  return (
    <div onClick={handleSecretClick}>
      <MarkdownContent
        content={content}
        transformHtml={transformHtml}
        escapeRawHtml
        highlightMentions
        agents={agents}
        mediaPlaceholders={mediaPlaceholders}
      />
    </div>
  )
}
