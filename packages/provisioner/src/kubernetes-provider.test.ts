/**
 * Kubernetes-провайдер пулов: под + секрет на ключ (PROP-135, Ф4b-2b).
 *
 * K8s API подменяется in-memory реализацией `KubernetesClient` (шов): тесты
 * проверяют поведение провайдера — создание/усыновление/таймаут/subPath/
 * drain/release — без кластера и TLS.
 */
import { describe, expect, it } from 'vitest';
import {
  PROVISIONER_ENV,
  PROVISIONER_KUBERNETES_ENV,
  resolveProvisionerConfig,
} from './config.js';
import type {
  ProvisionerExecutorCommandPolicyConfig,
  ProvisionerKubernetesConfig,
  ProvisionerProfiles,
} from './config.js';
import { createProvisionerMetrics } from './metrics.js';
import { PoolProvisionerError } from './errors.js';
import type {
  KubernetesClient,
  KubernetesDaemonSet,
  KubernetesManifest,
  KubernetesPod,
  KubernetesSecret,
} from './kubernetes.js';
import {
  COMMAND_POLICY_ANNOTATION,
  COMMAND_POLICY_MOUNT_PATH,
  COMMAND_POLICY_TOKEN_FILE,
  COMMAND_POLICY_TOKEN_KEY,
  IMAGE_WARMER_COMPONENT,
  IMAGE_WARMER_COMPONENT_LABEL,
  IMAGE_WARMER_IMAGE_REF_ANNOTATION,
  KUBERNETES_PROVIDER_NAME,
  KubernetesPoolProvisioner,
  POOL_HASH_LABEL,
  POOL_KEY_ANNOTATION,
  POOL_NETWORK_LABEL,
  POOL_PROFILE_LABEL,
  buildPoolPodManifest,
  commandPolicyFingerprint,
  imageHash,
  imageWarmerName,
  isPodReady,
  mcpServersFingerprint,
  poolHash,
  poolObjectName,
  sanitizeLabelValue,
} from './kubernetes-provider.js';
import { createPoolProvisioner } from './provider.js';
import type { EnsurePoolRequest } from './protocol.js';

/** Конфигурация провайдера для тестов. */
const KUBERNETES: ProvisionerKubernetesConfig = {
  namespace: 'synth',
  workspacePvc: 'synth-workspace',
  workspaceMount: '/var/synth/data/workspaces',
  serviceAccount: 'synth-executor',
  imagePullSecrets: ['regcred'],
  apiServer: 'https://kubernetes.default.svc',
  tokenFile: '/var/run/secrets/kubernetes.io/serviceaccount/token',
  caFile: '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
  startTimeoutMs: 1_000,
  pollIntervalMs: 100,
  executorPort: 5100,
  terminationGraceSeconds: 30,
};

/** Профили: полный (для проверки pod spec) и минимальный. */
const PROFILES: ProvisionerProfiles = {
  full: {
    image: 'registry.example/synth-executor:0.13.8',
    network: 'restricted',
    runtimeClass: 'gvisor',
    readOnlyRootFilesystem: false,
    resources: {
      requests: { cpu: '250m', memory: '512Mi' },
      limits: { cpu: '2', memory: '4Gi' },
    },
    env: { SYNTH_EXECUTOR_MAX_CONCURRENCY: '2' },
  },
  default: { image: 'registry.example/synth-executor:0.13.8' },
};

/** Запрос пула. */
function request(overrides: Partial<EnsurePoolRequest> = {}): EnsurePoolRequest {
  return {
    key: 'project:p1:exec:default',
    scope: 'project',
    id: 'p1',
    class: 'exec',
    profile: 'default',
    ...overrides,
  };
}

/** base64-токен из секрета. */
function secretTokenOf(secret: KubernetesSecret | undefined): string {
  const raw = secret?.data?.token ?? '';
  return Buffer.from(raw, 'base64').toString('utf8');
}

/** In-memory Kubernetes API: поды, секреты и DaemonSet'ы в одном namespace. */
class FakeKubernetesClient implements KubernetesClient {
  readonly pods = new Map<string, KubernetesPod>();
  readonly secrets = new Map<string, KubernetesSecret>();
  readonly daemonSets = new Map<string, KubernetesDaemonSet>();
  readonly createdPods: KubernetesManifest[] = [];
  readonly createdSecrets: KubernetesManifest[] = [];
  readonly createdDaemonSets: KubernetesManifest[] = [];
  readonly deletedPods: Array<{ name: string; graceSeconds: number }> = [];
  readonly deletedSecrets: string[] = [];
  readonly deletedDaemonSets: string[] = [];
  readonly selectors: string[] = [];
  readonly getPodCalls: string[] = [];

  /** Сколько раз `getPod` вернёт Pending, прежде чем под станет Running. */
  pendingGets = 0;
  /** Принудительный сбой `getPod` (например, 403). */
  failGetPod: Error | undefined;
  /** Принудительный сбой `createPod`. */
  failCreatePod: Error | undefined;
  /** Принудительный сбой `deletePod`. */
  failDeletePod: Error | undefined;
  /** Принудительный сбой `createDaemonSet`. */
  failCreateDaemonSet: Error | undefined;
  /** Имена DaemonSet'ов, создание которых падает (ошибка API). */
  failDaemonSetNames = new Set<string>();
  /** Готовность DaemonSet'а (по умолчанию — сразу готова). */
  daemonSetStatus: { numberReady: number; desiredNumberScheduled: number; observedGeneration?: number } = {
    numberReady: 2,
    desiredNumberScheduled: 2,
  };
  /** Сколько раз `getDaemonSet` вернёт «ещё не готов». */
  pendingDaemonSetGets = 0;
  /**
   * Сколько раз `getDaemonSet` вернёт **пустой** статус (контроллер ещё не
   * согласовал DaemonSet — ровно то, что видно сразу после создания).
   */
  pendingDaemonSetUnreconciled = 0;
  /** Всегда отдавать пустой статус (контроллер так и не согласовал). */
  daemonSetNeverReconciled = false;

  async listPods(labelSelector: string): Promise<KubernetesPod[]> {
    this.selectors.push(labelSelector);
    const [pair] = labelSelector.split(',');
    const [label, value] = (pair ?? '').split('=');
    return [...this.pods.values()].filter(
      (pod) => pod.metadata?.labels?.[label ?? ''] === value,
    );
  }

  async getPod(name: string): Promise<KubernetesPod | null> {
    this.getPodCalls.push(name);
    if (this.failGetPod !== undefined) throw this.failGetPod;
    const pod = this.pods.get(name);
    if (pod === undefined) return null;
    if (this.pendingGets > 0) {
      this.pendingGets -= 1;
      return pod;
    }
    if (pod.status?.phase !== 'Running') {
      pod.status = { phase: 'Running', podIP: '10.0.0.5', conditions: [{ type: 'Ready', status: 'True' }] };
    }
    return pod;
  }

