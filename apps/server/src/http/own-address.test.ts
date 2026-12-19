import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { newId } from '@kept/shared';
import { renderSVG } from 'uqr';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../test/app.js';
import { type TestDb, testDb } from '../../test/db.js';
import { type TestFiles, testFiles } from '../../test/files.js';
import { call, type Person, peopleApp, person, type RecordedJob } from '../../test/people.js';
import {
  createLocation,
  createThing,
  type Json,
  type Loc,
  ok,
  own,
  place,
} from '../../test/things.js';
import { withScope } from '../db/scope.js';
import { incidentJobs } from '../incidents/jobs.js';
import type { InsuranceOptions } from '../incidents/report.js';
import { runJob } from '../jobs/boss.js';
import type { SystemJobDeps } from '../jobs/system.js';
import type { ReportOptions } from '../reports/gather.js';
import { prepareInsurance, prepareInventoryReport, renderPrepared } from '../reports/service.js';
import { loadWebBundle } from './web.js';

// KEPT_LOCATION_ADDRESSES through the front door: the Garage has an address of its own and Home has
// none, in one Kept. Each link about the Garage starts with its address, Home's stay on the main one,
// and a page of the Garage's opened on the main address goes to its own.

const MAIN = 'https://kept.example.test';
const GARAGE = 'https://garage.example.test';

let db: TestDb;
let t: TestApp;
let files: TestFiles;
let dir: string;
let bruce: Person; // owner of both
let eve: Person; // sees neither
let home: Loc;
let garage: Loc;
let drill: Json & { shortCode: string };
let kettle: Json & { shortCode: string };
const sent: RecordedJob[] = [];
// As loadEnv leaves it. The Garage's entry is added once it exists.
const addresses = new Map<string, string>([[newId(), GARAGE]]);

beforeAll(async () => {
  db = await testDb();
  await db.reset();
  files = await testFiles();
  dir = await mkdtemp(path.join(tmpdir(), 'kept-own-address-'));
  await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>the app</title>');
  t = await peopleApp(db, {
    publicUrl: MAIN,
    extraAddresses: [GARAGE],
    locationAddresses: addresses,
    web: await loadWebBundle(dir),
    files,
    sent,
  });
  bruce = await person(t, db, 'bruce');
  eve = await person(t, db, 'eve');
  home = await createLocation(t, db, bruce, 'complete', 'Home');
  garage = await createLocation(t, db, bruce, 'complete', 'Garage');
  addresses.set(garage.id, GARAGE);
  drill = (await createThing(t, bruce, garage, { name: 'Drill' })) as typeof drill;
  kettle = (await createThing(t, bruce, home, { name: 'Kettle' })) as typeof kettle;
});

afterAll(async () => {
  await t.app.close();
  await files.cleanup();
  await rm(dir, { recursive: true, force: true });
});

