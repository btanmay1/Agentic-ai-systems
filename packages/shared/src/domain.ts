export const DEPLOYMENT_STATUSES = ['draft', 'validating', 'deploying', 'running', 'paused', 'failed', 'stopped', 'terminated'] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];
/** In service. At most one per agent. */
export const ACTIVE_DEPLOYMENT = ['running', 'paused'] as const;
/** On its way to replacing the active one. At most one per agent. */
export const INCOMING_DEPLOYMENT = ['validating', 'deploying'] as const;

export const EXECUTION_STATUSES = ['queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'timed_out'] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];
export const FINISHED: readonly ExecutionStatus[] = ['succeeded', 'failed', 'cancelled', 'timed_out'];
export const isFinished = (s: string): boolean => (FINISHED as readonly string[]).includes(s);

export const QUEUES = { executions: 'executions', deployments: 'deployments', webhooks: 'webhooks' } as const;

export const WEBHOOK_EVENTS = [
  'execution.succeeded', 'execution.failed', 'execution.cancelled', 'execution.timed_out', 'execution.approval_requested',
  'deployment.running', 'deployment.failed', 'deployment.paused', 'deployment.terminated', 'alert.fired',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** Sent to browsers over the WebSocket. IDs only: clients read the data through the API. */
export interface LiveMessage {
  type: 'execution' | 'execution_event' | 'log' | 'deployment' | 'runtime' | 'notification' | 'workflow_run';
  id: string;
  agentId?: string;
  status?: string;
}

export const ALERT_CONDITIONS = {
  agent_failures: { label: 'Failed executions', unit: 'failures' },
  execution_time: { label: 'Execution time above', unit: 'seconds' },
  tokens: { label: 'Tokens used', unit: 'tokens' },
  retries: { label: 'Retries', unit: 'retries' },
  runtime_unavailable: { label: 'Unhealthy runtimes', unit: 'runtimes' },
  abnormal_usage: { label: 'Token use against the 7-day average', unit: 'times' },
} as const;
export type AlertCondition = keyof typeof ALERT_CONDITIONS;
