import type { Db } from './index.ts';

export const periodStart = (period: string, now = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), period === 'month' ? 1 : now.getUTCDate()));

export interface BudgetState {
  id: string;
  agentId: string | null;
  metric: string;
  period: string;
  amount: number;
  used: number;
}

/** Current use of every budget that applies. Pass an agent to get its budgets and the organization's. */
export async function budgetStates(db: Db, organizationId: string, agentId?: string): Promise<BudgetState[]> {
  const limits = await db.budgetLimit.findMany({
    where: { organizationId, ...(agentId ? { OR: [{ agentId: null }, { agentId }] } : {}) }, orderBy: { createdAt: 'asc' },
  });
  return Promise.all(
    limits.map(async (l) => {
      const where = { organizationId, createdAt: { gte: periodStart(l.period) }, ...(l.agentId ? { agentId: l.agentId } : {}) };
      let used: number;
      if (l.metric === 'cost_usd') used = (await db.costRecord.aggregate({ where: { ...where, kind: 'estimated' }, _sum: { amountUsd: true } }))._sum.amountUsd ?? 0;
      else if (l.metric === 'tokens') {
        const s = (await db.usageRecord.aggregate({ where, _sum: { inputTokens: true, outputTokens: true, cachedTokens: true } }))._sum;
        used = (s.inputTokens ?? 0) + (s.outputTokens ?? 0) + (s.cachedTokens ?? 0);
      } else {
        used = await db.agentExecution.count({ where: { organizationId, queuedAt: { gte: periodStart(l.period) }, ...(l.agentId ? { agentId: l.agentId } : {}) } });
      }
      return { id: l.id, agentId: l.agentId, metric: l.metric, period: l.period, amount: l.amount, used };
    }),
  );
}

const LABEL: Record<string, string> = { cost_usd: 'cost', tokens: 'token', executions: 'execution' };

/** The first budget that is used up, described for people, or null. */
export async function budgetProblem(db: Db, organizationId: string, agentId: string, include: 'all' | 'spend' = 'all'): Promise<string | null> {
  const over = (await budgetStates(db, organizationId, agentId)).find((b) => b.used >= b.amount && (include === 'all' || b.metric !== 'executions'));
  if (!over) return null;
  return `The ${over.period === 'day' ? 'daily' : 'monthly'} ${LABEL[over.metric]} budget of ${over.agentId ? 'this agent' : 'the organization'} is used up`;
}

export async function priceFor(db: Db, organizationId: string, model: string) {
  const rows = await db.modelPrice.findMany({ where: { model, OR: [{ organizationId }, { organizationId: null }] } });
  return rows.find((r) => r.organizationId) ?? rows[0] ?? null;
}
