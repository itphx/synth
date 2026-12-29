import { useI18n } from '@/lib/i18n'
import { useNotification } from '@/hooks/useNotification'
import { usePanelPagination } from '@/hooks/usePanelPagination'
import { formatDateTime } from '@/lib/formatDate'
import { type ProjectMcpResponse } from '@/lib/api/synthApi'
import { IconToggle } from '@/components/ui/Toggle'
import { PanelAddButton } from '@/components/ui/PanelControls'
import { PanelSection, PanelSectionEmpty } from '@/components/panels/PanelSection'
import { PanelCard, type PanelCardBadge, type PanelCardField } from '@/components/ui/PanelCard'
import { usePanelTabLoading } from '@/components/panels/PanelTab'
import { PanelListFooter } from '@/components/panels/PanelListFooter'
import { mcpRegistryErrorMessage, useMcpStore } from '@/stores/mcpStore'
import { McpRegistryForm } from '@/components/settings/McpRegistryForm'
import { useMcpSecretLabels } from '@/components/settings/useMcpSecretLabels'
import { useMcpRegistryEditor } from '@/components/settings/useMcpRegistryEditor'
import type { McpRegistryEntry } from '@itphx/synth-shared'

/**
 * ADR-071 §2.4 / PROP-146: проектный скоуп MCP.
 *
 * Список — `knownServers` проекта: instance-записи (`scopeId: null`) плюс
 * **проектные** записи этого проекта. Разделение прав следует модели PROP-146:
 *
 * - instance-запись — проект управляет только тумблерами «Доступен»/
 *   «По умолчанию» (сам сервер принадлежит инстансу);
 * - проектная запись (`origin: 'project'`) — принадлежит проекту: здесь её
 *   создают, правят и удаляют. `stdio` в проекте запрещён (запуск процесса —
 *   произвольный код на инстансе), поэтому форма предлагает только http/sse.
 */