  async createPod(manifest: KubernetesManifest): Promise<boolean> {
    this.createdPods.push(manifest);
    if (this.failCreatePod !== undefined) throw this.failCreatePod;
    const name = String((manifest.metadata as { name?: string } | undefined)?.name ?? '');
    if (this.pods.has(name)) return false;
    this.pods.set(name, {
      metadata: manifest.metadata as KubernetesPod['metadata'],
      status: { phase: 'Pending' },
    });
    return true;
  }

  async deletePod(name: string, graceSeconds: number): Promise<void> {
    this.deletedPods.push({ name, graceSeconds });
    if (this.failDeletePod !== undefined) throw this.failDeletePod;
    // 404 — no-op: удаление идемпотентно.
    this.pods.delete(name);
  }

  async createSecret(manifest: KubernetesManifest): Promise<boolean> {
    this.createdSecrets.push(manifest);
    const name = String((manifest.metadata as { name?: string } | undefined)?.name ?? '');
    if (this.secrets.has(name)) return false;
    this.secrets.set(name, manifest as unknown as KubernetesSecret);
    return true;
  }

  async getSecret(name: string): Promise<KubernetesSecret | null> {
    return this.secrets.get(name) ?? null;
  }

  async deleteSecret(name: string): Promise<void> {
    this.deletedSecrets.push(name);
    this.secrets.delete(name);
  }

  async createDaemonSet(manifest: KubernetesManifest): Promise<boolean> {
    this.createdDaemonSets.push(manifest);
    if (this.failCreateDaemonSet !== undefined) throw this.failCreateDaemonSet;
    const name = String((manifest.metadata as { name?: string } | undefined)?.name ?? '');
    if (this.failDaemonSetNames.has(name)) {
      throw new PoolProvisionerError('provider_error', 'создание DaemonSet отклонено API');
    }
    if (this.daemonSets.has(name)) return false;
    this.daemonSets.set(name, {
      metadata: manifest.metadata as KubernetesDaemonSet['metadata'],
      status: { ...this.daemonSetStatus },
    });
    return true;
  }

  async getDaemonSet(name: string): Promise<KubernetesDaemonSet | null> {
    const daemonSet = this.daemonSets.get(name);
    if (daemonSet === undefined) return null;
    if (this.daemonSetNeverReconciled) return { ...daemonSet, status: {} };
    if (this.pendingDaemonSetUnreconciled > 0) {
      this.pendingDaemonSetUnreconciled -= 1;
      // Пустой статус: `desiredNumberScheduled`/`observedGeneration` ещё нет.
      return { ...daemonSet, status: {} };
    }
    if (this.pendingDaemonSetGets > 0) {
      this.pendingDaemonSetGets -= 1;
      return { ...daemonSet, status: { numberReady: 0, desiredNumberScheduled: 2 } };
    }
    return daemonSet;
  }

  async deleteDaemonSet(name: string): Promise<void> {
    this.deletedDaemonSets.push(name);
    this.daemonSets.delete(name);
  }
}

/** Провайдер с фейковым клиентом и управляемыми часами/паузой. */
function makeProvider(
  client: FakeKubernetesClient,
  overrides: {
    now?: () => number;
    profiles?: ProvisionerProfiles;
    metrics?: ReturnType<typeof createProvisionerMetrics>;
    commandPolicy?: ProvisionerExecutorCommandPolicyConfig;
  } = {},
): { provider: KubernetesPoolProvisioner; clock: { value: number } } {
  const clock = { value: 1_000 };
  const provider = new KubernetesPoolProvisioner({
    client,
    kubernetes: KUBERNETES,
    profiles: overrides.profiles ?? PROFILES,
    now: overrides.now ?? (() => clock.value),
    sleep: async (ms) => {
      clock.value += ms;
    },
    ...(overrides.metrics !== undefined ? { metrics: overrides.metrics } : {}),
    ...(overrides.commandPolicy !== undefined ? { commandPolicy: overrides.commandPolicy } : {}),
  });
  return { provider, clock };
}

/** Конфигурация чекера команд для тестов (policy-token — не секрет теста). */
function policy(
  overrides: Partial<ProvisionerExecutorCommandPolicyConfig> = {},
): ProvisionerExecutorCommandPolicyConfig {
  return {
    enabled: true,
    provider: 'http',
    url: 'http://policy:8080',
    failMode: 'closed',
    timeoutMs: 2000,
    cacheTtlMs: 60000,
    opaPath: '/v1/data/synth/exec/decision',
    ...overrides,
  };
}

