import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { config } from './index.ts';

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
// Only global unicast IPv6 (2000::/3) is public. Tunnel and documentation ranges inside it are not.
for (const [net, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]] as const) blocked.addSubnet(net, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  if (family === 6) return globalV6.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
  return false;
}

export class BlockedAddressError extends Error {}

/**
 * Resolves a host once and returns the address to connect to. Connecting to the
 * returned address, not the name, stops DNS from changing after the check.
 */
export async function resolvePublic(host: string): Promise<{ address: string; family: number }> {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  let found;
  try {
    found = await lookup(name, { all: true });
  } catch {
    throw new BlockedAddressError(`Could not resolve ${name}`);
  }
  const first = found[0];
  if (!first) throw new BlockedAddressError(`Could not resolve ${name}`);
  if (!config().PRIVATE_HOST_ALLOWLIST.includes(name) && !found.every((a) => isPublicAddress(a.address))) {
    throw new BlockedAddressError(`${name} is a private address, which is blocked`);
  }
  return first;
}
