/**
 * ADR-101 §4 × (ACL моделей, allowlist проекта, `MODEL_DISABLED`) — проверка
 * пары и агента **шага пайплайна** до создания провайдера.
 *
 * ## Почему этот модуль появился (дефекты аудита 0.14.0)
 *
 * Шаг пайплайна — второй LLM-контур инстанса (рядом с ходом сессии), и он
 * **не** проходит через подготовку хода: `engine/orchestrator/phases/process-setup.ts`
 * (allowlist проекта, `MODEL_DISABLED`, ACL) и `engine/tools/task/tool.ts` (ACL
 * пары саб-агента) — не его точки принуждения. Пара шага берётся из
 * `AgentDefinition.provider/model` (`step-provider.ts`), поэтому до этой правки
 * агентский шаг мог уйти в LLM:
 *   • моделью, закрытой ACL каталога (`ModelConfig.access`) для владельца
 *     проекта/сессии прогона;
 *   • моделью вне `project.llm.allowedModels`;
 *   • моделью, выключенной администратором (`MODEL_DISABLED`);
 *   • агентом вне `project.llm.allowedAgents`.
 *
 * ## Где стоит проверка
 *
 * Единственная точка создания провайдера шага — `resolvePipelineStepProvider`
 * (`step-provider.ts`), её используют **обе** точки сборки (core и managed
 * backend). Проверка вызывается там, непосредственно **перед**
 * `createProvider`: не в исполнителе вида `agent`, иначе она не унаследовалась
 * бы остальными потребителями резолвера, и не в HTTP-приёме запуска прогона,
 * иначе обход нашёлся бы через возобновление/выход/расписание.
 *
 * Отказ — `PipelineStepProviderError` с машинным кодом причины
 * (`agent_forbidden` / `model_forbidden` / `model_disabled`): исполнитель
 * агентского шага превращает его в `failed(ctx, code, message)`, прогон
 * останавливается **до** LLM-вызова, а подмены модели «по умолчанию» нет —
 * пара агента авторитетна (как у хода и у саб-агента).
 *
 * ## Субъект проверки
 *
 * ACL считается для **владельца прогона**: у шага это владелец проекта
 * (`Project.ownerId`) — тем же резолвером, что у хода
 * (`resolveSessionModelAccessPrincipal`: роли из профиля владельца, локальный
 * владелец standalone — `ADMIN`, инвариант 19). Прогон **без проекта** субъекта
 * не имеет (как сессия без владельца): ACL не применяется — ограничивать
 * нечего, и «придумать» владельца значило бы проверять чужую квоту. Список
 * агентов/моделей проекта в этом случае тоже не применяется — проекта нет.
 */
import type { Project } from '@itphx/synth-shared';

import {
  canUseModel,
  resolveSessionModelAccessPrincipal,
  type ModelAccessGate,
} from '../../models/model-access.js';
import {
  isAgentAllowedInProject,
  isModelAllowedInProject,
  resolveProjectConstraints,
} from '../../models/project-llm.js';
import { t as sm } from '../system-messages.js';
import { PipelineStepProviderError } from './types.js';

/**
 * Зависимости проверки пары шага — те же резолверы, что у хода.
 *
 * Не заданы — проверка соответствующего вида не применяется (поведение
 * прежних версий и герметичные тесты). Композиционный корень передаёт их
 * обе (`server/app/deps.ts`, `backend/app/deps.ts`).
 */
export interface PipelineStepAccessDeps {
  /**
   * Включена ли модель администратором (`false` — `MODEL_DISABLED`).
   * `undefined` — записи каталога нет: не блокируем (как у хода).
   */
  resolveModelEnabled?: (provider: string, model: string) => boolean | undefined;
  /**
   * Шов ACL каталога моделей: запись по паре + источники принципала владельца
   * (`ownerRoles`/`isLocalOwner`) — тот же объект, что у HTTP/WS/движка.
   */
  modelAccess?: ModelAccessGate;
}

/** Что именно проверяется у шага (уже разрешённая пара). */
export interface PipelineStepAccessInput {
  /** Провайдер пары шага. */
  provider: string;
  /** Модель пары шага (может быть пустой: пара достраивается провайдером). */
  model: string;
  /** Идентификатор агента шага (`ctx.step.agent.id`); не задан — агента нет. */
  agentId?: string;
  /** Проект-владелец прогона (уже загружен в контекст шага); нет — прогон без проекта. */
  project?: Project;
}

/**
 * Проверка пары/агента шага **до** создания провайдера.
 *
 * Бросает `PipelineStepProviderError` с кодом причины; ничего не возвращает,
 * если пара и агент допустимы. Ошибки резолверов (недоступное хранилище
 * профилей и т.п.) не глотаются: политика доступа — fail-closed, «не смогли
 * проверить» не равно «разрешено».
 */
export async function enforcePipelineStepAccess(
  input: PipelineStepAccessInput,
  deps: PipelineStepAccessDeps | undefined,
): Promise<void> {
  const constraints = resolveProjectConstraints(input.project);

  // п.13: агент шага вне `project.llm.allowedAgents` — шаг не запускается.
  // Проверяется только объявленный агент: шаг без агента идёт промптом/
  // дефолтами инстанса, и «списка агентов проекта» у него нет.
  const agentId = input.agentId?.trim();
  if (agentId && !isAgentAllowedInProject(constraints, agentId)) {
    throw new PipelineStepProviderError(
      'agent_forbidden',
      sm('router.agent_forbidden', { agent: agentId }),
    );
  }

  const provider = input.provider.trim();
  const model = input.model.trim();

  // Проектный allowlist моделей: подмены на дефолт проекта нет осознанно —
  // пара агента шага авторитетна (как у саб-агента), молчаливая подмена
  // означала бы «шаг пошёл не той моделью, что объявлена».
  if (!isModelAllowedInProject(constraints, provider, model)) {
    throw new PipelineStepProviderError(
      'model_forbidden',
      sm('router.model_forbidden', { provider, model }),
    );
  }

  // Модель отключена администратором — fail-closed: провайдер ещё не создан.
  if (deps?.resolveModelEnabled?.(provider, model) === false) {
    throw new PipelineStepProviderError(
      'model_disabled',
      sm('router.model_disabled', { provider, model }),
    );
  }

  // ACL каталога (`ModelConfig.access`) — для владельца проекта прогона.
  // Нет проекта — нет субъекта: не блокируем (как сессия без владельца).
  const ownerId = input.project?.ownerId?.trim();
  if (!deps?.modelAccess || !ownerId) return;
  const principal = await resolveSessionModelAccessPrincipal({
    session: { ownerId },
    gate: deps.modelAccess,
  });
  if (!canUseModel(deps.modelAccess.lookup(provider, model), principal)) {
    throw new PipelineStepProviderError(
      'model_forbidden',
      sm('router.model_forbidden', { provider, model }),
    );
  }
}
