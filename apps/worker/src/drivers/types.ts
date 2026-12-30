export interface RuntimeSpec {
  runtimeId: string;
  deploymentId: string;
  token: string;
  cpuLimit: number;
  memoryLimitMb: number;
  concurrency: number;
}

export interface RuntimeState {
  state: 'starting' | 'healthy' | 'unhealthy' | 'gone';
  address: string | null;
  cpuSeconds: number;
  memoryMb: number;
  /** The end of the container's output, when it did not stay healthy. */
  detail: string;
}

/** Where agents run. Docker is one implementation; Kubernetes would be another. */
export interface RuntimeDriver {
  readonly name: string;
  /** Creates and starts one replica. Returns its external ID. */
  provision(spec: RuntimeSpec): Promise<string>;
  inspect(externalId: string): Promise<RuntimeState>;
  /** Removes a replica. Succeeds when it is already gone. */
  remove(externalId: string): Promise<void>;
  /** Everything this installation has provisioned. */
  list(): Promise<{ externalId: string; runtimeId: string }[]>;
}
