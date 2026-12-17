import type { IncomingHttpHeaders } from 'node:http';
import type { BetterAuthPlugin } from 'better-auth';
import { createAuthEndpoint, isAPIError } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { createRemoteJWKSet, customFetch, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';
import { audited } from '../audit/audited.js';
import type { Env } from '../config/env.js';
import type { Pools } from '../db/pools.js';
import { withSystem } from '../db/scope.js';
import type { JobQueue } from '../jobs/queue.js';
import { setupNeeded } from '../setup/setup-code.js';
import type { Auth } from './auth.js';
import { isUndeliverableEmail } from './emails.js';

// Sign-in through Cloudflare Access, for a household's Kept behind it: no second sign-in, and
// each person is themselves.
//
// Access asks people to sign in before a request reaches Kept, and adds a signed token
// (`Cf-Access-Jwt-Assertion`) naming the person to every request it lets through. With
// KEPT_CF_ACCESS_TEAM_URL and KEPT_CF_ACCESS_AUD set, a browser that has no Kept session and
// carries a valid token is signed in to the account with that email address.
//
// - Kept checks the token itself: signature (the team's published keys), issuer, audience and
//   expiry. A request that reached Kept some other way has no token and meets the usual sign-in
//   page, so the setting never opens Kept to the network.
// - **Access's policy is the guest list.** Someone with no account gets one, as an admin of every
//   shared location there is at that moment (an admin, since a location has one owner; never
//   anyone's Personal location). They are not made an instance admin. An account that exists is
//   only signed in: what was changed or taken away in Kept stays so.
// - The token must name a person (`email`). An Access service token's carries `common_name`
//   instead: a program gets no browser session. It uses a personal token or OAuth (tokens/, oauth/),
//   or at `/mcp` the personal token KEPT_CF_ACCESS_AGENTS pairs it with (accessAgent()).
// - Kept follows Access: a browser signed in to Kept as someone else is switched to the person
//   Access names, and the other session ends. So a shared browser is never the wrong person.
// - The result is an ordinary session: the same cookie, lifetime, sign-out, ban check and
//   two-factor gate as any other.
// - Only routes with `config.signInVisitor` do this (GET /api/v1/me, the web app's first
//   signed-in request), so nothing else that happens to carry a token starts a session.

export const ACCESS_TOKEN_HEADER = 'cf-access-jwt-assertion';

export type CfAccessConfig = {
  /** `https://<team>.cloudflareaccess.com`, which is also the token's issuer. */
  teamUrl: string;
  /** The Access application's audience tag. */
  audience: string;
};

/** The settings, or null when they are unset. loadEnv() refused one without the other. */
export function cfAccessConfigOf(
  env: Pick<Env, 'KEPT_CF_ACCESS_TEAM_URL' | 'KEPT_CF_ACCESS_AUD'>,
): CfAccessConfig | null {
  const { KEPT_CF_ACCESS_TEAM_URL, KEPT_CF_ACCESS_AUD } = env;
  if (!KEPT_CF_ACCESS_TEAM_URL || !KEPT_CF_ACCESS_AUD) return null;
  return { teamUrl: KEPT_CF_ACCESS_TEAM_URL.replace(/\/+$/, ''), audience: KEPT_CF_ACCESS_AUD };
}

/** The team's signing keys, fetched on first use and kept; `fetch` is the SSRF guard's. */
export function accessKeys(teamUrl: string, fetcher: typeof fetch): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(`${teamUrl}/cdn-cgi/access/certs`), {
    [customFetch]: (url, init) => fetcher(url, init as RequestInit),
  });
}

async function verified(token: string, config: CfAccessConfig, keys: JWTVerifyGetKey) {
  const { payload } = await jwtVerify(token, keys, {
    algorithms: ['RS256'],
    issuer: config.teamUrl,
    audience: config.audience,
    requiredClaims: ['exp'],
  });
  return payload;
}

const Email = z.email();

/** The address of the person Access signed in, or null for a token that names none (a service
 * token's). Throws for a token that isn't valid, and when the keys can't be read. */
