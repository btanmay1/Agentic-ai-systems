# Product requirements

## Problem
Teams that build one agent end up building its hosting, scheduling, limits, approvals and monitoring too, then build them again for the next agent. This platform supplies those parts once, for any number of agents.

## Users
| Role | Can do |
|---|---|
| Owner | Everything, including roles, billing data and deleting the organization |
| Admin | Everything except changing owners and deleting the organization |
| Developer | Build, deploy, run and approve; manage tools, triggers and memory |
| Viewer | Read everything except secrets; change nothing |

## What the MVP must let a user do
The 18 points in the specification's definition of done. `PROJECT_STATUS.md` maps each one to the test that proves it.

## Principles
1. **Nothing is faked.** A status on screen comes from the database, which the execution plane writes. The mock model is labelled as a mock everywhere it appears.
2. **Closed by default.** New agents get no tools, no network and no shared memory. Tools that change the outside world ask a person first.
3. **An execution survives.** Losing a worker, a container or Redis delays an execution. It does not lose it.
4. **A limit stops work.** Steps, time, tokens and budgets are enforced on the server between steps.

## Outside the MVP
Kubernetes driver, single sign-on, invoices and payment collection, OAuth connectors for Slack, Gmail, Drive, GitHub, Notion and CRMs, and supervisor agents that pick their own workers. The architecture leaves a named place for each (see ARCHITECTURE.md, "Extension points").
