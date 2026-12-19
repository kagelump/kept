import { isShortCode, normaliseInputCode } from '@kept/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { LocationAddresses } from '../config/location-addresses.js';
import type { Pools } from '../db/pools.js';
import { withScope } from '../db/scope.js';
import { spaFallback, type WebBundle } from './web.js';

// A page opened on another of Kept's addresses than its location's own (KEPT_LOCATION_ADDRESSES)
// goes to that one, with the same path and query: an old link, a label printed before the location
// had an address, or a code typed at the main address.
//
// - Only a page load of a thing, place, label or location. Moving around inside the web app stays
//   where it is, and so does everything under /api.
// - Only for someone signed in on the address they opened, who can see the thing: the answer would
//   otherwise say which location a code belongs to. Everyone else gets the page as before.
// - Only between addresses Kept is set up for. `Host` is the client's to write, so it decides
//   nothing but whether to send them on, and only ever to an address from the settings. A proxy that
//   replaces `Host` with another of Kept's addresses would send people round in circles, so it has
//   to pass it on (the docs' Staying on your network page).
// - Only to an address a location was given. One that wasn't given any opens everywhere.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type OwnAddressOptions = {
  pools: Pick<Pools, 'app'>;
  web: WebBundle;
  publicUrl: string;
  extraAddresses: readonly string[];
  locationAddresses: LocationAddresses;
};

type PageKind = 't' | 'p' | 'l' | 'loc';

/** The location the page at `/<kind>/<param>` is about, among those the caller can see. */
async function locationOf(
  client: pg.ClientBase,
  kind: PageKind,
  param: string,
): Promise<string | null> {
  const id = param.toLowerCase();
  const one = async (sql: string, value: string) => {
    const { rows } = await client.query<{ id: string }>(sql, [value]);
    return rows.length === 1 ? (rows[0] as { id: string }).id : null;
  };
  if (kind === 'loc') {
    if (UUID.test(id)) return one('SELECT id FROM public.locations WHERE id = $1', id);
    // `/loc/<name>-<the id's last 8 hex characters>` (apps/web/src/lib/address.ts).
    const tail = /-([0-9a-f]{8})$/.exec(id)?.[1];
    return tail
      ? one('SELECT id FROM public.locations WHERE right(id::text, 8) = $1 LIMIT 2', tail)
      : null;
  }
  if (kind !== 'l' && UUID.test(id)) {
    return one(
      `SELECT location_id AS id FROM public.${kind === 't' ? 'things' : 'places'} WHERE id = $1`,
      id,
    );
  }
  const code = normaliseInputCode(param);
  return isShortCode(code)
    ? one('SELECT location_id AS id FROM public.short_ids WHERE code = $1', code)
    : null;
}

export async function ownAddressRoutes(
  app: FastifyInstance,
  opts: OwnAddressOptions,
): Promise<void> {
  if (opts.locationAddresses.size === 0) return;
  const origins = [new URL(opts.publicUrl).origin, ...opts.extraAddresses];
  const byHost = new Map(origins.map((origin) => [new URL(origin).host, origin]));
  const { protocol } = new URL(opts.publicUrl);

  /** Which of Kept's addresses the page was opened on; null for any other name. */
  const openedOn = (req: FastifyRequest): string | null => {
    const url = `${protocol}//${req.headers.host ?? ''}`;
    // Parsed, so a default port and the letters' case don't matter.
    return URL.canParse(url) ? (byHost.get(new URL(url).host) ?? null) : null;
  };

  const ownAddressOf = async (
    req: FastifyRequest,
    kind: PageKind,
    param: string,
  ): Promise<string | null> => {
    const { scope } = req;
    const here = openedOn(req);
    // Under Home Assistant ingress the page is Home Assistant's, whatever the address.
    if (!scope || !here || req.ingress) return null;
    const locationId = await withScope(opts.pools.app, scope, (_tx, client) =>
      locationOf(client, kind, param),
    );
    const own = locationId ? opts.locationAddresses.get(locationId) : undefined;
    return own && own !== here ? own : null;
  };

  for (const kind of ['t', 'p', 'l', 'loc'] as const) {
    app.get<{ Params: { id: string } }>(
      `/${kind}/:id`,
      { config: { auth: 'optional' }, schema: { hide: true } },
      async (req, reply) => {
        const own = await ownAddressOf(req, kind, req.params.id).catch((err: unknown) => {
          // Never in the way of the page itself.
          req.log.error({ err }, 'a page’s own address was not read');
          return null;
        });
        if (own) {
          return reply
            .header('cache-control', 'no-store')
            .code(302)
            .header('location', `${own}${req.url}`)
            .send();
        }
        spaFallback(opts.web, req, reply);
        return reply;
      },
    );
  }
}