export function ProjectMcpBlock({
  projectId,
  mcp,
  registry,
  sources,
  remote,
  failed,
  onToggle,
  isPending,
  onRegistryChanged,
  readOnly = false,
}: {
  /** Проект скоупа — им же помечается создаваемая проектная запись (PROP-146). */
  projectId: string
  mcp: ProjectMcpResponse | null
  registry: McpRegistryEntry[]
  /**
   * PROP-125: источник каждого известного сервера (`local`/`server`).
   * Отсутствие карты — источник неизвестен, бейдж «серверный» не рисуется.
   */
  sources: Record<string, 'local' | 'server'>
  /** Проект удалённого мира гибрида — все его серверы живут на сервере. */
  remote?: boolean
  failed?: boolean
  onToggle: (name: string, kind: 'enabled' | 'defaultOn') => void
  isPending: (name: string) => boolean
  /** PROP-146: перечитать скоуп и реестр после правки проектных записей. */
  onRegistryChanged: () => void
  /** PROP-154: архивный проект — read-only: тумблеры заблокированы, правки/создания нет. */
  readOnly?: boolean
}) {
  const { t, locale } = useI18n()
  const { notify } = useNotification()
  const addRegistryEntry = useMcpStore((s) => s.addRegistryEntry)
  const updateRegistryEntry = useMcpStore((s) => s.updateRegistryEntry)
  const deleteRegistryEntry = useMcpStore((s) => s.deleteRegistryEntry)

  /**
   * Редактор **проектной** записи реестра (PROP-146).
   *
   * - скоуп (`origin: 'project'` + `projectId`) задаётся только при создании:
   *   для сервера он неизменяем (`MCP_SCOPE_IMMUTABLE`);
   * - флаг `enabledByDefault` («включён по умолчанию для новых проектов») —
   *   свойство instance-записи, проектной он не отправляется.
   */
  const editor = useMcpRegistryEditor({
    addEntry: async (input) => {
      await addRegistryEntry({
        name: input.name,
        config: input.config,
        origin: 'project',
        projectId,
        remoteMode: input.remoteMode,
      })
      onRegistryChanged()
    },
    updateEntry: async (id, input) => {
      await updateRegistryEntry(id, {
        name: input.name,
        config: input.config,
        remoteMode: input.remoteMode,
      })
      onRegistryChanged()
    },
    deleteEntry: async (id) => {
      await deleteRegistryEntry(id)
      onRegistryChanged()
    },
    // Ошибка сервера — как есть; исключение — запрет stdio в проекте
    // (`MCP_PROJECT_STDIO_FORBIDDEN`, PROP-146) и отказы секретов vault
    // (`MCP_SECRET_*`, PROP-145): оба приходят машинными кодами и переводятся
    // тем же правилом, что и в сторе (`mcpRegistryErrorMessage`), иначе
    // пользователю ушла бы серверная строка.
    onError: (message, error) => {
      notify({
        text: t('projectTab.mcp.saveError', { error: mcpRegistryErrorMessage(error, message) }),
        type: 'error',
        category: 'error',
      })
    },
  })

  // PROP-145: подписи ссылок на секреты vault в списке серверов проекта.
  const secretLabel = useMcpSecretLabels(registry.map((entry) => entry.config.auth))
  const knownServers = mcp?.knownServers ?? []
  const pagination = usePanelPagination({ total: knownServers.length, loaded: knownServers.length })
  // Загрузка MCP-скоупа проекта — общей полосой вкладки, без строки в потоке.
  usePanelTabLoading(!mcp && !failed)

  const form = editor.editing ? (
    <McpRegistryForm
      title={editor.editing === '__new__' ? t('projectTab.mcp.newServer') : t('projectTab.mcp.editServer')}
      editing={editor.editing !== '__new__'}
      name={editor.formName}
      onNameChange={editor.setFormName}
      config={editor.formConfig}
      onConfigChange={editor.updateConfig}
      allowStdio={false}
      typeDescription={t('projectTab.mcp.httpOnly')}
      // PROP-145: проектная запись может ссылаться на секреты своего проекта
      // (и на instance-секреты) — скоуп передаётся форме, чтобы он знал список.
      projectId={projectId}
      saving={editor.savingForm}
      onSave={editor.handleSave}
      onCancel={editor.closeForm}
    />
  ) : null

  if (!mcp) {
    // Отказ загрузки — пустое состояние с причиной (иначе блок висел бы
    // «Загрузка…» вечно: повтора запроса у панели нет).
    if (failed) {
      return (
        <PanelSection title={t('projectTab.mcp.title')}>
          <PanelSectionEmpty
            icon="plug"
            title={t('projectTab.mcp.loadError')}
            testId="project-mcp-error"
          />
        </PanelSection>
      )
    }
    return null
  }

  const entryByName = new Map(registry.map((entry) => [entry.name, entry]))

  return (
    <PanelSection
      title={t('projectTab.mcp.title')}
      count={String(mcp.knownServers.length)}
      testId="project-mcp-section"
      actions={
        !editor.editing && !readOnly ? (
          <PanelAddButton
            label={t('projectTab.mcp.addServer')}
            onClick={editor.openAdd}
            testId="project-mcp-add"
          />
        ) : undefined
      }
    >
    <div className="flex flex-col gap-2" data-testid="project-mcp-block">
      {form}

      {mcp.knownServers.length === 0 ? (
        <PanelSectionEmpty
          icon="plug"
          title={t('projectTab.mcp.empty')}
          testId="project-mcp-empty"
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-2" data-testid="project-mcp-list">
          <ul className="space-y-2">
            {knownServers.slice(0, pagination.shown).map((name) => {
              const entry = entryByName.get(name)
              // PROP-146: проектная запись проекта — своя у проекта, поэтому его
              // имя/подключение правятся здесь, а не в админской панели.
              const isProjectEntry = entry?.origin === 'project'
              // PROP-125: серверный источник — по карте источников или по удалённому проекту.
              const isServerSource = sources[name] === 'server' || remote === true
              const enabled = mcp.enabled.includes(name) || mcp.defaultOn.includes(name)
              const defaultOn = mcp.defaultOn.includes(name)
              const mcpTestId = `project-mcp-${name}`
              const badges: PanelCardBadge[] = []
              if (entry) {
                badges.push({
                  label: isProjectEntry
                    ? t('projectTab.mcp.originProject')
                    : t('projectTab.mcp.originInstance'),
                  tone: isProjectEntry ? 'muted' : 'primary',
                  testId: `${mcpTestId}-origin`,
                })
              }
              if (isServerSource) {
                badges.push({
                  label: t('projectTab.mcp.source.server'),
                  tone: 'primary',
                  testId: `${mcpTestId}-source`,
                })
              }
              // PROP-145: запись со ссылкой на секрет vault — имя секрета
              // в «Подробностях» карточки (значения секрета в UI нет).
              const secretName =
                entry?.config.auth?.kind === 'secret'
                  ? secretLabel(entry.config.auth, 'name')
                  : null
              const detailsText = isProjectEntry
                ? t('projectTab.mcp.projectHint')
                : entry
                  ? t('projectTab.mcp.systemHint')
                  : undefined
              // Поля «Подробностей»: секрет, автор и время добавления записи реестра.
              const detailFields: PanelCardField[] = []
              if (secretName !== null) {
                detailFields.push({
                  label: t('projectTab.mcp.secret'),
                  value: secretName,
                  testId: `${mcpTestId}-secret`,
                })
              }
              if (entry?.author) {
                detailFields.push({
                  label: t('mcp.field.author'),
                  value: entry.author.username ?? entry.author.userId,
                })
              }
              if (entry?.createdAt) {
                detailFields.push({
                  label: t('mcp.field.createdAt'),
                  value: formatDateTime(entry.createdAt, locale),
                })
              }
              return (
                <PanelCard
                  key={name}
                  testId={mcpTestId}
                  title={name}
                  badges={badges}
                  aside={
                    isProjectEntry ? undefined : (
                      <>
                        <IconToggle
                          enabled={enabled}
                          onToggle={() => onToggle(name, 'enabled')}
                          onIcon="checkbox-circle"
                          offIcon="checkbox-blank-circle"
                          pending={isPending(name)}
                          disabled={readOnly}
                          ariaLabel={`${name}: ${t('projectTab.mcp.available')}`}
                          title={t('projectTab.mcp.available')}
                        />
                        <IconToggle
                          enabled={defaultOn}
                          onToggle={() => onToggle(name, 'defaultOn')}
                          onIcon="star"
                          offIcon="star-off"
                          pending={isPending(name)}
                          disabled={readOnly}
                          ariaLabel={`${name}: ${t('projectTab.mcp.defaultOn')}`}
                          title={t('projectTab.mcp.defaultOn')}
                        />
                      </>
                    )
                  }
                  details={
                    detailsText || detailFields.length > 0
                      ? {
                          testId: `${mcpTestId}-details`,
                          ...(detailFields.length > 0 ? { fields: detailFields } : {}),
                          ...(detailsText
                            ? { content: <span className="text-xs">{detailsText}</span> }
                            : {}),
                        }
                      : undefined
                  }
                  actions={
                    isProjectEntry && !readOnly
                      ? [
                          {
                            key: 'edit',
                            icon: 'edit-2',
                            label: t('mcp.edit'),
                            onClick: () => entry && editor.openEdit(entry),
                            testId: `${mcpTestId}-edit`,
                          },
                          {
                            key: 'delete',
                            icon: 'delete-bin',
                            label: t('mcp.delete'),
                            onClick: () => entry && void editor.requestDelete(entry),
                            destructive: true,
                            testId: `${mcpTestId}-delete`,
                          },
                        ]
                      : undefined
                  }
                />
              )
            })}
          </ul>
          <PanelListFooter pagination={pagination} testId="project-mcp" />
        </div>
      )}

    </div>
    </PanelSection>
  )
}
