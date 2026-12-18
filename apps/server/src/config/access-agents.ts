import { parseToken } from '@kept/shared';

/**
 * KEPT_CF_ACCESS_AGENTS: `<service token client id>=<personal token>`, comma-separated, as a map.
 * Null when it isn't that: a client id twice, or a value that isn't a personal token.
 */
export function parseAccessAgents(value: string): ReadonlyMap<string, string> | null {
  const agents = new Map<string, string>();
  for (const pair of value.split(',').map((p) => p.trim())) {
    if (!pair) continue;
    const at = pair.indexOf('=');
    const client = pair.slice(0, at).trim();
    const token = pair.slice(at + 1).trim();
    if (at < 1 || !client || !parseToken(token) || agents.has(client)) return null;
    agents.set(client, token);
  }
  return agents;
}
