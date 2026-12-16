/**
 * ADR-090 (Ф5б-1): единый шов старт-активации установленных плагинов.
 *
 * Зачем шов: блок «deploy-установка → активация → синхронизация шаблонов
 * пайплайнов» дублировался в core-`main.ts` и managed backend, а публичный
 * CLI `@itphx/synth` (`serve`) его не выполнял вовсе — в npm-инсталляции
 * установленный плагин (например `synth-memory`) не активировался при старте.
 * Теперь последовательность и тексты логов живут здесь, точки входа — только
 * вызывают `startupPlugins`.
 *
 * Гарантии: каждый шаг в своём `try/catch` — ошибка плагина/рантайма **не
 * роняет старт** (только предупреждение); тексты плагинов в лог не попадают
 * (инвариант 13), только счётчики исходов. Пустой `pluginRuntime` — no-op.
 *
 * Порядок важен: **сначала** установка deploy-плагинов (образ/PVC,
 * `plugins.deployDir`), затем активация — иначе поставленный образом плагин не
 * попал бы в `plugins.lock.json` и не активировался при первом старте. После
 * активации — синхронизация шаблонов пайплайнов плагинов (ADR-160 Ф10).
 */

/** Минимальный контракт рантайма плагинов, нужный старт-активации. */
export interface PluginStartupRuntime {
  installDeployPlugins(opts?: { actor?: string }): Promise<{
    installed: readonly unknown[];
    skipped: readonly unknown[];
    failed: readonly unknown[];
  }>;
  activateInstalled(opts?: { actor?: string }): Promise<readonly { outcome: string }[]>;
}

/** Вход шва старт-активации плагинов. */
export interface StartupPluginsInput {
  /** Рантайм плагинов приложения; не задан — старт-активация не выполняется. */
  pluginRuntime?: PluginStartupRuntime | null;
  /** Синхронизация шаблонов пайплайнов плагинов (ADR-160 Ф10). */
  syncPluginPipelines?: () => Promise<unknown>;
  /** Актор операций времени жизни (аудит); по умолчанию `'startup'`. */
  actor?: string;
  /** Логгер обычных сообщений (по умолчанию `console.log`). */
  log?: (message: string) => void;
  /** Логгер предупреждений (по умолчанию `console.warn`). */
  warn?: (message: string) => void;
}

/** Текст ошибки для предупреждения в лог. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Выполнить старт-активацию плагинов (не бросает).
 *
 * Шаги независимы: сбой одного не мешает следующему. Без `pluginRuntime` —
 * no-op (ни один шаг, включая синхронизацию шаблонов, не выполняется).
 */
export async function startupPlugins(input: StartupPluginsInput): Promise<void> {
  const { pluginRuntime, syncPluginPipelines } = input;
  if (!pluginRuntime) return;
  const actor = input.actor ?? 'startup';
  const log = input.log ?? ((message: string) => console.log(message));
  const warn = input.warn ?? ((message: string) => console.warn(message));

  try {
    const deploy = await pluginRuntime.installDeployPlugins({ actor });
    if (deploy.installed.length > 0 || deploy.failed.length > 0) {
      log(
        `[plugins] deploy: установлено ${deploy.installed.length}, ` +
          `пропущено ${deploy.skipped.length}, ошибок ${deploy.failed.length}`,
      );
    }
  } catch (err) {
    warn(`[plugins] установка deploy-плагинов не выполнена: ${errorText(err)}`);
  }

  try {
    const results = await pluginRuntime.activateInstalled({ actor });
    if (results.length > 0) {
      const activated = results.filter((item) => item.outcome === 'activated').length;
      log(`[plugins] активировано: ${activated}, отклонено: ${results.length - activated}`);
    }
  } catch (err) {
    warn(`[plugins] старт-активация не выполнена: ${errorText(err)}`);
  }

  // ADR-160 (Ф10): состав активаций после старта — синхронизировать шаблоны
  // пайплайнов плагинов (идемпотентно, ошибка не роняет старт).
  if (!syncPluginPipelines) return;
  try {
    await syncPluginPipelines();
  } catch (err) {
    warn(`[pipelines] синхронизация шаблонов плагинов не выполнена: ${errorText(err)}`);
  }
}