describe('provisioner: kubernetes-провайдер', () => {
  it('ensure создаёт секрет и под, затем возвращает podIP и токен', async () => {
    const client = new FakeKubernetesClient();
    client.pendingGets = 1;
    const { provider } = makeProvider(client);

    const pool = await provider.ensure(request());
    const hash = poolHash('project:p1:exec:default');
    const name = poolObjectName(hash);

    expect(pool.url).toBe('http://10.0.0.5:5100');
    expect(pool.token).not.toBe('');
    expect(client.createdSecrets).toHaveLength(1);
    expect(client.createdPods).toHaveLength(1);
    expect(secretTokenOf(client.secrets.get(name))).toBe(pool.token);
    expect(client.selectors[0]).toBe(`${POOL_HASH_LABEL}=${hash}`);
    expect(name).toBe(`synth-pool-${hash}`);
    expect(hash).toHaveLength(16);
  });

  it('adopt: готовый под не пересоздаётся, токен читается из секрета', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    // Первый пул создан «прошлым процессом» provisioner'а.
    const first = await provider.ensure(request());
    const createdPods = client.createdPods.length;
    const createdSecrets = client.createdSecrets.length;

    const adopted = await provider.ensure(request());
    expect(adopted).toEqual(first);
    expect(client.createdPods).toHaveLength(createdPods);
    expect(client.createdSecrets).toHaveLength(createdSecrets);
  });

  it('профиль из profileSpec важнее каталога provisioner\'а', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);

    await provider.ensure(
      request({
        profileSpec: {
          image: 'registry.example/synth-executor:from-spec',
          network: 'restricted',
          runtimeClass: 'gvisor',
          resources: { limits: { cpu: '4', memory: '8Gi' } },
          mcpServers: [
            { name: 'playwright', command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
          ],
        },
      }),
    );

    const manifest = client.createdPods[0];
    const metadata = manifest?.metadata as { labels?: Record<string, string> };
    const spec = manifest?.spec as {
      runtimeClassName?: string;
      containers: Array<{
        image: string;
        env?: Array<{ name: string; value?: string }>;
        resources?: unknown;
      }>;
    };
    const container = spec.containers[0];
    // Образ/сеть/ресурсы/runtimeClass — из спецификации, а не из каталога.
    expect(container?.image).toBe('registry.example/synth-executor:from-spec');
    expect(metadata.labels?.[POOL_NETWORK_LABEL]).toBe('restricted');
    expect(spec.runtimeClassName).toBe('gvisor');
    expect(container?.resources).toEqual({ limits: { cpu: '4', memory: '8Gi' } });
    // MCP-серверы спецификации — в env пода.
    const mcp = container?.env?.find((entry) => entry.name === 'SYNTH_EXECUTOR_MCP_SERVERS');
    expect(JSON.parse(mcp?.value ?? '[]')).toEqual([
      { name: 'playwright', command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: {} },
    ]);
  });

  it('profileSpec без image — invalid_request (fail-closed, под не поднять)', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);

    await expect(
      provider.ensure(request({ profileSpec: { network: 'restricted' } })),
    ).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(client.createdPods).toHaveLength(0);
    expect(client.createdSecrets).toHaveLength(0);
  });

  it('профиль каталога используется, когда spec нет (прежнее поведение)', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);

    await provider.ensure(request({ profile: 'full' }));

    const manifest = client.createdPods[0];
    const spec = manifest?.spec as { containers: Array<{ image: string }> };
    expect(spec.containers[0]?.image).toBe(PROFILES.full?.image);
  });

  it('таймаут: под и секрет удаляются, ошибка provider_error', async () => {
    const client = new FakeKubernetesClient();
    // Под остаётся Pending навсегда.
    client.pendingGets = Number.MAX_SAFE_INTEGER;
    const metrics = createProvisionerMetrics({ profiles: ['default'] });
    const { provider } = makeProvider(client, { metrics });

    await expect(provider.ensure(request())).rejects.toMatchObject({
      name: 'PoolProvisionerError',
      reason: 'provider_error',
    });
    const hash = poolHash('project:p1:exec:default');
    expect(client.pods.size).toBe(0);
    expect(client.secrets.size).toBe(0);
    expect(client.deletedPods.map((item) => item.name)).toContain(poolObjectName(hash));
    expect(client.deletedSecrets).toContain(poolObjectName(hash));
    const text = metrics.render().text;
    expect(text).toContain('synth_provisioner_provider_errors_total{reason="wait"} 1');
    expect(text).toContain('synth_provisioner_ensure_seconds_count{provider="kubernetes"} 1');
  });

  it('некорректный workspaceSubPath — invalid_request без обращения к API', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    for (const subPath of ['../x', '/abs', 'a//b', 'a/', '.', 'a/./b', '']) {
      await expect(provider.ensure(request({ workspaceSubPath: subPath }))).rejects.toMatchObject({
        reason: 'invalid_request',
      });
    }
    expect(client.createdPods).toHaveLength(0);
    expect(client.createdSecrets).toHaveLength(0);
    expect(client.selectors).toHaveLength(0);
  });

  it('workspaceSubPath попадает в subPath тома workspace', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await provider.ensure(request({ workspaceSubPath: 'proj/.worktrees/x' }));
    const spec = client.createdPods[0]?.spec as {
      containers: Array<{ volumeMounts: Array<Record<string, unknown>> }>;
    };
    const workspace = spec.containers[0]?.volumeMounts.find((mount) => mount.name === 'workspace');
    expect(workspace).toMatchObject({
      name: 'workspace',
      mountPath: `${KUBERNETES.workspaceMount}/proj/.worktrees/x`,
      subPath: 'proj/.worktrees/x',
    });
  });

  /**
   * Готовность пода пула = готовность исполнителя: без readinessProbe
   * `isPodReady` истинно сразу после старта контейнера, хотя процесс ещё не
   * слушает порт, и provisioner отдаёт адрес до подъёма исполнителя.
   */
  it('pod spec: readinessProbe — GET /health исполнителя на порту пула', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: { ...KUBERNETES, executorPort: 6123 },
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      containers: Array<{
        ports: Array<{ containerPort: number }>;
        readinessProbe?: Record<string, unknown>;
        livenessProbe?: Record<string, unknown>;
      }>;
    };
    const container = spec.containers[0]!;
    expect(container.ports[0]?.containerPort).toBe(6123);
    expect(container.readinessProbe).toEqual({
      httpGet: { path: '/health', port: 6123 },
      initialDelaySeconds: 1,
      periodSeconds: 2,
      timeoutSeconds: 2,
      successThreshold: 1,
      failureThreshold: 15,
    });
    // liveness не ставим: риск убить холодный под (pull/старт), restartPolicy Never.
    expect(container.livenessProbe).toBeUndefined();
  });

  it('isPodReady: под не готов, пока readiness-проба контейнера не прошла', () => {
    expect(
      isPodReady({
        metadata: { name: 'synth-pool-x' },
        status: { phase: 'Pending' },
      }),
    ).toBe(false);
    expect(
      isPodReady({
        metadata: { name: 'synth-pool-x' },
        status: {
          phase: 'Running',
          podIP: '10.0.0.5',
          conditions: [{ type: 'Ready', status: 'False' }],
        },
      }),
    ).toBe(false);
    expect(
      isPodReady({
        metadata: { name: 'synth-pool-x' },
        status: {
          phase: 'Running',
          podIP: '10.0.0.5',
          conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ name: 'executor', ready: false }],
        },
      }),
    ).toBe(false);
    expect(
      isPodReady({
        metadata: { name: 'synth-pool-x' },
        status: {
          phase: 'Running',
          podIP: '10.0.0.5',
          conditions: [{ type: 'Ready', status: 'True' }],
          containerStatuses: [{ name: 'executor', ready: true }],
        },
      }),
    ).toBe(true);
  });

  it('pod spec: labels, annotations, securityContext, ресурсы, сеть, runtimeClass, pull secrets', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:full',
      hash: poolHash('project:p1:exec:full'),
      profileName: 'full',
      profile: PROFILES.full!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
      workspaceSubPath: 'proj-slug',
    });
    const metadata = manifest.metadata as {
      name: string;
      namespace: string;
      labels: Record<string, string>;
      annotations: Record<string, string>;
    };
    expect(metadata.name).toBe(`synth-pool-${poolHash('project:p1:exec:full')}`);
    expect(metadata.namespace).toBe('synth');
    expect(metadata.labels).toMatchObject({
      'app.kubernetes.io/name': 'synth-executor',
      'app.kubernetes.io/managed-by': 'synth-provisioner',
      [POOL_HASH_LABEL]: poolHash('project:p1:exec:full'),
      [POOL_PROFILE_LABEL]: 'full',
      [POOL_NETWORK_LABEL]: 'restricted',
    });
    expect(metadata.annotations[POOL_KEY_ANNOTATION]).toBe('project:p1:exec:full');

    const spec = manifest.spec as {
      restartPolicy: string;
      terminationGracePeriodSeconds: number;
      serviceAccountName: string;
      imagePullSecrets: Array<{ name: string }>;
      runtimeClassName: string;
      securityContext: Record<string, unknown>;
      containers: Array<{
        name: string;
        image: string;
        ports: Array<{ containerPort: number }>;
        env: Array<{ name: string; value?: string; valueFrom?: unknown }>;
        resources: Record<string, unknown>;
        securityContext: Record<string, unknown>;
        volumeMounts: Array<Record<string, unknown>>;
      }>;
      volumes: Array<Record<string, unknown>>;
    };
    expect(spec.restartPolicy).toBe('Never');
    expect(spec.terminationGracePeriodSeconds).toBe(30);
    expect(spec.serviceAccountName).toBe('synth-executor');
    expect(spec.imagePullSecrets).toEqual([{ name: 'regcred' }]);
    expect(spec.runtimeClassName).toBe('gvisor');
    expect(spec.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 1000,
      fsGroup: 1000,
      seccompProfile: { type: 'RuntimeDefault' },
    });

    const container = spec.containers[0]!;
    expect(container.name).toBe('executor');
    expect(container.image).toBe('registry.example/synth-executor:0.13.8');
    expect(container.ports[0]?.containerPort).toBe(5100);
    expect(container.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: false,
      capabilities: { drop: ['ALL'] },
    });
    expect(container.resources).toEqual({
      requests: { cpu: '250m', memory: '512Mi' },
      limits: { cpu: '2', memory: '4Gi' },
    });
    expect(container.env).toEqual(
      expect.arrayContaining([
        { name: 'SYNTH_EXECUTOR_HOST', value: '0.0.0.0' },
        { name: 'SYNTH_EXECUTOR_PORT', value: '5100' },
        { name: 'SYNTH_EXECUTOR_WORKSPACE', value: '/var/synth/data/workspaces/proj-slug' },
        { name: 'SYNTH_EXECUTOR_MAX_CONCURRENCY', value: '2' },
      ]),
    );
    expect(container.env.find((item) => item.name === 'SYNTH_EXECUTOR_TOKEN')).toEqual({
      name: 'SYNTH_EXECUTOR_TOKEN',
      valueFrom: { secretKeyRef: { name: 'synth-pool-abc', key: 'token' } },
    });
    expect(container.volumeMounts[0]).toMatchObject({
      name: 'workspace',
      subPath: 'proj-slug',
    });
    expect(spec.volumes[0]).toEqual({
      name: 'workspace',
      persistentVolumeClaim: { claimName: 'synth-workspace' },
    });
  });

  /**
   * fsGroup подов пула: `null` — не выставлять (NFS: kubelet иначе рекурсивно
   * меняет владельца тома при старте пода). Изоляция не слабеет: uid/gid 1000,
   * non-root и seccomp остаются.
   */
  it('pod spec: fsGroup null — securityContext без fsGroup, uid/gid 1000 на месте', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: { ...KUBERNETES, fsGroup: null },
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as { securityContext: Record<string, unknown> };
    expect(spec.securityContext).not.toHaveProperty('fsGroup');
    expect(spec.securityContext).toMatchObject({
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      seccompProfile: { type: 'RuntimeDefault' },
    });
  });

  it('pod spec: fsGroup из конфигурации (число) применяется', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: { ...KUBERNETES, fsGroup: 2000 },
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as { securityContext: Record<string, unknown> };
    expect(spec.securityContext.fsGroup).toBe(2000);
  });

  /**
   * PROP-135 слайз 5b-1: MCP-серверы профиля → env `SYNTH_EXECUTOR_MCP_SERVERS`
   * (JSON, формат исполнителя). Пустой состав — переменной нет (дефолт образа
   * остаётся в силе).
   */
  it('pod spec: mcpServers профиля → env SYNTH_EXECUTOR_MCP_SERVERS (JSON)', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:browser:browser',
      hash: poolHash('project:p1:browser:browser'),
      profileName: 'browser',
      profile: {
        image: 'registry.example/synth-executor:0.13.8-browser',
        mcpServers: [
          {
            name: 'playwright',
            command: 'playwright-mcp',
            args: ['--headless', '--no-sandbox'],
            env: { MCP_HOSTING_TOKEN: 'placeholder' },
          },
        ],
      },
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      containers: Array<{ env: Array<{ name: string; value?: string }> }>;
    };
    const item = spec.containers[0]!.env.find((e) => e.name === 'SYNTH_EXECUTOR_MCP_SERVERS');
    expect(item).toBeDefined();
    expect(JSON.parse(item!.value ?? '[]')).toEqual([
      {
        name: 'playwright',
        command: 'playwright-mcp',
        args: ['--headless', '--no-sandbox'],
        env: { MCP_HOSTING_TOKEN: 'placeholder' },
      },
    ]);
  });

  it('pod spec: без mcpServers переменной нет (дефолт образа остаётся)', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      containers: Array<{ env: Array<{ name: string }> }>;
    };
    expect(
      spec.containers[0]!.env.find((e) => e.name === 'SYNTH_EXECUTOR_MCP_SERVERS'),
    ).toBeUndefined();
  });

  it('отпечаток состава MCP-серверов: пусто → off, состав → хеш', () => {
    expect(mcpServersFingerprint(PROFILES.default!)).toBe('off');
    const withServers = mcpServersFingerprint({
      image: 'x',
      mcpServers: [{ name: 'playwright', command: 'playwright-mcp' }],
    });
    expect(withServers).toMatch(/^v1:[0-9a-f]{16}$/);
    // Смена состава — смена отпечатка (под пересоздаётся: env пода неизменяем).
    expect(
      mcpServersFingerprint({
        image: 'x',
        mcpServers: [{ name: 'playwright', command: 'playwright-mcp', args: ['--headless'] }],
      }),
    ).not.toBe(withServers);
  });

  it('read-only корневая ФС по умолчанию даёт emptyDir на /tmp и HOME', () => {    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      containers: Array<{ securityContext: Record<string, unknown>; volumeMounts: Array<Record<string, unknown>> }>;
      volumes: Array<Record<string, unknown>>;
    };
    expect(spec.containers[0]?.securityContext.readOnlyRootFilesystem).toBe(true);
    expect(spec.containers[0]?.volumeMounts).toContainEqual({ name: 'tmp', mountPath: '/tmp' });
    expect(spec.containers[0]?.volumeMounts).toContainEqual({
      name: 'home',
      mountPath: '/home/synth',
    });
    expect(spec.volumes).toContainEqual({ name: 'tmp', emptyDir: {} });
    expect(spec.volumes).toContainEqual({ name: 'home', emptyDir: {} });
  });

  it('terminating-под не усыновляется: ждём удаления и создаём заново', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    const hash = poolHash('project:p1:exec:default');
    const name = poolObjectName(hash);
    // Под «на выход»: Ready, но с deletionTimestamp; getPod вернёт его дважды.
    client.pods.set(name, {
      metadata: { name, labels: { [POOL_HASH_LABEL]: hash }, deletionTimestamp: '2026-11-12T00:00:00Z' },
      status: { phase: 'Running', podIP: '10.0.0.9', conditions: [{ type: 'Ready', status: 'True' }] },
    });
    let seen = 0;
    const getPod = client.getPod.bind(client);
    client.getPod = async (podName: string): Promise<KubernetesPod | null> => {
      seen += 1;
      if (seen === 3) client.pods.delete(name);
      return getPod(podName);
    };

    const pool = await provider.ensure(request());
    expect(pool.url).toBe('http://10.0.0.5:5100');
    expect(client.createdPods).toHaveLength(1);
    expect(client.createdSecrets).toHaveLength(1);
  });

  it('под с другим профилем не усыновляется: пара снимается и создаётся заново', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    const hash = poolHash('project:p1:exec:default');
    const name = poolObjectName(hash);
    client.pods.set(name, {
      metadata: {
        name,
        labels: { [POOL_HASH_LABEL]: hash, [POOL_PROFILE_LABEL]: 'old-profile' },
      },
      status: { phase: 'Running', podIP: '10.0.0.9' },
    });
    client.secrets.set(name, {
      metadata: { name },
      data: { token: Buffer.from('stale-token', 'utf8').toString('base64') },
    });

    const pool = await provider.ensure(request());
    expect(pool.url).toBe('http://10.0.0.5:5100');
    expect(pool.token).not.toBe('stale-token');
    expect(client.deletedPods[0]).toEqual({ name, graceSeconds: 0 });
    expect(client.deletedSecrets).toContain(name);
    expect(client.createdPods).toHaveLength(1);
  });

  it('под без секрета удаляется немедленно (grace 0) и пересоздаётся', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    const hash = poolHash('project:p1:exec:default');
    const name = poolObjectName(hash);
    client.pods.set(name, {
      metadata: { name, labels: { [POOL_HASH_LABEL]: hash } },
      status: { phase: 'Running', podIP: '10.0.0.9' },
    });

    const pool = await provider.ensure(request());
    expect(pool.url).toBe('http://10.0.0.5:5100');
    expect(client.deletedPods[0]).toEqual({ name, graceSeconds: 0 });
    expect(client.createdPods).toHaveLength(1);
  });

  it('drain удаляет под, секрет остаётся (adopt после слива)', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await provider.ensure(request());
    const hash = poolHash('project:p1:exec:default');

    await provider.drain('project:p1:exec:default');
    expect(client.pods.has(poolObjectName(hash))).toBe(false);
    expect(client.secrets.has(poolObjectName(hash))).toBe(true);
    expect(client.deletedPods.at(-1)).toEqual({
      name: poolObjectName(hash),
      graceSeconds: KUBERNETES.terminationGraceSeconds,
    });
  });

  it('release удаляет под и секрет; повторный release — no-op', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await provider.ensure(request());
    const hash = poolHash('project:p1:exec:default');

    await provider.release('project:p1:exec:default');
    expect(client.pods.size).toBe(0);
    expect(client.secrets.size).toBe(0);
    expect(client.deletedPods.at(-1)).toEqual({ name: poolObjectName(hash), graceSeconds: 0 });

    await expect(provider.release('project:p1:exec:default')).resolves.toBeUndefined();
    expect(client.deletedSecrets.filter((name) => name === poolObjectName(hash))).toHaveLength(2);
  });

  it('check: готовый под → true', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await provider.ensure(request());

    await expect(provider.check('project:p1:exec:default')).resolves.toBe(true);
    expect(client.selectors.at(-1)).toBe(`${POOL_HASH_LABEL}=${poolHash('project:p1:exec:default')}`);
  });

  it('check: под удаляется (deletionTimestamp) → false', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await provider.ensure(request());
    const name = poolObjectName(poolHash('project:p1:exec:default'));
    const pod = client.pods.get(name);
    expect(pod).toBeDefined();
    pod!.metadata = { ...pod!.metadata, deletionTimestamp: '2026-11-12T00:00:00Z' };

    await expect(provider.check('project:p1:exec:default')).resolves.toBe(false);
  });

  it('check: пода нет → false', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);

    await expect(provider.check('project:p1:exec:default')).resolves.toBe(false);
  });

  it('check: ошибка API пробрасывается (не «пул мёртв»)', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    client.listPods = async (): Promise<KubernetesPod[]> => {
      throw new PoolProvisionerError(
        'provider_error',
        'Kubernetes API GET /api/v1/namespaces/synth/pods: 403 Forbidden',
      );
    };

    await expect(provider.check('project:p1:exec:default')).rejects.toBeInstanceOf(
      PoolProvisionerError,
    );
  });

  it('403 от API — provider_error без токена в тексте', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    client.failCreatePod = new PoolProvisionerError(
      'provider_error',
      'Kubernetes API POST /api/v1/namespaces/synth/pods: 403 Forbidden',
    );

    try {
      await provider.ensure(request());
      expect.unreachable('ожидалась ошибка');
    } catch (err) {
      expect(err).toBeInstanceOf(PoolProvisionerError);
      const message = (err as Error).message;
      expect(message).toContain('403');
      const token = secretTokenOf(client.secrets.get(poolObjectName(poolHash('project:p1:exec:default'))));
      expect(token).not.toBe('');
      expect(message).not.toContain(token);
    }
  });

  it('неизвестный профиль — pool_not_found, ресурсы не создаются', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await expect(
      provider.ensure(request({ key: 'project:p9:exec:missing', id: 'p9', profile: 'missing' })),
    ).rejects.toMatchObject({ reason: 'pool_not_found' });
    expect(client.createdPods).toHaveLength(0);
  });

  it('capabilities отдаёт провайдера и профили', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    await expect(provider.capabilities()).resolves.toEqual({
      provider: KUBERNETES_PROVIDER_NAME,
      profiles: ['full', 'default'],
    });
  });

  it('profilesInfo: метаданные профиля, MCP — только именами (без command/args/env)', async () => {
    const client = new FakeKubernetesClient();
    const profiles: ProvisionerProfiles = {
      full: {
        ...PROFILES.full,
        description: 'Профиль с gVisor и браузером',
        mcpServers: [
          {
            name: 'playwright',
            command: 'npx',
            args: ['-y', '@playwright/mcp@latest'],
            env: { PLAYWRIGHT_TOKEN: 'mcp-secret-value' },
          },
        ],
      },
    };
    const { provider } = makeProvider(client, { profiles });

    const info = await provider.profilesInfo!();
    expect(info).toEqual([
      {
        name: 'full',
        description: 'Профиль с gVisor и браузером',
        image: 'registry.example/synth-executor:0.13.8',
        network: 'restricted',
        resources: {
          requests: { cpu: '250m', memory: '512Mi' },
          limits: { cpu: '2', memory: '4Gi' },
        },
        runtimeClass: 'gvisor',
        mcpServers: ['playwright'],
      },
    ]);
    const text = JSON.stringify(info);
    // Env профиля и запускающая конфигурация MCP-серверов наружу не идут.
    expect(text).not.toContain('SYNTH_EXECUTOR_MAX_CONCURRENCY');
    expect(text).not.toContain('mcp-secret-value');
    expect(text).not.toContain('npx');
    expect(text).not.toContain('@playwright/mcp');
  });

  it('sanitizeLabelValue: длина ≤ 63 и допустимые символы', () => {
    expect(sanitizeLabelValue('default')).toBe('default');
    expect(sanitizeLabelValue('  Browser GPU ')).toBe('Browser-GPU');
    expect(sanitizeLabelValue('a'.repeat(100))).toHaveLength(63);
    expect(sanitizeLabelValue('***')).toBe('unknown');
  });

  it('существующий секрет без токена — понятная ошибка, под не создаётся', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    const secretName = poolObjectName(poolHash('project:p1:exec:default'));
    client.secrets.set(secretName, { metadata: { name: secretName }, data: {} });

    await expect(provider.ensure(request())).rejects.toThrow(/не содержит токена/);
    expect(client.createdPods).toHaveLength(0);
  });

  it('фабрика собирает kubernetes-провайдера из конфигурации (инъекция клиента)', async () => {
    const token = ['provisioner-factory', 'token'].join('-');
    const config = resolveProvisionerConfig(
      {
        [PROVISIONER_ENV.token]: token,
        [PROVISIONER_ENV.provider]: 'kubernetes',
        [PROVISIONER_ENV.profiles]: JSON.stringify({ default: { image: 'synth-executor:1' } }),
        [PROVISIONER_KUBERNETES_ENV.workspacePvc]: 'synth-workspace',
      },
      { readFile: () => '' },
    );
    const client = new FakeKubernetesClient();
    const provider = createPoolProvisioner(config, { client });
    await expect(provider.capabilities()).resolves.toEqual({
      provider: KUBERNETES_PROVIDER_NAME,
      profiles: ['default'],
    });
    const pool = await provider.ensure(request());
    expect(pool.url).toBe('http://10.0.0.5:5100');
  });

  it('pod spec без чекера: env политики не рендерится, аннотация off', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      containers: Array<{
        env: Array<{ name: string }>;
        volumeMounts: Array<{ name: string }>;
      }>;
      volumes: Array<{ name: string }>;
    };
    expect(spec.containers[0]?.env.some((item) => item.name.startsWith('SYNTH_EXECUTOR_COMMAND_POLICY'))).toBe(false);
    expect(spec.containers[0]?.volumeMounts.map((item) => item.name)).not.toContain('command-policy');
    expect(spec.volumes.map((item) => item.name)).not.toContain('command-policy');
    expect((manifest.metadata as { annotations: Record<string, string> }).annotations[
      COMMAND_POLICY_ANNOTATION
    ]).toBe('off');
  });

  it('pod spec с чекером: env политики без токена', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
      commandPolicy: policy({ provider: 'opa', failMode: 'open', timeoutMs: 900 }),
    });
    const spec = manifest.spec as {
      containers: Array<{
        env: Array<{ name: string; value?: string }>;
        volumeMounts: Array<{ name: string }>;
      }>;
    };
    const env = Object.fromEntries(
      spec.containers[0]!.env.map((item) => [item.name, item.value]),
    );
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_PROVIDER).toBe('opa');
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_URL).toBe('http://policy:8080');
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_FAIL_MODE).toBe('open');
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_TIMEOUT_MS).toBe('900');
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_CACHE_TTL_MS).toBe('60000');
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_OPA_PATH).toBe('/v1/data/synth/exec/decision');
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE).toBeUndefined();
    expect(spec.containers[0]?.volumeMounts.map((item) => item.name)).not.toContain('command-policy');
  });

  it('pod spec с чекером и токеном: файл из Secret пула, режим 0440', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
      commandPolicy: policy({ token: 'policy-token' }),
    });
    const spec = manifest.spec as {
      containers: Array<{
        env: Array<{ name: string; value?: string }>;
        volumeMounts: Array<Record<string, unknown>>;
      }>;
      volumes: Array<Record<string, unknown>>;
    };
    const env = Object.fromEntries(
      spec.containers[0]!.env.map((item) => [item.name, item.value]),
    );
    expect(env.SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE).toBe(
      `${COMMAND_POLICY_MOUNT_PATH}/${COMMAND_POLICY_TOKEN_FILE}`,
    );
    expect(
      spec.containers[0]?.volumeMounts.find((mount) => mount.name === 'command-policy'),
    ).toMatchObject({
      name: 'command-policy',
      mountPath: COMMAND_POLICY_MOUNT_PATH,
      readOnly: true,
    });
    expect(spec.volumes.find((volume) => volume.name === 'command-policy')).toMatchObject({
      name: 'command-policy',
      secret: {
        secretName: 'synth-pool-abc',
        defaultMode: 0o440,
        items: [{ key: COMMAND_POLICY_TOKEN_KEY, path: COMMAND_POLICY_TOKEN_FILE }],
      },
    });
    expect(
      (manifest.metadata as { annotations: Record<string, string> }).annotations[
        COMMAND_POLICY_ANNOTATION
      ],
    ).toBe(commandPolicyFingerprint(policy({ token: 'policy-token' })));
  });

  it('ensure с чекером: токен чекера попадает в Secret пула (не в env)', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client, { commandPolicy: policy({ token: 'policy-token' }) });

    const pool = await provider.ensure(request());
    const name = poolObjectName(poolHash('project:p1:exec:default'));
    expect(pool.token).not.toBe('');
    const secret = client.secrets.get(name);
    expect(secret?.data?.[COMMAND_POLICY_TOKEN_KEY]).toBe(
      Buffer.from('policy-token', 'utf8').toString('base64'),
    );
    const pod = client.createdPods[0]?.spec as {
      containers: Array<{ env: Array<{ name: string; value?: string; valueFrom?: unknown }> }>;
    };
    const env = pod.containers[0]!.env;
    expect(env.some((item) => item.value === 'policy-token')).toBe(false);
    expect(env.find((item) => item.name === 'SYNTH_EXECUTOR_COMMAND_POLICY_TOKEN_FILE')?.value).toBe(
      `${COMMAND_POLICY_MOUNT_PATH}/${COMMAND_POLICY_TOKEN_FILE}`,
    );
  });

  it('adopt с чекером: повторный ensure не пересоздаёт пару', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client, { commandPolicy: policy({ token: 'policy-token' }) });
    const first = await provider.ensure(request());
    const adopted = await provider.ensure(request());
    expect(adopted).toEqual(first);
    expect(client.createdPods).toHaveLength(1);
    expect(client.createdSecrets).toHaveLength(1);
  });

  it('adopt: включение чекера пересоздаёт под, созданный с прежней конфигурацией', async () => {
    const client = new FakeKubernetesClient();
    const { provider: before } = makeProvider(client);
    await before.ensure(request());

    const { provider: after } = makeProvider(client, {
      commandPolicy: policy({ token: 'policy-token' }),
    });
    const pool = await after.ensure(request());
    expect(pool.token).not.toBe('');
    expect(client.createdPods).toHaveLength(2);
    expect(client.deletedPods.map((item) => item.name)).toContain(
      poolObjectName(poolHash('project:p1:exec:default')),
    );
    const secret = client.secrets.get(poolObjectName(poolHash('project:p1:exec:default')));
    expect(secret?.data?.[COMMAND_POLICY_TOKEN_KEY]).toBeDefined();
  });

  /**
   * PROP-135 слайз 5b-1: env пода неизменяем — смена состава MCP-серверов
   * профиля требует пересоздания пода (иначе под остался бы со старым
   * `SYNTH_EXECUTOR_MCP_SERVERS`).
   */
  it('adopt: смена состава MCP-серверов пересоздаёт под', async () => {
    const client = new FakeKubernetesClient();
    const { provider: before } = makeProvider(client);
    await before.ensure(request());

    const { provider: after } = makeProvider(client, {
      profiles: {
        ...PROFILES,
        default: {
          image: PROFILES.default!.image,
          mcpServers: [{ name: 'playwright', command: 'playwright-mcp' }],
        },
      },
    });
    const pool = await after.ensure(request());
    expect(pool.token).not.toBe('');
    expect(client.createdPods).toHaveLength(2);
    expect(client.deletedPods.map((item) => item.name)).toContain(
      poolObjectName(poolHash('project:p1:exec:default')),
    );
  });

  it('adopt: старый Secret без ключа чекера пересоздаётся (update прав нет)', async () => {    const client = new FakeKubernetesClient();
    const secretName = poolObjectName(poolHash('project:p1:exec:default'));
    const { provider } = makeProvider(client, { commandPolicy: policy({ token: 'policy-token' }) });
    // Секрет прошлого пула: токен есть, ключа чекера нет.
    client.secrets.set(secretName, {
      metadata: { name: secretName },
      data: { token: Buffer.from('old-pool-token', 'utf8').toString('base64') },
    });

    const pool = await provider.ensure(request());
    expect(client.deletedSecrets).toContain(secretName);
    expect(client.secrets.get(secretName)?.data?.[COMMAND_POLICY_TOKEN_KEY]).toBeDefined();
    expect(secretTokenOf(client.secrets.get(secretName))).toBe(pool.token);
  });
});

