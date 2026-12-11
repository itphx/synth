/**
 * ADR-101 §4 × `AgentDefinition`: провайдер **агентского** шага пайплайна.
 *
 * Шаг пайплайна исполняется агентом (`node.agent`), у которого в конфигурации
 * могут быть свои `provider`/`model`/`temperature`/`topP`/`topK` — ровно те же
 * поля, что у саб-агента (`task`, `engine/tools/task/tool.ts`). Раньше шаг
 * всегда шёл дефолтной парой инстанса: агент шага влиял на промпт и тулы, но
 * не на модель. Здесь — единая точка резолвинга (её используют обе точки
 * сборки: `server/app/deps.ts` ядра и `backend/app/deps.ts`).
 *
 * Пара агента **авторитетна** — тем же швом, что у хода и саб-агента
 * (`resolveAgentModelPair`): объявил агент шага `provider` и/или `model` —
 * пара достраивается по каталогу моделей / `provider.defaultModel`, а половины
 * из настроек инстанса не подмешиваются:
 *  1. обе половины заданы — берутся как есть;
 *  2. задан только `provider` — модель из `provider.defaultModel`;
 *  3. задана только `model` — провайдер по каталогу, совпадение единственное.
 *
 * Дефолты инстанса (`resolveLlmDefaults`: runtime-пара → config) участвуют
 * **только** когда агент не объявил пару вовсе; `defaultModel` конфига
 * провайдера там — фоллбек модели (прежнее поведение шага).
 *
 * Отказ резолва пары — не тихий уход на дефолтную модель, а ошибка шага с
 * кодом причины (`agent_model_unknown`/`agent_model_ambiguous`/
 * `agent_provider_unknown` — `PipelineStepProviderError`): шаг не исполняется
 * чужой моделью. Ненастроенный провайдер/сбой сборки по-прежнему дают `null`
 * (шаг падает с `pipeline.provider_not_found`) — поведение прежнее.
 *
 * Здесь же — **политика доступа** к паре и агенту шага (`enforcePipelineStepAccess`,
 * `step-access.ts`): ACL каталога для владельца проекта прогона, проектный
 * allowlist (`project.llm.allowedModels`/`allowedAgents`) и `MODEL_DISABLED`.
 * Проверка стоит перед `createProvider`, поэтому её наследует **любой**
 * потребитель резолвера, а не только исполнитель вида `agent` (дефекты аудита
 * 0.14.0: шаг ходил в LLM мимо ACL и allowlist).
 *
 * Sampling (`topP`/`topK`) и температура агента уходят **в создание**
 * провайдера (`ProviderFactory.create`), поэтому `applyStepTemperature` в
 * агентском шаге клон не делает: `provider.temperature` уже равен
 * `agent.temperature` (или `undefined` — поле в запрос не идёт).
 *
 * Провайдер не кэшируется: обёртка `GatewayProvider` подхватывает live-конфиг
 * LLM Gateway (ADR-036), поэтому возвращается **уже обёрнутый** провайдер.
 */
import type { AgentDefinition } from '@itphx/synth-shared';

import type { BaseProvider, ProviderConfig } from '../../providers/base.js';
import {
  agentModelPairFailureText,
  resolveAgentModelPair,
  type AgentModelPairFailure,
} from '../orchestrator/routing.js';
import {
  enforcePipelineStepAccess,
  type PipelineStepAccessDeps,
} from './step-access.js';
import { PipelineStepProviderError, type PipelineLlmDefaults, type StepExecutionContext } from './types.js';

/** Конфиг провайдера инстанса — минимум, который нужен резолверу шага. */
export interface PipelineStepProviderConfigLike {
  /** Модель по умолчанию провайдера (fallback для модели шага). */
  defaultModel?: string;
}

/** Зависимости резолвера провайдера агентского шага (точка сборки). */
export interface PipelineStepProviderDeps<TSharedConfig extends PipelineStepProviderConfigLike> {
  /** Дефолтная пара инстанса (ADR-089): runtime-настройка → config. */
  resolveLlmDefaults: () =>
    | PipelineLlmDefaults
    | undefined
    | Promise<PipelineLlmDefaults | undefined>;
  /** Конфиг провайдера по имени (`null` — не настроен/не разрешён политикой). */
  loadProviderConfig: (name: string) => TSharedConfig | undefined | null;
  /**
   * Провайдеры каталога, у которых есть модель с таким именем — резолв пары
   * агента шага «модель без провайдера» (`resolveAgentModelPair`). Не задан —
   * такая половина не резолвится (отказ `agent_model_unknown`): угадывать
   * провайдера нельзя.
   */
  resolveModelProviders?: (model: string) => string[];
  /** Конфиг инстанса → конфиг ядра (`toCoreProviderConfig`). */
  toProviderConfig: (shared: TSharedConfig, model: string) => ProviderConfig;
  /**
   * Создание провайдера. Температура и sampling агента — аргументами:
   * наблюдаемый контракт фабрики (`ProviderFactory.create`).
   */
  createProvider: (
    name: string,
    config: ProviderConfig,
    temperature?: number,
    topP?: number,
    topK?: number,
  ) => BaseProvider;
  /** Обёртка в `GatewayProvider` (ADR-036) — единственная точка LLM-вызова. */
  wrapProvider?: (provider: BaseProvider) => BaseProvider;
  /**
   * Политика доступа к паре/агенту шага (ACL моделей, allowlist проекта,
   * `MODEL_DISABLED`). Проверяется **до** создания провайдера — в резолвере, а
   * не в исполнителе шага, чтобы правило унаследовали все потребители этого
   * резолвера (см. `step-access.ts`). Не задана — проверки нет (поведение
   * прежних версий и герметичные тесты).
   */
  access?: PipelineStepAccessDeps;
}

