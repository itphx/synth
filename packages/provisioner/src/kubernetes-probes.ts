/**
 * Пробы и готовность пода пула (PROP-135, ADR-077).
 *
 * Готовность пода = готовность исполнителя: без readinessProbe `isPodReady`
 * истинно сразу после старта контейнера, хотя процесс ещё не слушает порт
 * (pull/init), и provisioner отдавал бы адрес, на который ещё некому отвечать.
 * `GET /health` исполнителя — без токена.
 *
 * `livenessProbe` не ставится: риск убить холодный под (pull/старт), а
 * `restartPolicy: Never` — перезапуск не предусмотрен.
 */
import type { KubernetesPod } from './kubernetes.js';

/**
 * Readiness-проба контейнера исполнителя: `GET /health` на порту пула.
 *
 * Cold start/pull даёт запас (`initialDelaySeconds`/`failureThreshold`), проба
 * дожидается реальной готовности процесса.
 */
export function executorReadinessProbe(port: number): Record<string, unknown> {
  return {
    httpGet: { path: '/health', port },
    initialDelaySeconds: 1,
    periodSeconds: 2,
    timeoutSeconds: 2,
    successThreshold: 1,
    failureThreshold: 15,
  };
}

/** Готов ли под принимать трафик: Running, есть IP, Ready и не удаляется. */
export function isPodReady(pod: KubernetesPod): boolean {
  const status = pod.status;
  if (status === undefined) return false;
  // Terminating-под ещё может отдавать Ready, но это ресурс «на выход».
  if (pod.metadata?.deletionTimestamp !== undefined) return false;
  if (status.phase !== 'Running') return false;
  if ((status.podIP ?? '').trim() === '') return false;
  const conditions = status.conditions;
  if (Array.isArray(conditions)) {
    const ready = conditions.find((condition) => condition.type === 'Ready');
    if (ready !== undefined && ready.status !== 'True') return false;
  }
  const containers = status.containerStatuses;
  if (Array.isArray(containers)) {
    if (containers.length === 0) return false;
    if (!containers.every((container) => container.ready === true)) return false;
  }
  return true;
}
