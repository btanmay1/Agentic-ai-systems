# Architecture

## Services

```mermaid
flowchart LR
  B[Browser] --> N[nginx]
  X[External apps] --> N
  N --> W[web: static React app]
  N --> A[api: Fastify, REST /api/v1, WebSocket]
  A --> P[(PostgreSQL + pgvector)]
  A --> R[(Redis)]
  R -- BullMQ --> K[worker: executions, triggers, alerts, webhooks]
  R -- BullMQ --> V[provisioner: Docker driver, health, scaling]
  K --> P
  V --> P
  V -- Docker socket --> C
  K -- "run (runtime token)" --> C[agent container: FastAPI + LangGraph]
  C -- "model, tool, state (execution token)" --> G[gateway: in the worker]
  G --> P
  G --> L[Model providers, SMTP, search, databases, APIs]
```

| Plane | Parts |
|---|---|
| Control | `apps/web`, `apps/api` |
| Execution | `apps/worker` (roles `executor`, `gateway`, `provisioner`), `apps/runtime` (one container per replica) |
| Observability | `packages/observability`, `execution_events`, `execution_logs`, `usage_records`, `/metrics`, OpenTelemetry |

The API never runs an agent. It writes rows and enqueues jobs, so it can be scaled or restarted without touching running work.

## How an execution runs

```mermaid
sequenceDiagram
  participant API
  participant Q as Redis queue
  participant W as Worker
  participant C as Agent container
  participant G as Gateway
  API->>API: check role, deployment, budget; insert execution (queued)
  API->>Q: enqueue id
  W->>W: take the lease (epoch + 1), pick a healthy replica
  W->>C: POST /v1/executions/{id}/run with an execution token
  C->>G: GET state (config, messages, tool definitions)
  loop LangGraph: model, tools, model ...
    C->>G: POST model
    G->>G: check lease, cancel, pause, steps, budget; call provider; save message and usage
    C->>G: POST tool call
    G->>G: check permission, schema, approval; run it, or tell the container to run it
  end
  C->>W: outcome (completed, waiting, paused, failed)
  W->>W: save result, fire webhooks and alerts, advance workflow
```

## Decisions

**1. The gateway sits between agent containers and everything else.** Containers run model-directed work and user-supplied Python, so they are treated as hostile. They have no database access, no provider keys, no integration secrets and no route to the internet. They hold a token that works for one execution and one lease, and the gateway checks every call against the agent's saved permissions. A fully compromised container can do only what that agent was already allowed to do.

**2. PostgreSQL is the source of truth; Redis is a signal.** An execution is a row before it is a job. A reconciler re-enqueues queued rows that have no job and running rows whose lease expired. Losing Redis costs seconds.

**3. State is saved at the gateway, after every model answer and tool result.** The LangGraph graph is a loop over saved messages, so resuming is the same code path as starting. There is no separate checkpoint format to migrate.

**4. Leases with fencing.** Each lease raises `epoch`, and tokens carry it. If a worker stalls and another takes over, late calls from the first are refused.

**5. At-most-once for tools with consequences.** A tool call is marked `running` before it starts. After a crash, safe tools run again. For the others the model is told that the outcome is unknown, and a person can check.

**6. Agent versions are immutable.** Deployments and executions point at a version. Rolling back is deploying an earlier version.

**7. Drivers.** `RuntimeDriver` has `provision`, `inspect`, `stop` and `list`. Docker is the one implementation. A Kubernetes driver implements the same four methods with one Pod per replica.

**8. Providers.** `ModelProvider` has `complete` and `embed`. Anthropic, any OpenAI-compatible API, and a labelled mock ship today.

**9. TypeScript, Prisma and Python boundaries.** Only `packages/database` knows Prisma. The runtime knows only the gateway's HTTP interface.

## Risks

| Risk | Handling |
|---|---|
| Two workers run one execution | Atomic lease in PostgreSQL, epoch in every token, unique idempotency keys |
| A tenant reads another's data | Every query goes through an organization-scoped lookup; an isolation test walks the API with a second tenant |
| Code escapes the container | Non-root, read-only root, no capabilities, `no-new-privileges`, CPU, memory and process limits, internal network. For hostile multi-tenant use, run containers under gVisor or Kata: set `RUNTIME_DOCKER_RUNTIME` |
| Docker socket gives root on the host | Only `provisioner` has it. It serves no network requests |
| Prompt injection | Tool output is marked as untrusted data, and permissions and approvals are enforced in code, not in the prompt |
| A tool reaches internal services | Addresses are resolved once, checked and pinned; private ranges are refused |
| Costs run away | Budgets are checked before each model call. Overshoot is at most one call per running execution |
| Thousands of idle agents waste memory | `min_replicas = 0` stops idle containers and starts one when work arrives |
| Large trace tables | Indexed by execution and by organization; partitioning by month is the next step at scale |

## Extension points
- **Kubernetes:** implement `RuntimeDriver`.
- **Slack, Gmail, Drive, GitHub, Notion, CRM:** add a `ToolAdapter` in `packages/tool-registry` and an integration kind.
- **Supervisor agents:** add a gateway tool that starts a child execution. Workflows already carry dependencies and parallel steps.
- **New models:** implement `ModelProvider`.