/** `AgentDefinition`-поля, влияющие на провайдера шага (структурный тип). */
export type PipelineStepAgentProviderFields = Pick<
  AgentDefinition,
  'provider' | 'model' | 'temperature' | 'topP' | 'topK'
>;

/**
 * Резолвинг провайдера агентского шага: пара агента (`resolveAgentModelPair`)
 * → дефолты инстанса, если пара не объявлена.
 *
 * Возвращает `null`, если провайдер не задан или не настроен — шаг падает с
 * `pipeline.provider_not_found` (поведение прежнее). Ошибка сборки провайдера
 * наружу не выходит: она тоже означает «провайдер не собран».
 *
 * Бросает `PipelineStepProviderError` с кодом причины, если агент шага объявил
 * пару, а разрешить её нельзя (нет модели в каталоге, неоднозначный провайдер,
 * провайдер без дефолтной модели): молча ходить дефолтной моделью нельзя —
 * пара агента авторитетна, как и у хода.
 */
export async function resolvePipelineStepProvider<TSharedConfig extends PipelineStepProviderConfigLike>(
  ctx: Pick<StepExecutionContext, 'step'>,
  deps: PipelineStepProviderDeps<TSharedConfig>,
): Promise<BaseProvider | null> {
  try {
    const agent = ctx.step?.agent as PipelineStepAgentProviderFields | undefined;

    // Пустая строка в конфиге агента — «не задано» (паритет с `task`).
    const agentProvider = agent?.provider?.trim() || undefined;
    const agentModel = agent?.model?.trim() || undefined;

    let providerName: string;
    let model: string;
    if (agentProvider || agentModel) {
      // Пара объявлена агентом шага — она авторитетна: недостающая половина
      // резолвится по каталогу/реестру, а не из дефолтов инстанса.
      const pair = resolveAgentModelPair(
        { provider: agentProvider, model: agentModel },
        {
          providerLoader: (name) => deps.loadProviderConfig(name) ?? null,
          ...(deps.resolveModelProviders
            ? { resolveModelProviders: deps.resolveModelProviders }
            : {}),
        },
      );
      if (pair.failure || !pair.provider) {
        const failure: AgentModelPairFailure = pair.failure
          ?? { code: 'agent_model_unknown', ...(agentModel ? { model: agentModel } : {}) };
        throw new PipelineStepProviderError(
          failure.code,
          agentModelPairFailureText(failure, ctx.step?.agent?.id),
        );
      }
      providerName = pair.provider;
      model = pair.model ?? '';
    } else {
      // Агент пару не объявлял — работает пара инстанса (прежний путь шага).
      const defaults = await deps.resolveLlmDefaults();
      const defaultsProvider = defaults?.provider?.trim();
      if (!defaultsProvider) return null;
      const defaultsConfig = deps.loadProviderConfig(defaultsProvider);
      if (!defaultsConfig) return null;
      providerName = defaultsProvider;
      model = defaults?.model?.trim() || defaultsConfig.defaultModel?.trim() || '';
    }

    const sharedConfig = deps.loadProviderConfig(providerName);
    if (!sharedConfig) return null;

    // ADR-101 §4: пара и агент шага проверяются **до** создания провайдера —
    // ACL каталога (принципал — владелец проекта прогона), allowlist проекта и
    // `MODEL_DISABLED`. Отказ — `PipelineStepProviderError` с кодом причины
    // (`agent_forbidden`/`model_forbidden`/`model_disabled`): шаг падает, LLM не
    // вызывается (дефекты аудита 0.14.0: шаг шёл в LLM мимо ACL/allowlist).
    await enforcePipelineStepAccess(
      {
        provider: providerName,
        model,
        ...(ctx.step?.agent?.id ? { agentId: ctx.step.agent.id } : {}),
        ...(ctx.step?.project ? { project: ctx.step.project } : {}),
      },
      deps.access,
    );

    // Sampling агента: `0`/отрицательное — «не задано» (как у `task`).
    const topP = agent?.topP && agent.topP > 0 ? agent.topP : undefined;
    const topK = agent?.topK && agent.topK > 0 ? agent.topK : undefined;

    const created = deps.createProvider(
      providerName,
      deps.toProviderConfig(sharedConfig, model),
      agent?.temperature,
      topP,
      topK,
    );
    return deps.wrapProvider ? deps.wrapProvider(created) : created;
  } catch (err) {
    // Отказ пары агента — причина называется кодом шага, а не «провайдер не найден».
    if (err instanceof PipelineStepProviderError) throw err;
    // Прочее (провайдер не собран) — шаг упадёт с `pipeline.provider_not_found`.
    return null;
  }
}