/**
 * Scheduling-поля профиля (PROP-135, Ф4b-2b): аннотации/метки пода,
 * отбор нод, toleration'ы, affinity и **произвольные** ресурсы (GPU).
 *
 * Инвариант: пользовательские метки/аннотации **не перетирают** служебные
 * (`synth.io/*`, `app.kubernetes.io/*`) — иначе под перестал бы усыновляться
 * по label'у хеша ключа пула.
 */
describe('provisioner: scheduling-поля профиля (pod spec)', () => {
  /** Профиль с placement-полями и GPU-ресурсами. */
  const SCHEDULED: ProvisionerProfiles = {
    gpu: {
      image: 'registry.example/synth-executor:0.13.8',
      annotations: {
        'example.com/owner': 'platform',
        [POOL_KEY_ANNOTATION]: 'подмена-служебной-аннотации',
      },
      labels: {
        'example.com/tier': 'gpu',
        [POOL_HASH_LABEL]: 'подмена-служебной-метки',
      },
      nodeSelector: { 'kubernetes.io/arch': 'amd64', 'example.com/pool': 'gpu' },
      tolerations: [
        { key: 'nvidia.com/gpu', operator: 'Exists', effect: 'NoSchedule' },
        { key: 'dedicated', operator: 'Equal', value: 'synth', effect: 'NoExecute', tolerationSeconds: 60 },
      ],
      affinity: {
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [
              { matchExpressions: [{ key: 'example.com/pool', operator: 'In', values: ['gpu'] }] },
            ],
          },
        },
      },
      resources: {
        requests: { cpu: '1', memory: '4Gi', 'nvidia.com/gpu': '1' },
        limits: { cpu: '4', memory: '16Gi', 'nvidia.com/gpu': '1' },
      },
    },
  };

  it('pod spec: аннотации/метки пользователя + служебные (служебные приоритетнее)', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:gpu',
      hash: poolHash('project:p1:exec:gpu'),
      profileName: 'gpu',
      profile: SCHEDULED.gpu!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const metadata = manifest.metadata as {
      labels: Record<string, string>;
      annotations: Record<string, string>;
    };
    // Пользовательские — на месте.
    expect(metadata.labels['example.com/tier']).toBe('gpu');
    expect(metadata.annotations['example.com/owner']).toBe('platform');
    // Служебные — не перетёрты (под усыновляется по label'у хеша ключа).
    expect(metadata.labels[POOL_HASH_LABEL]).toBe(poolHash('project:p1:exec:gpu'));
    expect(metadata.labels[POOL_PROFILE_LABEL]).toBe('gpu');
    expect(metadata.labels[POOL_NETWORK_LABEL]).toBe('full');
    expect(metadata.labels['app.kubernetes.io/name']).toBe('synth-executor');
    expect(metadata.annotations[POOL_KEY_ANNOTATION]).toBe('project:p1:exec:gpu');
  });

  it('pod spec: nodeSelector, tolerations и affinity попадают в spec', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:gpu',
      hash: poolHash('project:p1:exec:gpu'),
      profileName: 'gpu',
      profile: SCHEDULED.gpu!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      nodeSelector?: Record<string, string>;
      tolerations?: Array<Record<string, unknown>>;
      affinity?: Record<string, unknown>;
      containers: Array<{ resources?: Record<string, unknown> }>;
    };
    expect(spec.nodeSelector).toEqual({
      'kubernetes.io/arch': 'amd64',
      'example.com/pool': 'gpu',
    });
    expect(spec.tolerations).toHaveLength(2);
    expect(spec.tolerations?.[0]).toEqual({
      key: 'nvidia.com/gpu',
      operator: 'Exists',
      effect: 'NoSchedule',
    });
    expect(spec.tolerations?.[1]).toMatchObject({ operator: 'Equal', tolerationSeconds: 60 });
    expect(spec.affinity).toEqual(SCHEDULED.gpu!.affinity);
  });

  it('pod spec: произвольные ресурсы (GPU) доезжают в контейнер', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:gpu',
      hash: poolHash('project:p1:exec:gpu'),
      profileName: 'gpu',
      profile: SCHEDULED.gpu!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as {
      containers: Array<{ resources?: Record<string, unknown> }>;
    };
    expect(spec.containers[0]?.resources).toEqual({
      requests: { cpu: '1', memory: '4Gi', 'nvidia.com/gpu': '1' },
      limits: { cpu: '4', memory: '16Gi', 'nvidia.com/gpu': '1' },
    });
  });

  it('pod spec: без placement-полей в spec лишних блоков нет', () => {
    const manifest = buildPoolPodManifest({
      key: 'project:p1:exec:default',
      hash: poolHash('project:p1:exec:default'),
      profileName: 'default',
      profile: PROFILES.default!,
      kubernetes: KUBERNETES,
      secretName: 'synth-pool-abc',
    });
    const spec = manifest.spec as Record<string, unknown>;
    expect(spec).not.toHaveProperty('nodeSelector');
    expect(spec).not.toHaveProperty('tolerations');
    expect(spec).not.toHaveProperty('affinity');
  });
});

