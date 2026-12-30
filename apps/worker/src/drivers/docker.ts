import { config } from '@ap/config';
import { Agent, fetch } from 'undici';
import type { RuntimeDriver, RuntimeSpec, RuntimeState } from './types.ts';

const LABEL = 'agent-platform.installation';

interface Inspect {
  State: { Status: string; Health?: { Status: string } };
  NetworkSettings: { Networks: Record<string, { IPAddress: string }> };
}

export class DockerDriver implements RuntimeDriver {
  readonly name = 'docker';
  private readonly dispatcher = new Agent({ connect: { socketPath: config().DOCKER_SOCKET }, headersTimeout: 120_000 });
  private gatewayUrl: string | undefined;

  private async call<T>(method: string, path: string, body?: unknown, accept: number[] = []): Promise<T> {
    const res = await fetch(`http://docker/v1.44${path}`, {
      method, dispatcher: this.dispatcher, signal: AbortSignal.timeout(120_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    const text = await res.text();
    if (!res.ok && !accept.includes(res.status)) throw new DockerError(res.status, `Docker ${method} ${path.split('?')[0]}: ${res.status} ${text.slice(0, 300)}`);
    return (text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text) as T;
  }

  /** The agent network has no route out. Its only useful neighbour is the gateway. */
  private async network(): Promise<string> {
    const { RUNTIME_NETWORK: name, GATEWAY_URL, WORKER_PORT } = config();
    if (this.gatewayUrl) return this.gatewayUrl;
    await this.call('POST', '/networks/create', { Name: name, Driver: 'bridge', Internal: true, Labels: { [LABEL]: config().QUEUE_PREFIX } }, [409]);
    const n = await this.call<{ Internal: boolean; IPAM: { Config: { Subnet: string; Gateway?: string }[] } }>('GET', `/networks/${name}`);
    if (!n.Internal) throw new Error(`The Docker network ${name} must be internal, so that agents have no route to the internet`);
    const gateway = n.IPAM.Config[0]?.Gateway;
    if (!GATEWAY_URL && !gateway) throw new Error('Set GATEWAY_URL');
    return (this.gatewayUrl = GATEWAY_URL ?? `http://${gateway}:${WORKER_PORT}`);
  }

  async provision(spec: RuntimeSpec): Promise<string> {
    const cfg = config();
    const gatewayUrl = await this.network();
    const name = `ap-runtime-${spec.runtimeId}`;
    const memory = spec.memoryLimitMb * 1024 * 1024;
    const { Id } = await this.call<{ Id: string }>('POST', `/containers/create?name=${name}`, {
      Image: cfg.RUNTIME_IMAGE,
      Env: [`RUNTIME_TOKEN=${spec.token}`, `GATEWAY_URL=${gatewayUrl}`, `MEMORY_LIMIT_MB=${spec.memoryLimitMb}`],
      Labels: { [LABEL]: cfg.QUEUE_PREFIX, 'agent-platform.runtime': spec.runtimeId, 'agent-platform.deployment': spec.deploymentId },
      User: '10001:10001',
      Healthcheck: {
        Test: ['CMD', 'python', '-c', "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/healthz', timeout=3)"],
        Interval: 15e9, Timeout: 5e9, Retries: 3, StartPeriod: cfg.RUNTIME_BOOT_SECONDS * 1e9, StartInterval: 1e9,
      },
      HostConfig: {
        NetworkMode: cfg.RUNTIME_NETWORK, ReadonlyRootfs: true, CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges'], Init: true,
        NanoCpus: Math.round(spec.cpuLimit * 1e9), Memory: memory, MemorySwap: memory, PidsLimit: 64 + 32 * spec.concurrency, IpcMode: 'private',
        Tmpfs: { '/workspace': `rw,noexec,nosuid,nodev,size=${Math.max(16, Math.floor(spec.memoryLimitMb / 4))}m,uid=10001,gid=10001,mode=0700`, '/tmp': 'rw,noexec,nosuid,nodev,size=16m,mode=1777' },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '5m', 'max-file': '2' } },
        ...(cfg.RUNTIME_DOCKER_RUNTIME ? { Runtime: cfg.RUNTIME_DOCKER_RUNTIME } : {}),
      },
    });
    await this.call('POST', `/containers/${Id}/start`);
    return Id;
  }

  async inspect(id: string): Promise<RuntimeState> {
    const gone: RuntimeState = { state: 'gone', address: null, cpuSeconds: 0, memoryMb: 0, detail: '' };
    let c: Inspect;
    try {
      c = await this.call<Inspect>('GET', `/containers/${id}/json`);
    } catch (err) {
      if (err instanceof DockerError && err.status === 404) return gone;
      throw err;
    }
    if (c.State.Status !== 'running') return { ...gone, detail: await this.tail(id) };
    const ip = c.NetworkSettings.Networks[config().RUNTIME_NETWORK]?.IPAddress;
    const health = c.State.Health?.Status;
    const s = await this.call<{ cpu_stats?: { cpu_usage?: { total_usage?: number } }; memory_stats?: { usage?: number; stats?: { inactive_file?: number } } }>('GET', `/containers/${id}/stats?stream=false&one-shot=true`);
    return {
      state: health === 'healthy' ? 'healthy' : health === 'unhealthy' ? 'unhealthy' : 'starting', address: ip ? `http://${ip}:8000` : null,
      cpuSeconds: (s.cpu_stats?.cpu_usage?.total_usage ?? 0) / 1e9, memoryMb: ((s.memory_stats?.usage ?? 0) - (s.memory_stats?.stats?.inactive_file ?? 0)) / 1024 / 1024,
      detail: health === 'unhealthy' ? await this.tail(id) : '',
    };
  }

  async remove(id: string): Promise<void> {
    await this.call('DELETE', `/containers/${id}?force=true&v=true`, undefined, [404, 409]);
  }

  async list(): Promise<{ externalId: string; runtimeId: string }[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [`${LABEL}=${config().QUEUE_PREFIX}`, 'agent-platform.runtime'] }));
    const all = await this.call<{ Id: string; Labels: Record<string, string> }[]>('GET', `/containers/json?all=true&filters=${filters}`);
    return all.map((c) => ({ externalId: c.Id, runtimeId: c.Labels['agent-platform.runtime']! }));
  }

  private async tail(id: string): Promise<string> {
    const raw = await this.call<string>('GET', `/containers/${id}/logs?stdout=true&stderr=true&tail=20`).catch(() => '');
    // Docker puts an 8-byte header, with control characters, in front of each chunk.
    return raw.replace(/[^\x20-\x7e\n]/g, '').slice(-1_500);
  }
}

class DockerError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
