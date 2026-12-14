/**
 * ADR-160: реестр провайдеров памяти.
 *
 * Провайдер памяти — **только активный плагин с явной декларацией
 * `provides.memory`** в манифесте (`shared/src/types/pack.ts`,
 * `packMemoryProvideSchema`). Наличие тула с capability `memory` провайдером
 * не делает (ADR-160 «Альтернативы», «Implicit detection провайдера»):
 * нужна явная декларация.
 *
 * Реестр — тонкое представление активных активаций (`PluginHost.
 * listActivations()`): состояние не кэшируется, деактивация плагина сразу
 * убирает его из списка провайдеров. Констант конкретного плагина памяти
 * здесь нет — реестр не знает ни одного имени заранее.
 */
import type { CatalogTrustLevel } from '@itphx/synth-shared';

import type { PluginActivationHandle } from '../plugins/activation.js';

/** Метаданные провайдера памяти (из манифеста + активации). */
export interface MemoryProviderInfo {
  /** Имя плагина-провайдера (уникально, оно же — id провайдера). */
  name: string;
  /** Заголовок из `provides.memory.title`. */
  title?: string;
  /** Описание из `provides.memory.description`. */
  description?: string;
  /**
   * Заявленные умения провайдера (`provides.memory.capabilities?`) — для UI,
   * не разрешение. Пустой массив, если не объявлены.
   */
  capabilities: string[];
  /** Версия плагина. */
  version: string;
  /** Фактический уровень доверия активации. */
  trustLevel?: CatalogTrustLevel;
  /**
   * ADR-160: локальные имена тулов провайдера из манифеста
   * (`provides.tools[]`). Полные имена реестра — `pluginToolFullName(name, local)`;
   * по точному набору скрываются тулы невыбранных провайдеров памяти.
   * Не объявлен список — поле отсутствует.
   */
  tools?: string[];
}

/** Источник активных активаций плагинов (структурно совместим с `PluginHost`). */
export interface MemoryProviderSource {
  listActivations(): PluginActivationHandle[];
}

/**
 * Реестр провайдеров памяти: строится по активным активациям плагинов.
 *
 * Читает активации на каждый вызов — деактивированный плагин (его нет в
 * `listActivations()`) в реестре не виден.
 */
export class MemoryProviderRegistry {
  private readonly _source: MemoryProviderSource;

  constructor(source: MemoryProviderSource) {
    this._source = source;
  }

  /** Активные плагины-провайдеры памяти (детерминированный порядок — по имени). */
  list(): MemoryProviderInfo[] {
    const providers: MemoryProviderInfo[] = [];
    for (const activation of this._source.listActivations()) {
      const memory = activation.provides?.memory;
      // Безопасный разбор: без объявленной декларации (или при не-объекте)
      // плагин — не провайдер памяти.
      if (!memory || typeof memory !== 'object') continue;
      const info: MemoryProviderInfo = {
        name: activation.plugin,
        capabilities: Array.isArray(memory.capabilities) ? [...memory.capabilities] : [],
        version: activation.version,
      };
      if (typeof memory.title === 'string' && memory.title !== '') info.title = memory.title;
      if (typeof memory.description === 'string' && memory.description !== '') {
        info.description = memory.description;
      }
      if (activation.trustLevel) info.trustLevel = activation.trustLevel;
      const declaredTools = activation.provides?.tools;
      if (Array.isArray(declaredTools)) {
        const tools = declaredTools.filter((tool): tool is string => typeof tool === 'string');
        if (tools.length > 0) info.tools = tools;
      }
      providers.push(info);
    }
    return providers.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Метаданные провайдера по имени (`undefined` — не провайдер). */
  get(name: string): MemoryProviderInfo | undefined {
    return this.list().find((provider) => provider.name === name);
  }

  /** Является ли плагин активным провайдером памяти. */
  isProvider(name: string): boolean {
    return this.get(name) !== undefined;
  }

  /** Имена активных провайдеров памяти (детерминированный порядок). */
  names(): string[] {
    return this.list().map((provider) => provider.name);
  }
}
