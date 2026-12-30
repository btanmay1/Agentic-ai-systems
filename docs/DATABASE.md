# Database

The full schema is `packages/database/prisma/schema.prisma`; migrations are in `packages/database/prisma/migrations`.

```mermaid
erDiagram
  organizations ||--o{ organization_members : has
  users ||--o{ organization_members : joins
  organizations ||--o{ agents : owns
  agents ||--o{ agent_versions : has
  agent_versions ||--|| agent_configs : has
  agent_versions ||--o{ agent_tools : allows
  tools ||--o{ agent_tools : used_by
  organizations ||--o{ integrations : connects
  integrations |o--o| encrypted_credentials : uses
  agents ||--o{ agent_deployments : has
  agent_versions ||--o{ agent_deployments : deployed_as
  agent_deployments ||--o{ agent_runtimes : runs_on
  agent_deployments ||--o{ agent_executions : serves
  agent_executions ||--o{ execution_events : records
  agent_executions ||--o{ execution_logs : records
  agent_executions ||--o{ execution_messages : saves
  agent_executions ||--o{ tool_calls : makes
  agent_executions ||--o{ execution_artifacts : produces
  agents ||--o{ agent_memories : remembers
  agent_memories ||--o| memory_embeddings : indexed_by
  workflows ||--o{ workflow_nodes : has
  workflows ||--o{ workflow_edges : has
  workflows ||--o{ workflow_runs : runs
  agents ||--o{ scheduled_triggers : started_by
  usage_records ||--o| cost_records : priced_as
  organizations ||--o{ budget_limits : sets
  alerts ||--o{ notifications : raises
```

## Rules
- **Isolation.** Tenant tables carry `organization_id` or reach it through a required parent. API code looks rows up by ID *and* organization, so a foreign ID gives 404.
- **Deletes.** Deleting an organization removes everything in it. Integrations and tools in use cannot be deleted. Agents are archived, so their history stays.
- **JSON columns** hold only data with an open shape: tool schemas, event details, integration settings, templates and workflow snapshots.
- **Two constraints that Prisma cannot express** are in the SQL migration: `NULLS NOT DISTINCT` on the unique keys of `tools`, `model_prices` and `budget_limits`, and two partial unique indexes that allow one active and one incoming deployment per agent.

## Changing the schema
Edit `schema.prisma`, run `pnpm db:migrate:dev --name what_changed`, review the SQL and commit both. Deployments apply pending migrations with `prisma migrate deploy` in the `migrate` service.
