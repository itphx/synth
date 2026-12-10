/**
 * Поиск по каталогу моделей инстанса (`ModelConfig`) — общий шов для резолва
 * пары агента.
 *
 * Зачем отдельный модуль: каталог в точках сборки (core `server/app/deps.ts`,
 * `server/app/mount-routes.ts`, backend `app/deps.ts`) — это `Map`, но ключи у
 * него разные (`<provider>/<modelId>`, `<modelId>`), поэтому «есть ли модель и у
 * каких провайдеров» ищется полным проходом. Копировать этот проход по точкам
 * сборки нельзя: правила резолва пары агента должны быть одни (пара агента
 * авторитетна — недостающая половина берётся из каталога, а не из сессии).
 */
import type { ModelConfig } from '@itphx/synth-shared';

/**
 * Имена провайдеров, у которых есть модель с именем `modelName`
 * (`ModelConfig.name` — то, что уходит на провод, а не id каталога).
 *
 * Возвращаются уникальные имена; пустой массив — модели нет в каталоге
 * (вызывающий решает, отказ это или «не блокируем»: у `POST /prompt` и записи
 * агента каталог может быть неполным).
 */
export function modelProvidersOf(
  models: Iterable<ModelConfig>,
  modelName: string,
): string[] {
  const name = modelName.trim();
  if (!name) return [];
  const providers = new Set<string>();
  for (const model of models) {
    if (model.name === name && model.provider) providers.add(model.provider);
  }
  return [...providers];
}
