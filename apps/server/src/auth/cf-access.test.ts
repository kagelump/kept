import type { OutgoingHttpHeaders } from 'node:http';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cookieHeader,
  enrolTotp,
  PUBLIC_URL,
  requestHeaders,
  signUp,
  testAuth,
} from '../../test/auth.js';
import { type TestDb, testDb } from '../../test/db.js';
import { ownerTx } from '../../test/tenancy.js';
import { accountEnsurer, ensureAccount } from '../accounts/ensure-account.js';
import { buildApp, type KeptApp } from '../http/app.js';
import type { JobQueue } from '../jobs/queue.js';
import { AUTH_BASE_PATH } from './auth.js';
import {
  ACCESS_TOKEN_HEADER,
  accessKeys,
  type CfAccessConfig,
  newcomers,
  visitorSignIn,
} from './cf-access.js';

// Sign-in through Cloudflare Access (auth/cf-access.ts) over the real app: who a Cloudflare Access token signs
// in, where, and everything that must not be signed in. The keys are made here; Access's own are
// only ever read from its public address.

const CONFIG: CfAccessConfig = {
  teamUrl: 'https://team.example.com',
  audience: 'app-audience',
};
const PERSON = { email: 'owner@example.org' };
const NEWCOMER = { email: 'Sam.Newcomer@Example.org' };

let db: TestDb;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let other: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: ReturnType<typeof createLocalJWKSet>;
let auth: ReturnType<typeof testAuth>;
let app: KeptApp;
let off: KeptApp;
let sent: { name: string; data: unknown }[];
const jobs = {
  send: async (_client: unknown, name: string, data: unknown) => {
    sent.push({ name, data });
  },
} as unknown as JobQueue;

beforeAll(async () => {
  db = await testDb();
  keys = await generateKeyPair('RS256');
  other = await generateKeyPair('RS256');
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), alg: 'RS256' }] });
});

beforeEach(async () => {
  await app?.close();
  await off?.close();
  await db.reset();
  sent = [];
  const accounts = accountEnsurer(db.pools);
  auth = testAuth(db, {
    cfAccess: newcomers(db.pools, jobs),
    rateLimitEnabled: false,
    onUserCreated: accounts.onUserCreated,
  });
  const base = { env: { KEPT_PUBLIC_URL: PUBLIC_URL }, pools: db.pools, onScope: accounts.onScope };
  app = await buildApp({
    ...base,
    auth,
    signInVisitor: visitorSignIn({ auth, pools: db.pools, config: CONFIG, keys: jwks }),
  });
  off = await buildApp({ ...base, auth: testAuth(db, { rateLimitEnabled: false }) });
});

afterAll(async () => {
  await app?.close();
  await off?.close();
});

type TokenOptions = {
  issuer?: string;
  audience?: string;
  expires?: string | number | null;
  key?: CryptoKey;
};

function accessToken(claims: Record<string, unknown>, o: TokenOptions = {}): Promise<string> {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer(o.issuer ?? CONFIG.teamUrl)
    .setAudience(o.audience ?? CONFIG.audience)
    .setIssuedAt();
  if (o.expires !== null) jwt.setExpirationTime(o.expires ?? '1h');
  return jwt.sign(o.key ?? keys.privateKey);
}

/** The cookies the browser holds after `reply`. */
function cookiesAfter(reply: { headers: OutgoingHttpHeaders }, before = ''): string {
  const headers = new Headers();
  for (const line of [reply.headers['set-cookie'] ?? []].flat()) headers.append('set-cookie', line);
  return cookieHeader(headers, before);
}

const get = (to: KeptApp, url: string, headers: Record<string, string> = {}) =>
  to.inject({ method: 'GET', url, headers });

async function sessions(): Promise<number> {
  const { rows } = await db.pools.auth.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM auth.session',
  );
  return rows[0]?.n ?? 0;
}

