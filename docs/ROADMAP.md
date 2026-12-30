# Implementation roadmap

| Phase | Result | Proven by |
|---|---|---|
| 1 Foundation | Sign-in, organizations, roles, migrations, dashboard shell | API integration tests |
| 2 Agents | Versioned agents, tool registry, integrations, natural language builder | API integration tests |
| 3 Runtime | LangGraph engine, gateway, leases, retries, approvals | Runtime tests, crash test |
| 4 Deployments | Docker driver, health, pause, restart, rollback, scaling | Tests on real containers |
| 5 Monitoring | Traces, logs, metrics, alerts, live updates | API and browser tests |
| 6 Memory and workflows | Vector memory, triggers, workflow graphs | Integration tests |
| 7 Cost and API | Metering, budgets, API keys, webhooks, OpenAPI | Integration tests |
| 8 Readiness | Hardening, load test, backup and restore, production compose | Load report, restore drill |

`PROJECT_STATUS.md` tracks progress.