/**
 * Прогрев образов (PROP-135, Ф4b-2b): DaemonSet на образ → ожидание
 * готовности на всех нодах → удаление DaemonSet'а.
 */
describe('provisioner: прогрев образов', () => {
  it('создаёт DaemonSet на образ, ждёт готовности и удаляет его', async () => {
    const client = new FakeKubernetesClient();
    const { provider } = makeProvider(client);
    const image = 'registry.example/synth-executor:0.13.8';

    const results = await provider.warmImages([image]);

    expect(results).toEqual([{ image, ok: true, nodes: 2 }]);
    expect(client.createdDaemonSets).toHaveLength(1);
    const manifest = client.createdDaemonSets[0]!;
    expect(manifest.kind).toBe('DaemonSet');
    const metadata = manifest.metadata as {
      name: string;
      labels: Record<string, string>;
      annotations: Record<string, string>;
    };
    expect(metadata.name).toBe(imageWarmerName(imageHash(image)));
    expect(metadata.labels[IMAGE_WARMER_COMPONENT_LABEL]).toBe(IMAGE_WARMER_COMPONENT);
    expect(metadata.annotations[IMAGE_WARMER_IMAGE_REF_ANNOTATION]).toBe(image);
    const spec = manifest.spec as {
      template: { spec: { containers: Array<Record<string, unknown>> } };
    };
    expect(spec.template.spec.containers[0]).toMatchObject({
      name: 'warmer',
      image,
      imagePullPolicy: 'Always',
      command: ['sh', '-c', 'sleep 60'],
    });
    // DaemonSet удалён после пробы — в кластере не остаётся мусора.
    expect(client.deletedDaemonSets).toEqual([imageWarmerName(imageHash(image))]);
  });

  it('ждёт готовности: DaemonSet не сразу готов — опрос продолжается', async () => {
    const client = new FakeKubernetesClient();
    client.pendingDaemonSetGets = 2;
    const { provider } = makeProvider(client);
    const image = 'registry.example/synth-executor:0.13.8';

    const results = await provider.warmImages([image]);

    expect(results).toEqual([{ image, ok: true, nodes: 2 }]);
  });

  it('таймаут: образ не прогрет — ok:false с причиной, DaemonSet удалён', async () => {
    const client = new FakeKubernetesClient();
    // DaemonSet всегда «не готов» (numberReady 0 при desired 2).
    client.daemonSetStatus = { numberReady: 0, desiredNumberScheduled: 2 };
    const { provider } = makeProvider(client);
    const image = 'registry.example/synth-executor:0.13.8';

    const results = await provider.warmImages([image]);

    expect(results).toHaveLength(1);
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).toContain('не прогрет');
    expect(client.deletedDaemonSets).toEqual([imageWarmerName(imageHash(image))]);
  });

  it('частичный успех: ошибка одного образа не валит остальные', async () => {
    const client = new FakeKubernetesClient();
    const bad = 'registry.example/synth-executor:broken';
    client.failDaemonSetNames.add(imageWarmerName(imageHash(bad)));
    const { provider } = makeProvider(client);
    const good = 'registry.example/synth-executor:good';

    const results = await provider.warmImages([bad, good]);

    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ image: bad, ok: false });
    expect(results[0]?.error).toBeTruthy();
    expect(results[1]).toEqual({ image: good, ok: true, nodes: 2 });
  });

  it('нет нод под DaemonSet (статус согласован, desired=0) — отказ без ожидания таймаута', async () => {
    const client = new FakeKubernetesClient();
    client.daemonSetStatus = { numberReady: 0, desiredNumberScheduled: 0, observedGeneration: 1 };
    const { provider, clock } = makeProvider(client);
    const image = 'registry.example/synth-executor:0.13.8';

    const results = await provider.warmImages([image]);

    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).toContain('нет нод');
    // Согласованный статус — сразу отказ, окно согласования не тратится.
    expect(clock.value).toBe(1_000);
  });

  it('статус DaemonSet ещё не согласован (пустой) — ждёт окно и греет', async () => {
    const client = new FakeKubernetesClient();
    // На test сразу после создания статус пуст: раньше это давало ложное
    // «нет нод» через 60 мс и прогрев не работал никогда.
    client.pendingDaemonSetUnreconciled = 3;
    const { provider } = makeProvider(client);
    const image = 'registry.example/synth-executor:0.13.8';

    const results = await provider.warmImages([image]);

    expect(results).toEqual([{ image, ok: true, nodes: 2 }]);
    expect(client.deletedDaemonSets).toHaveLength(1);
  });

  it('статус так и не согласовался — отказ с понятной причиной', async () => {
    const client = new FakeKubernetesClient();
    client.daemonSetNeverReconciled = true;
    const { provider } = makeProvider(client);
    const image = 'registry.example/synth-executor:0.13.8';

    const results = await provider.warmImages([image]);

    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).toContain('нет нод');
    expect(client.deletedDaemonSets).toHaveLength(1);
  });
});