/** A server that is set up: PERSON owns a home and is the instance admin. */
async function household() {
  const { userId: owner, cookie } = await signUp(auth, PERSON.email);
  const { personalLocationId } = await ensureAccount(db.pools, owner);
  await ownerTx(db, (c) =>
    c.query('INSERT INTO public.instance_admins (user_id) VALUES ($1)', [owner]),
  );
  const made = await app.inject({
    method: 'POST',
    url: '/api/v1/locations',
    headers: { cookie, origin: PUBLIC_URL },
    payload: {
      name: 'Home',
      kind: 'home',
      timezone: 'Asia/Tokyo',
      currency: 'USD',
      preset: 'essentials',
    },
  });
  expect(made.statusCode, made.body).toBe(201);
  return { owner, cookie, home: made.json().id as string, ownersPersonal: personalLocationId };
}

describe('sign-in through Cloudflare Access', () => {
  it('signs a person in to the account with their address, with an ordinary session', async () => {
    const { userId } = await signUp(auth, PERSON.email);
    const before = await sessions();
    const first = await get(app, '/api/v1/me', {
      [ACCESS_TOKEN_HEADER]: await accessToken(PERSON),
      'user-agent': 'a-browser',
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().user).toMatchObject({ id: userId, email: PERSON.email });
    expect(String(first.headers['set-cookie'])).toMatch(/HttpOnly/i);
    expect(await sessions()).toBe(before + 1);
    const { rows } = await db.pools.auth.query<{ user_agent: string; ip_address: string }>(
      'SELECT user_agent, ip_address FROM auth.session ORDER BY created_at DESC LIMIT 1',
    );
    expect(rows[0]).toMatchObject({ user_agent: 'a-browser' });
    expect(rows[0]?.ip_address).not.toBe('');

    // The cookie carries on alone, on any route, and starts no second session.
    const cookie = cookiesAfter(first);
    expect((await get(app, '/api/v1/locations', { cookie })).statusCode).toBe(200);
    const again = await get(app, '/api/v1/me', {
      cookie,
      [ACCESS_TOKEN_HEADER]: await accessToken(PERSON),
    });
    expect(again.statusCode).toBe(200);
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(await sessions()).toBe(before + 1);
  });

  it('replaces a stale cookie', async () => {
    const { cookie: stale } = await signUp(auth, PERSON.email);
    await db.pools.auth.query('DELETE FROM auth.session');
    const reply = await get(app, '/api/v1/me', {
      cookie: stale,
      [ACCESS_TOKEN_HEADER]: await accessToken(PERSON),
    });
    expect(reply.statusCode).toBe(200);
    const cookie = cookiesAfter(reply, stale);
    expect(cookie).not.toBe(stale);
    expect((await get(app, '/api/v1/me', { cookie })).statusCode).toBe(200);
  });

  it('refuses every token that does not prove a person, and no token at all', async () => {
    await signUp(auth, PERSON.email);
    const before = await sessions();
    const unsigned = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(
      JSON.stringify({ ...PERSON, iss: CONFIG.teamUrl, aud: CONFIG.audience, exp: 4102444800 }),
    ).toString('base64url')}.`;
    const tokens: Record<string, string | null> = {
      none: null,
      garbage: 'not-a-token',
      unsigned,
      'another key': await accessToken(PERSON, { key: other.privateKey }),
      'another team': await accessToken(PERSON, { issuer: 'https://other.example.com' }),
      'another application': await accessToken(PERSON, { audience: 'other' }),
      expired: await accessToken(PERSON, { expires: Math.floor(Date.now() / 1000) - 60 }),
      'no expiry': await accessToken(PERSON, { expires: null }),
      'a service token': await accessToken({ common_name: 'id.access', sub: '' }),
      'a service token with an email': await accessToken({ common_name: 'id.access', ...PERSON }),
      'an empty email': await accessToken({ email: '' }),
    };
    for (const [what, token] of Object.entries(tokens)) {
      const reply = await get(app, '/api/v1/me', token ? { [ACCESS_TOKEN_HEADER]: token } : {});
      expect(reply.statusCode, what).toBe(401);
      expect(reply.headers['set-cookie'], what).toBeUndefined();
    }
    expect(await sessions()).toBe(before);
  });

  it('signs in on /me only, and never for a request with a personal token', async () => {
    await signUp(auth, PERSON.email);
    const before = await sessions();
    const token = await accessToken(PERSON);
    const elsewhere = await get(app, '/api/v1/locations', { [ACCESS_TOKEN_HEADER]: token });
    expect(elsewhere.statusCode).toBe(401);
    expect(elsewhere.headers['set-cookie']).toBeUndefined();
    const bearer = await get(app, '/api/v1/me', {
      [ACCESS_TOKEN_HEADER]: token,
      authorization: `Bearer kpt_${'A'.repeat(40)}`,
    });
    expect(bearer.statusCode).toBe(401);
    expect(bearer.headers['set-cookie']).toBeUndefined();
    expect(await sessions()).toBe(before);
  });

  it('does nothing while it is off', async () => {
    await signUp(auth, PERSON.email);
    const before = await sessions();
    const reply = await get(off, '/api/v1/me', {
      [ACCESS_TOKEN_HEADER]: await accessToken(PERSON),
    });
    expect(reply.statusCode).toBe(401);
    expect(await sessions()).toBe(before);
  });

  it('leaves the sign-in page to a disabled account', async () => {
    const { userId } = await signUp(auth, PERSON.email);
    await db.pools.auth.query('UPDATE auth."user" SET banned = true WHERE id = $1', [userId]);
    const before = await sessions();
    const reply = await get(app, '/api/v1/me', {
      [ACCESS_TOKEN_HEADER]: await accessToken(PERSON),
    });
    expect(reply.statusCode).toBe(401);
    expect(await sessions()).toBe(before);
  });

  it('makes a newcomer an account in every shared location, once', async () => {
    const { owner, home, ownersPersonal } = await household();
    const headers = {
      [ACCESS_TOKEN_HEADER]: await accessToken(NEWCOMER),
      'accept-language': 'fr-FR',
      'x-kept-timezone': 'Europe/Paris',
    };
    const first = await get(app, '/api/v1/me', headers);
    expect(first.statusCode).toBe(200);
    const me = first.json();
    expect(me.user).toMatchObject({
      email: 'sam.newcomer@example.org',
      displayName: 'sam.newcomer',
      instanceAdmin: false,
    });
    expect(me.user.id).not.toBe(owner);
    expect(me.profile).toMatchObject({ timezone: 'Europe/Paris', locale: 'fr-FR' });

    const { rows } = await db.pools.system.query<{ location_id: string; role: string }>(
      'SELECT location_id, role FROM public.memberships WHERE user_id = $1',
      [me.user.id],
    );
    expect(rows).toHaveLength(2); // the home, and their own Personal
    expect(rows).toContainEqual({ location_id: home, role: 'admin' });
    expect(rows).toContainEqual({ location_id: me.personalLocationId, role: 'owner' });
    expect(rows.map((r) => r.location_id)).not.toContain(ownersPersonal);
    const audit = await db.pools.system.query<{ location_id: string; actor_id: string }>(
      "SELECT location_id, actor_id FROM public.audit_events WHERE action = 'member.join'",
    );
    expect(audit.rows).toEqual([{ location_id: home, actor_id: me.user.id }]);
    expect(sent).toEqual([
      { name: 'notify-owner-new-member', data: { locationId: home, userId: me.user.id } },
    ]);

    // Taken out of the home in Kept, they stay out: only the first sign-in lets them in.
    await db.pools.system.query(
      'DELETE FROM public.memberships WHERE user_id = $1 AND location_id = $2',
      [me.user.id, home],
    );
    const again = await get(app, '/api/v1/me', headers);
    expect(again.json().user.id).toBe(me.user.id);
    const left = await db.pools.system.query(
      'SELECT 1 FROM public.memberships WHERE user_id = $1 AND location_id = $2',
      [me.user.id, home],
    );
    expect(left.rowCount).toBe(0);
  });

  it('makes one account from two first requests at once', async () => {
    await household();
    const headers = { [ACCESS_TOKEN_HEADER]: await accessToken(NEWCOMER) };
    const both = await Promise.all([
      get(app, '/api/v1/me', headers),
      get(app, '/api/v1/me', headers),
    ]);
    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(both[0]?.json().user.id).toBe(both[1]?.json().user.id);
  });

  it('makes no account before first-run setup, and finishes one that stopped half-way', async () => {
    const users = async () =>
      (
        await db.pools.auth.query('SELECT 1 FROM auth."user" WHERE email ILIKE $1', [
          NEWCOMER.email,
        ])
      ).rowCount;
    const headers = { [ACCESS_TOKEN_HEADER]: await accessToken(NEWCOMER) };
    expect((await get(app, '/api/v1/me', headers)).statusCode).toBe(401);
    expect(await users()).toBe(0);
    const { home } = await household();
    const send = jobs.send;
    jobs.send = async () => {
      throw new Error('no queue');
    };
    const failed = await get(app, '/api/v1/me', headers);
    jobs.send = send;
    expect(failed.statusCode).toBe(401);
    expect(failed.headers['set-cookie']).toBeUndefined();
    const reply = await get(app, '/api/v1/me', headers);
    expect(reply.statusCode).toBe(200);
    const { rowCount } = await db.pools.system.query(
      'SELECT 1 FROM public.memberships WHERE user_id = $1 AND location_id = $2',
      [reply.json().user.id, home],
    );
    expect(rowCount).toBe(1);
  });

  it('follows Access when the browser is signed in to Kept as someone else', async () => {
    const { cookie: others } = await household();
    const { userId } = await signUp(auth, 'second@example.org');
    const before = await sessions();
    const reply = await get(app, '/api/v1/me', {
      cookie: others,
      [ACCESS_TOKEN_HEADER]: await accessToken({ email: 'second@example.org' }),
    });
    expect(reply.json().user.id).toBe(userId);
    expect(await sessions()).toBe(before); // one ended, one started
    expect((await get(app, '/api/v1/me', { cookie: others })).statusCode).toBe(401);
    // A token that proves nothing changes nothing.
    const mine = cookiesAfter(reply);
    const kept = await get(app, '/api/v1/me', { cookie: mine, [ACCESS_TOKEN_HEADER]: 'nonsense' });
    expect(kept.json().user.id).toBe(userId);
  });

  it('still asks for the second factor of an account that has one', async () => {
    await enrolTotp(auth, await signUp(auth, PERSON.email));
    const token = await accessToken(PERSON);
    const first = await get(app, '/api/v1/me', { [ACCESS_TOKEN_HEADER]: token });
    expect(first.statusCode).toBe(403);
    expect(first.json().code).toBe('mfa_required');
    const before = await sessions();
    const cookie = cookiesAfter(first);
    const again = await get(app, '/api/v1/me', { [ACCESS_TOKEN_HEADER]: token, cookie });
    expect(again.statusCode).toBe(403);
    expect(await sessions()).toBe(before);
  });

  it('has no address of its own', async () => {
    await signUp(auth, PERSON.email);
    const before = await sessions();
    for (const path of ['/sign-in-cf-access', '/signInCfAccess', '/', '/undefined']) {
      const res = await auth.handler(
        new Request(`${PUBLIC_URL}${AUTH_BASE_PATH}${path}`, {
          method: 'POST',
          headers: requestHeaders(),
        }),
      );
      expect(res.status, path).toBe(404);
    }
    expect(await sessions()).toBe(before);
  });

  it("answers the sign-in page while Access's keys can't be read", async () => {
    await signUp(auth, PERSON.email);
    const asked: string[] = [];
    const down = accessKeys(CONFIG.teamUrl, async (url) => {
      asked.push(String(url));
      throw new TypeError('fetch failed');
    });
    const signIn = visitorSignIn({ auth, pools: db.pools, config: CONFIG, keys: down });
    const headers = new Headers({ [ACCESS_TOKEN_HEADER]: await accessToken(PERSON) });
    expect(await signIn(headers, null)).toBeNull();
    expect(asked).toEqual([`${CONFIG.teamUrl}/cdn-cgi/access/certs`]);
  });
});
