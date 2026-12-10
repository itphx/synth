import type { AgentMode } from '@itphx/synth-shared';
import { debug } from '../../logger.js';

/**
 * Нормализует классы агента (primary/subagent/system) в массив уникальных
 * валидных значений. Значения 'all' в системе не существует — старые файлы
 * с 'all' читаются как ['primary','subagent'] (обратная совместимость).
 * null/undefined/невалидное/пустой массив → ['primary'] (дефолт).
 */
export function normalizeAgentModes(mode?: string | string[] | null): AgentMode[] {
  const VALID: AgentMode[] = ['primary', 'subagent', 'system'];
  if (mode == null) return ['primary'];
  const values = Array.isArray(mode) ? mode : [mode];
  if (values.length === 0) return ['primary'];
  const normalized: AgentMode[] = values.flatMap((v) => {
    if (v === 'all') return ['primary', 'subagent'];
    return VALID.includes(v as AgentMode) ? [v as AgentMode] : [];
  });
  const unique = [...new Set(normalized)];
  return unique.length > 0 ? unique : ['primary'];
}

/**
 * Нормализует модель агента: снимает префикс провайдера `<provider>/`.
 *
 * ## Зачем
 *
 * Провайдеру уходит **имя модели** (`ModelConfig.name`), а не id каталога
 * (`ModelConfig.id = "<provider>/<modelId>"`). В настройках агента селект
 * моделей одно время подставлял `id`, и в `AgentDefinition.model` попадало
 * `openai/gpt-4o-mini` вместо `gpt-4o-mini`: провайдер получал несуществующий
 * id, а `task` отвергал пару (`task.model_not_in_catalog`).
 *
 * Уже сохранённые записи читаются с префиксом — срезаем его при чтения
 * определения (реестр и ответы API) и при записи (`POST /agents`); файлы
 * не мигрируются.
 *
 * Идемпотентна: у нормализованного значения префикса уже нет. Провайдер не
 * задан или модель без префикса — определение возвращается как есть (тот же
 * объект — сравнение «было/стало» не даёт ложных срабатываний).
 */
export function normalizeAgentModel<T extends { id?: string; provider?: string; model?: string }>(
  agent: T,
): T {
  const provider = (agent.provider ?? '').trim();
  const model = (agent.model ?? '').trim();
  if (!provider || !model) return agent;
  const prefix = `${provider}/`;
  if (!model.startsWith(prefix)) return agent;
  const stripped = model.slice(prefix.length).trim();
  if (!stripped) return agent;
  debug(
    'AGENTS',
    `Модель агента ${agent.id ?? '?'} нормализована: "${model}" → "${stripped}" (снят префикс провайдера "${provider}/")`,
  );
  return { ...agent, model: stripped };
}
