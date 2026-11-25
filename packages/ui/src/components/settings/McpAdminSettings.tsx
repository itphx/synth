import { McpSettings } from './McpSettings'

/**
 * ADR-071 §2.5/§2.6 + PROP-146: админ-категория MCP — реестр инстанса
 * (`origin:'instance'`) целиком: stdio, enabledByDefault, сетевой доступ и
 * permissions по режимам. Проектные записи (`origin:'project'`) видны, но
 * правятся в панели проекта — там известно право редактирования проекта.
 * Личного `user`-скоупа больше нет, отдельной пользовательской панели MCP тоже.
 * Управление встроенными инструментами (`tools.disabled`) вынесено в отдельную
 * категорию «Встроенные инструменты» (`ToolsDisabledSettings`).
 */
export function McpAdminSettings() {
  return <McpSettings />
}
