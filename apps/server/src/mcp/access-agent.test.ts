import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../test/app.js';
import { type TestDb, testDb } from '../../test/db.js';
import { call, type Person, peopleApp, person } from '../../test/people.js';
import { createLocation, type Json, type Loc, ok } from '../../test/things.js';
import { ACCESS_TOKEN_HEADER, accessAgent, type CfAccessConfig } from '../auth/cf-access.js';

// An AI agent at `/mcp` behind Cloudflare Access (auth/cf-access.ts accessAgent()): its service
// token stands for the personal token it is paired with, there and nowhere else.

const CONFIG: CfAccessConfig = { teamUrl: 'https://team.example.com', audience: 'aud' };
const agents = new Map<string, string>();

let db: TestDb;
let t: TestApp;
let owner: Person;
let home: Loc;
let sign: (claims: Record<string, unknown>, audience?: string) => Promise<string>;
const ids: Record<string, string> = {};

async function pair(client: string, scope: 'read' | 'write') {
  const res = await call(t, '/api/v1/tokens', {
    as: owner,
    body: { name: client, scope, locationIds: [home.id] },
  });
  const made = ok(res, 201) as unknown as { token: Json; secret: string };
  agents.set(client, made.secret);
  ids[client] = made.token.id as string;
}

beforeAll(async () => {
  db = await testDb();
  await db.reset();
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: 'RS256' }] });
  sign = (claims, audience = CONFIG.audience) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(CONFIG.teamUrl)
      .setAudience(audience)
      .setExpirationTime('1h')
      .sign(privateKey);
  t = await peopleApp(db, {
    publicUrl: 'https://kept.example',
    accessAgent: accessAgent({ agents, config: CONFIG, keys }),
  });
  owner = await person(t, db, 'owner');
  home = await createLocation(t, db, owner, 'complete');
  await pair('reader.access', 'read');
  await pair('writer.access', 'write');
});

const rpc = (headers: Record<string, string>, method: string) =>
  t.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      host: 'kept.example',
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    payload: { jsonrpc: '2.0', id: 1, method, params: {} },
  });

const service = async (client: string) => ({
  [ACCESS_TOKEN_HEADER]: await sign({ common_name: client, sub: '' }),
});

async function toolsOf(headers: Record<string, string>): Promise<string[]> {
  const res = await rpc(headers, 'tools/list');
  expect(res.statusCode, res.body).toBe(200);
  // An answer comes back as one server-sent event.
  const data = res.body.match(/^data: (.*)$/m)?.[1] ?? res.body;
  return JSON.parse(data).result.tools.map((x: { name: string }) => x.name);
}

describe('/mcp for an agent behind Cloudflare Access', () => {
  it('acts as the personal token its service token is paired with', async () => {
    const read = await toolsOf(await service('reader.access'));
    expect(read).toContain('search_things');
    expect(read).not.toContain('add_thing');
    expect(await toolsOf(await service('writer.access'))).toContain('add_thing');
  });

  it('refuses a service token nobody paired, a person, a token for another application, and none', async () => {
    const refused = {
      unpaired: await service('other.access'),
      person: { [ACCESS_TOKEN_HEADER]: await sign({ email: 'someone@example.org' }) },
      'another application': {
        [ACCESS_TOKEN_HEADER]: await sign({ common_name: 'writer.access' }, 'other'),
      },
      garbage: { [ACCESS_TOKEN_HEADER]: 'nonsense' },
      none: {},
    };
    for (const [what, headers] of Object.entries(refused)) {
      expect((await rpc(headers, 'tools/list')).statusCode, what).toBe(401);
    }
  });

  it('lets a bearer the client sends decide, and opens nothing but /mcp', async () => {
    const headers = await service('writer.access');
    const wrong = await rpc({ ...headers, authorization: 'Bearer nonsense' }, 'tools/list');
    expect(wrong.statusCode).toBe(401);
    const reader = { ...headers, authorization: `Bearer ${agents.get('reader.access')}` };
    expect(await toolsOf(reader)).not.toContain('add_thing');
    for (const url of ['/api/v1/me', '/api/v1/locations']) {
      expect((await call(t, url, { headers })).statusCode, url).toBe(401);
    }
  });

  it('stops when the personal token is revoked', async () => {
    const res = await call(t, `/api/v1/tokens/${ids['writer.access']}`, {
      method: 'DELETE',
      as: owner,
    });
    expect(res.statusCode).toBe(204);
    expect((await rpc(await service('writer.access'), 'tools/list')).statusCode).toBe(401);
  });
});