export async function accessPerson(
  token: string,
  config: CfAccessConfig,
  keys: JWTVerifyGetKey,
): Promise<string | null> {
  const payload = await verified(token, config, keys);
  if (payload.common_name) return null;
  const email = Email.safeParse(payload.email);
  // `.invalid` is managed accounts' own domain (D176).
  if (!email.success || isUndeliverableEmail(email.data)) return null;
  return email.data.toLowerCase();
}

/** What a newcomer's account needs from the rest of Kept. */
export type NewcomerDeps = {
  /** Whether accounts may be made yet: not before first-run setup has made the instance admin. */
  open: () => Promise<boolean>;
  /** Lets the new account into the household; again is harmless. */
  join: (userId: string) => Promise<void>;
};

export function newcomers(
  pools: Pick<Pools, 'system'>,
  jobs: Pick<JobQueue, 'send'> | null,
): NewcomerDeps {
  return {
    open: async () => !(await setupNeeded(pools.system)),
    join: (userId) =>
      withSystem(pools.system, async (tx, client) => {
        const { rows } = await client.query<{ id: string; location_id: string }>(
          `INSERT INTO public.memberships (location_id, user_id, role)
           SELECT l.id, $1, 'admin' FROM public.locations l
            WHERE l.kind <> 'personal' AND l.deleted_at IS NULL
           ON CONFLICT DO NOTHING
           RETURNING id, location_id`,
          [userId],
        );
        for (const { id, location_id: locationId } of rows) {
          await audited(tx, {
            locationId,
            actor: { type: 'user', id: userId },
            action: 'member.join',
            entity: { type: 'membership', id },
            after: { user_id: userId, role: 'admin', via: 'cloudflare_access' },
          });
          if (jobs) await jobs.send(client, 'notify-owner-new-member', { locationId, userId });
        }
      }),
  };
}

/** `cf-access-join:<address>` in auth.verification: an account being made here, not let in yet. */
const JOINING_PREFIX = 'cf-access-join';
const JOINING_MS = 24 * 60 * 60 * 1000;

const SignInInput = z.object({
  email: z.email(),
  /** The account the browser is signed in to already: nothing to do when it is the right one. */
  currentUserId: z.string().nullable(),
});

/** Signs a verified address in, making its account first when there is none. No path, so Better
 * Auth never serves it over HTTP: only `auth.api` reaches it. The admin plugin's hook still
 * refuses a disabled account. */
export function cfAccessPlugin(deps: NewcomerDeps): BetterAuthPlugin {
  return {
    id: 'kept-cf-access',
    endpoints: {
      signInCfAccess: createAuthEndpoint(
        { method: 'POST', requireHeaders: true, body: SignInInput },
        async (ctx) => {
          const { email, currentUserId } = ctx.body;
          const { internalAdapter } = ctx.context;
          const find = async () => (await internalAdapter.findUserByEmail(email))?.user ?? null;
          // Noted before the account is made and forgotten once it is let in, so a first sign-in
          // that stopped half-way (or two at once) is finished by the next, and nobody else's is.
          const joining = `${JOINING_PREFIX}:${email}`;
          let user = await find();
          let created = false;
          if (!user) {
            if (!(await deps.open())) return ctx.json({ userId: null, created });
            await internalAdapter.createVerificationValue({
              identifier: joining,
              value: email,
              expiresAt: new Date(Date.now() + JOINING_MS),
            });
            try {
              user = await internalAdapter.createUser(
                { email, name: email.split('@')[0] || email, emailVerified: true },
                { method: 'admin' },
              );
              created = true;
            } catch (err) {
              // Two first requests at once: the other one made it.
              user = await find();
              if (!user) throw err;
            }
          }
          if (user.id === currentUserId) return ctx.json({ userId: user.id, created });
          if (await internalAdapter.findVerificationValue(joining)) {
            await deps.join(user.id);
            await internalAdapter.deleteVerificationByIdentifier(joining);
          }
          const session = await internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ userId: user.id, created });
        },
      ),
    },
  };
}

