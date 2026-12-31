# Agent Platform

**A control room for AI agents: deploy them, watch every step, and stop them when needed.**

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square) ![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square) ![LangGraph](https://img.shields.io/badge/LangGraph-1C3C3C?style=flat-square) ![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square) ![Redis](https://img.shields.io/badge/Redis-DC382D?style=flat-square) ![Docker](https://img.shields.io/badge/Docker-2496ED?style=flat-square)

> 🚧 **Stage 1: the backend.** The API, the worker and the agent runtime are here. The web dashboard is not in this repo yet.

## How it works

<p align="center"><img src="docs/diagrams/how-it-works.png" alt="How it works: You, REST API, Redis queue, Executor, Agent in its own Docker container, Tool gateway, Your tools and services, Human approval, PostgreSQL memory, costs" width="784"></p>

## What the backend covers

| | |
|---|---|
| 🚀 **Deploy** | Each agent runs in an isolated Docker container |
| 🔐 **Control** | Tools go through a gateway. Risky ones wait for a person |
| 💸 **Limit** | Track what each agent costs |
| ⏰ **Automate** | Schedules, webhooks and multi-agent workflows |
| 🧠 **Any model** | Anthropic, OpenAI-compatible, or a scripted mock for trying it free |

## Run it

Needs Node 22, pnpm 10, Docker, and your own PostgreSQL and Redis.

```bash
pnpm install
cp .env.example .env                                  # fill in the secrets and database URLs
docker build -t agent-platform-runtime apps/runtime   # the image agents run in
set -a; . ./.env; set +a
pnpm db:generate && pnpm db:migrate && pnpm db:seed
pnpm dev:api                                          # terminal 1
pnpm dev:worker                                       # terminal 2
```

📄 [Architecture](docs/ARCHITECTURE.md) · [Database](docs/DATABASE.md) · [Requirements](docs/PRD.md) · [Roadmap](docs/ROADMAP.md)