describe('the links Kept writes', () => {
  it('a location says its own address, and one without says nothing', async () => {
    const list = ok(await call(t, '/api/v1/locations', { as: bruce })).locations as Json[];
    expect(list.find((l) => l.id === garage.id)?.ownAddress).toBe(GARAGE);
    expect(list.find((l) => l.id === home.id)).not.toHaveProperty('ownAddress');
    expect(ok(await call(t, `/api/v1/locations/${garage.id}`, { as: bruce })).ownAddress).toBe(
      GARAGE,
    );
    const renamed = await call(t, `/api/v1/locations/${garage.id}`, {
      as: bruce,
      method: 'PATCH',
      body: { name: 'The garage' },
      headers: {
        'if-match': `"${(list.find((l) => l.id === garage.id) as Json).rowVersion}"`,
      },
    });
    expect(ok(renamed).ownAddress).toBe(GARAGE);
  });

  it('a label’s code opens on its location’s address, in a preview, a batch and the list', async () => {
    for (const [loc, thing, base] of [
      [garage, drill, GARAGE],
      [home, kettle, MAIN],
    ] as const) {
      const body = {
        locationId: loc.id,
        kind: 'things',
        thingIds: [thing.id],
        stock: 'a4_24_70x37',
      };
      const url = `${base}/l/${thing.shortCode}`;
      const preview = ok(
        await call(t, '/api/v1/labels/batches', { as: bruce, body: { ...body, dryRun: true } }),
      );
      expect(preview.labels).toEqual([expect.objectContaining({ url })]);
      const made = ok(await call(t, '/api/v1/labels/batches', { as: bruce, body }), 201);
      expect((made.batch as Json).labels).toEqual([expect.objectContaining({ url })]);
      const printed = ok(
        await call(t, `/api/v1/labels/batches/${(made.batch as Json).id}/printed`, {
          as: bruce,
          body: {},
        }),
      );
      expect(printed.labels).toEqual([expect.objectContaining({ url })]);
    }
    // One list across both houses: each label its own house's address.
    const list = ok(await call(t, '/api/v1/labels/batches', { as: bruce }));
    const urls = (list.items as { labels: { url: string }[] }[]).flatMap((b) =>
      b.labels.map((l) => l.url),
    );
    expect(urls.sort()).toEqual(
      [`${GARAGE}/l/${drill.shortCode}`, `${MAIN}/l/${kettle.shortCode}`].sort(),
    );
  });

  it('a share link is on its location’s address', async () => {
    const share = async (loc: Loc, thingId: string) =>
      ok(
        await call(t, `/api/v1/locations/${loc.id}/share-links`, { as: bruce, body: { thingId } }),
        201,
      ).url as string;
    expect(new URL(await share(garage, drill.id)).origin).toBe(GARAGE);
    expect(new URL(await share(home, kettle.id)).origin).toBe(MAIN);
  });

  it('a calendar event opens there, in a feed and with a uid that stay on the main one', async () => {
    for (const [loc, name] of [
      [garage, 'Extinguisher'],
      [home, 'Smoke alarm'],
    ] as const) {
      await own(
        db,
        `INSERT INTO public.things (id, location_id, place_id, name, expires_on)
         VALUES ($1, $2, $3, $4, current_date + 20)`,
        [newId(), loc.id, await place(db, loc, name), name],
      );
    }
    const feed = ok(await call(t, '/api/v1/me/calendar-feeds', { as: bruce, method: 'POST' }), 201);
    expect(new URL(feed.url as string).origin).toBe(MAIN);
    const ics = await t.app.inject({ method: 'GET', url: new URL(feed.url as string).pathname });
    const events = ics.body.replace(/\r\n /g, '').split('BEGIN:VEVENT').slice(1);
    const event = (name: string) => events.find((e) => e.includes(name)) ?? '';
    expect(event('Extinguisher')).toContain(`URL:${GARAGE}/t/`);
    expect(event('Smoke alarm')).toContain(`URL:${MAIN}/t/`);
    for (const e of events) expect(e).toMatch(/UID:\S+@kept\.example\.test\r\n/);
  });

  it('a report across both houses prints each QR code with its own address', async () => {
    const options: ReportOptions = {
      filters: {
        placeIds: [],
        typeIds: [],
        tagIds: [],
        includeEnded: false,
        includeTrashed: false,
      },
      locale: 'en',
      digits: 'western',
      include: { photos: false, qr: true, money: false },
    };
    const scope = { userId: bruce.userId, mfa: false };
    const prepared = await withScope(db.pools.app, scope, (tx, c) =>
      prepareInventoryReport(
        tx,
        c,
        scope,
        {
          locationIds: [home.id, garage.id],
          scope: { accountId: home.accountId },
          options,
        },
        { publicUrl: MAIN, now: () => new Date() },
      ),
    );
    const out = await mkdtemp(path.join(dir, 'report-'));
    await renderPrepared(files, out, prepared, {
      publicUrl: MAIN,
      locationAddresses: addresses,
      log: { info: () => {}, error: () => {} },
    });
    const qr = (id: string) => readFile(path.join(out, 'qr', `${id}.svg`), 'utf8');
    const code = (url: string) => renderSVG(url, { ecc: 'M', border: 1 });
    expect(await qr(drill.id)).toBe(code(`${GARAGE}/l/${drill.shortCode}`));
    expect(await qr(kettle.id)).toBe(code(`${MAIN}/l/${kettle.shortCode}`));
  });

  it('an insurance report links its things there, and its claim pack is downloaded there', async () => {
    const scope = { userId: bruce.userId, mfa: false };
    const options = {
      kind: 'insurance',
      locationId: garage.id,
      incidentId: null,
      thingIds: [drill.id],
      asOf: '2026-12-01',
      reportCurrency: null,
      include: { photos: false },
      locale: 'en',
      digits: 'western',
      region: null,
    } as InsuranceOptions;
    const prepared = await withScope(db.pools.app, scope, (tx, c) =>
      prepareInsurance(tx, c, scope, options, {
        publicUrl: MAIN,
        locationAddresses: addresses,
        now: () => new Date(),
      }),
    );
    const view = JSON.stringify(prepared.view({ withPhoto: new Set(), withQr: new Set() }));
    expect(view).toContain(`${GARAGE}/t/${drill.id}`);
    expect(view).not.toContain(`${MAIN}/t/`);

    const { id } = ok(
      await call(t, '/api/v1/claim-packs', {
        as: bruce,
        body: { scope: { locationId: garage.id, thingIds: [drill.id] }, acknowledged: true },
      }),
      202,
    );
    const job = incidentJobs({
      pools: db.pools,
      files,
      publicUrl: MAIN,
      locationAddresses: addresses,
      log: { info: () => {}, error: () => {} },
    } as unknown as SystemJobDeps).find((j) => j.name === 'claim-pack');
    if (!job) throw new Error('no claim-pack job');
    const data = sent.findLast((s) => s.name === 'claim-pack')?.data;
    await runJob(job, { ...scope, data }, db.pools);
    const link = ok(await call(t, `/api/v1/claim-packs/${id}/link`, { as: bruce, body: {} }));
    expect(link.url).toMatch(new RegExp(`^${GARAGE}/x/[A-Za-z0-9_-]{43}$`));
  });
});