const SignInAnswer = z.object({ userId: z.string().nullable(), created: z.boolean() });

/** Signs a visitor in from their request's headers: the new session's Set-Cookie headers, or null
 * when the request doesn't qualify or `current`, the session it came with, is that person's
 * already. Another person's is ended. Never throws. */
export type VisitorSignIn = (
  headers: Headers,
  current: { userId: string; sessionId: string } | null,
) => Promise<Headers | null>;

export type VisitorSignInOptions = {
  auth: Auth;
  pools: Pick<Pools, 'auth'>;
  config: CfAccessConfig;
  keys: JWTVerifyGetKey;
  log?: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void };
};

export function visitorSignIn(opts: VisitorSignInOptions): VisitorSignIn {
  // Only there with createAuth's `cfAccess`, so it isn't in Auth's type.
  const api = opts.auth.api as unknown as {
    signInCfAccess: (input: {
      headers: Headers;
      body: z.infer<typeof SignInInput>;
      returnHeaders: true;
    }) => Promise<{ headers: Headers; response: unknown }>;
  };
  return async (headers, current) => {
    const token = headers.get(ACCESS_TOKEN_HEADER);
    if (!token) return null;
    try {
      const email = await accessPerson(token, opts.config, opts.keys);
      if (!email) {
        opts.log?.warn({}, 'Cloudflare Access sign-in refused: the token names no person');
        return null;
      }
      // Without the cookie: whoever it belongs to has no say in this sign-in.
      const anonymous = new Headers(headers);
      anonymous.delete('cookie');
      const result = await api.signInCfAccess({
        headers: anonymous,
        body: { email, currentUserId: current?.userId ?? null },
        returnHeaders: true,
      });
      const { userId, created } = SignInAnswer.parse(result.response);
      if (!userId) {
        opts.log?.warn({}, 'Cloudflare Access sign-in refused: set up Kept first');
        return null;
      }
      if (userId === current?.userId) return null;
      if (current) {
        await opts.pools.auth.query('DELETE FROM auth.session WHERE id = $1', [current.sessionId]);
      }
      opts.log?.info({ userId, created }, 'signed in through Cloudflare Access');
      return result.headers;
    } catch (err) {
      // A token that isn't valid, Access's keys out of reach, a disabled account: the usual sign-in
      // page. Only the reason is logged; jose's errors carry the token's claims.
      const { code, message } = err as { code?: unknown; message?: unknown };
      const reason = isAPIError(err) ? err.body?.code : (code ?? message);
      opts.log?.warn({ reason }, 'Cloudflare Access sign-in failed');
      return null;
    }
  };
}

/** The personal token an agent's request stands for, or null: no valid Access token, a person's,
 * or a service token nobody paired. Never throws. */
export type AccessAgent = (headers: IncomingHttpHeaders) => Promise<string | null>;

/**
 * AI agents at `/mcp` behind Access (KEPT_CF_ACCESS_AGENTS): the agent sends its Access service
 * token, and Kept treats the request as if it carried the paired personal token. That token is an
 * ordinary one from Settings → Connections, so its scope, its locations, its name in the history
 * and revoking it all work as they do for any other.
 */
export function accessAgent(opts: {
  agents: ReadonlyMap<string, string>;
  config: CfAccessConfig;
  keys: JWTVerifyGetKey;
  log?: VisitorSignInOptions['log'];
}): AccessAgent {
  return async (headers) => {
    const token = headers[ACCESS_TOKEN_HEADER];
    if (typeof token !== 'string') return null;
    try {
      const { common_name: client } = await verified(token, opts.config, opts.keys);
      if (typeof client !== 'string') return null;
      const paired = opts.agents.get(client) ?? null;
      if (!paired) opts.log?.warn({ client }, 'Cloudflare Access agent refused: not in the list');
      return paired;
    } catch (err) {
      const { code, message } = err as { code?: unknown; message?: unknown };
      opts.log?.warn({ reason: code ?? message }, 'Cloudflare Access agent refused');
      return null;
    }
  };
}
