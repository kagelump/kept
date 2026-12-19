import { parseExtraAddresses } from '../auth/addresses.js';

// KEPT_LOCATION_ADDRESSES: the address a location's links are written with, for a Kept on several
// addresses (KEPT_EXTRA_ADDRESSES) where a house has one of its own. It covers the links that are
// about one location: label and report QR codes, reminders, calendar events, share links and claim
// packs. Everything about the server or a person stays on KEPT_PUBLIC_URL: sign-in, invites,
// settings, the calendar feed itself, passkeys, OAuth and MCP. It gives nobody any access, and every
// address still opens every location.

/** Location id (lower case) → the origin its links use. Only the locations that were given one. */
export type LocationAddresses = ReadonlyMap<string, string>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `<location id>=<address>`, comma-separated. Throws on the first bad entry, saying where it is
 * and what's wrong with it, and never what it says (as parseExtraAddresses()). */
export function parseLocationAddresses(value: string | undefined): LocationAddresses {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const out = new Map<string, string>();
  entries.forEach((entry, i) => {
    const refused = (why: string) => new Error(`location ${i + 1}: ${why}`);
    const at = entry.indexOf('=');
    const id = entry.slice(0, Math.max(at, 0)).trim().toLowerCase();
    if (!UUID.test(id)) throw refused('starts with the location’s id, then = and its address');
    if (out.has(id)) throw refused('the same location twice');
    let origins: readonly string[];
    try {
      origins = parseExtraAddresses(entry.slice(at + 1));
    } catch (err) {
      throw refused((err as Error).message.replace(/^address 1: /, ''));
    }
    if (!origins[0]) throw refused('no address after the =');
    out.set(id, origins[0]);
  });
  return out;
}

/** Whether every address is one this Kept answers on. One that isn't would hand out links to a page
 * whose saves are refused, or to somebody else's site. */
export function allAnswered(
  addresses: LocationAddresses,
  publicUrl: string,
  extras: readonly string[],
): boolean {
  const known = new Set([new URL(publicUrl).origin, ...extras]);
  return [...addresses.values()].every((origin) => known.has(origin));
}

/** The address the links of `locationId` start with: its own, else `publicUrl` as it is. */
export function addressFor(
  publicUrl: string,
  addresses: LocationAddresses | undefined,
  locationId: string,
): string {
  return addresses?.get(locationId.toLowerCase()) ?? publicUrl;
}
