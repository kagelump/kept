import { z } from 'zod';
import type { KeptApp } from './app.js';

// The way back from a sign-in page in front of Kept (Cloudflare Access, or another proxy that
// signs people in). When that sign-in runs out, the service worker still opens the web app from
// its cache, so the browser never meets the proxy's page: every API call is redirected to another
// site, which fetch() can't follow, and the app would show the phone's saved copy as if there were
// no signal. The web app (lib/proxy-sign-in.ts) sends the browser here instead. It is an /api/
// address, which the service worker leaves alone, so the proxy answers it with its sign-in page;
// after that the request arrives, and goes back to the page the person was on.
//
// It reads and changes nothing, and only ever leads to Kept's own pages.

export const PROXY_RETURN_PATH = '/api/v1/proxy-return';

/** `next` as a path on this site, else the home page. Parsed first, so dot segments and the
 * characters a URL parser drops can't leave a `//host` or `/\host` behind. */
export function ownPath(next: string | undefined): string {
  if (!next?.startsWith('/')) return '/';
  const base = 'http://kept.invalid';
  if (!URL.canParse(next, base)) return '/';
  const url = new URL(next, base);
  const path = `${url.pathname}${url.search}${url.hash}`;
  return url.origin === base && /^\/(?![/\\])/.test(path) ? path : '/';
}

export async function proxyReturnRoutes(app: KeptApp): Promise<void> {
  app.get(
    PROXY_RETURN_PATH,
    {
      config: { auth: 'none' },
      schema: { hide: true, querystring: z.object({ next: z.string().max(4096).optional() }) },
    },
    async (req, reply) =>
      reply
        .header('cache-control', 'no-store')
        .code(302)
        .header('location', `${req.ingress?.prefix ?? ''}${ownPath(req.query.next)}`)
        .send(),
  );
}