describe('a page opened on another address', () => {
  const open = (url: string, as: Person | null, on = MAIN, headers: Record<string, string> = {}) =>
    call(t, url, { as, headers: { host: new URL(on).host, ...headers } });
  const isPage = (res: Awaited<ReturnType<typeof open>>) => {
    expect(res.statusCode, String(res.headers.location)).toBe(200);
    expect(res.body).toContain('the app');
  };
  let shelf: string;
  beforeEach(async () => {
    shelf ??= await place(db, garage, 'Shelf');
  });

  it('goes to its location’s own, with the same path and query', async () => {
    for (const url of [
      `/t/${drill.shortCode}`,
      `/t/${drill.shortCode.toLowerCase()}?tab=loans`,
      `/t/${drill.id}`,
      `/l/${drill.shortCode}`,
      `/p/${shelf}`,
      `/loc/${garage.id}`,
      `/loc/garage-${garage.id.slice(-8)}`,
    ]) {
      const res = await open(url, bruce);
      expect(res.statusCode, url).toBe(302);
      expect(res.headers.location).toBe(`${GARAGE}${url}`);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('stays where it is on its own address, and where its location has none', async () => {
    isPage(await open(`/t/${drill.shortCode}`, bruce, GARAGE));
    isPage(await open(`/t/${kettle.shortCode}`, bruce, MAIN));
    isPage(await open(`/t/${kettle.shortCode}`, bruce, GARAGE));
    isPage(await open(`/loc/${home.id}`, bruce, GARAGE));
  });

  it('says nothing about a code to anyone who can’t see it', async () => {
    isPage(await open(`/t/${drill.shortCode}`, null));
    isPage(await open(`/t/${drill.shortCode}`, eve));
    isPage(await open(`/loc/${garage.id}`, eve));
    isPage(await open('/t/000000', bruce));
    isPage(await open('/t/not-a-code', bruce));
  });

  it('takes no part in a name Kept wasn’t set up for', async () => {
    isPage(await open(`/t/${drill.shortCode}`, bruce, 'https://elsewhere.example'));
    isPage(await open(`/t/${drill.shortCode}`, bruce, MAIN, { host: 'kept.example.test:8443' }));
    isPage(await open(`/t/${drill.shortCode}`, bruce, MAIN, { host: '///' }));
  });

  it('never sends anyone off Kept, whatever the path', async () => {
    const res = await open(`/t/${drill.shortCode}?next=//evil.example`, bruce);
    expect(new URL(res.headers.location as string).origin).toBe(GARAGE);
  });
});

describe('with no KEPT_LOCATION_ADDRESSES', () => {
  it('every address opens every page', async () => {
    const plain = await peopleApp(db, {
      publicUrl: MAIN,
      extraAddresses: [GARAGE],
      web: await loadWebBundle(dir),
    });
    try {
      const res = await call(plain, `/t/${drill.shortCode}`, {
        as: bruce,
        headers: { host: new URL(MAIN).host },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await plain.app.close();
    }
  });
});
