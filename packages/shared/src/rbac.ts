export const ROLES = ['owner', 'admin', 'developer', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const RANK: Record<Role, number> = { viewer: 0, developer: 1, admin: 2, owner: 3 };

/** The lowest role that holds each permission. */
export const PERMISSIONS = {
  read: 'viewer',
  'agents:write': 'developer',
  'deployments:write': 'developer',
  'executions:write': 'developer',
  'approvals:decide': 'developer',
  'tools:write': 'developer',
  'memory:write': 'developer',
  'triggers:write': 'developer',
  'workflows:write': 'developer',
  'integrations:write': 'admin',
  'budgets:write': 'admin',
  'alerts:write': 'admin',
  'webhooks:write': 'admin',
  'members:write': 'admin',
  'apikeys:write': 'admin',
  'audit:read': 'admin',
  'organization:write': 'admin',
  'organization:delete': 'owner',
} as const satisfies Record<string, Role>;

export type Permission = keyof typeof PERMISSIONS;

export const can = (role: Role, permission: Permission): boolean => RANK[role] >= RANK[PERMISSIONS[permission]];

/** People can hand out roles up to their own; only an owner touches owners. */
export const canAssign = (actor: Role, role: Role): boolean => can(actor, 'members:write') && RANK[actor] >= RANK[role];
