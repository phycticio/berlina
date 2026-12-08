import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import sharp from 'sharp';
import { setPageFetcher } from './bookmarks.ts';
import { openDb, useDb } from './db.ts';
import { fetchPageInfo, isPublicAddress, parseHead, publicLookup, toIcon, type PageInfo } from './pageInfo.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession } from './sessions.ts';
import { createUser } from './users.ts';

process.env.BERLINA_AUTHELIA_USERS_FILE = join(mkdtempSync(join(tmpdir(), 'berlina-bm-')), 'users.yml');

// ---- pageInfo.ts ----

test('only public internet addresses count as public', () => {
  for (const a of ['1.1.1.1', '104.21.4.5', '2606:4700::6810:84e5', '8.8.8.8']) assert.equal(isPublicAddress(a), true, a);
  for (const a of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.134', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '2002:7f00:1::', 'not an ip',
  ]) assert.equal(isPublicAddress(a), false, a);
});

test('names that resolve to a private address are refused at connect time', async () => {
  const err = await new Promise<Error | null>((resolve) => publicLookup('localhost', {}, (e) => resolve(e)));
  assert.match(String(err?.message), /not a public address/);
});

test('Berlina never connects to the LAN or itself, whatever the URL looks like', async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.end('<title>internal</title>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  try {
    for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://2130706433:${port}/`, `http://0x7f.1:${port}/`, `http://home.local:${port}/`, `http://berlina_app:${port}/`]) {
      assert.deepEqual(await fetchPageInfo(url), { title: '', description: '', icon: null }, url);
    }
    assert.equal(hits, 0);
  } finally {
    server.close();
  }
});

test('the page head gives the title, the SEO description and the icons, best first', () => {
  const html = `<!doctype html><html><head>
    <meta charset="utf-8"><title>  Caf&eacute; &amp; Co &#8211; Home </title>
    <!-- <meta name="description" content="commented out"> -->
    <meta property="og:description" content="OG text">
    <meta name="Description" content="Fresh coffee &quot;every&quot; day">
    <link rel="icon" href="/favicon-16.png" sizes="16x16">
    <link rel="shortcut icon" href="/favicon.ico">
    <link rel="apple-touch-icon" href="/apple.png">
    <link rel=icon type="image/png" href="icons/96.png" sizes="96x96">
    <link rel="stylesheet" href="/x.css">
    </head><body><meta name="description" content="in the body"></body></html>`;
  const info = parseHead(html, new URL('https://cafe.example/menu/'));
  assert.equal(info.title, 'Caf&eacute; & Co – Home');
  assert.equal(info.description, 'Fresh coffee "every" day');
  assert.deepEqual(
    info.icons.map((i) => [i.url.href, i.size]),
    [
      ['https://cafe.example/menu/icons/96.png', 96],
      ['https://cafe.example/apple.png', 180],
      ['https://cafe.example/favicon.ico', 32],
      ['https://cafe.example/favicon-16.png', 16],
    ],
  );
});

test('og and twitter fill in for a missing title or description; /favicon.ico is the last resort', () => {
  const info = parseHead(`<head><meta property="og:title" content="OG title"><meta name="twitter:description" content="Tweet"></head>`, new URL('https://x.example/a/b'));
  assert.equal(info.title, 'OG title');
  assert.equal(info.description, 'Tweet');
  assert.deepEqual(info.icons.map((i) => i.url.href), ['https://x.example/favicon.ico']);
});

async function pixel(width: number, color: { r: number; g: number; b: number }) {
  return sharp({ create: { width, height: width, channels: 4, background: { ...color, alpha: 1 } } }).png().toBuffer();
}

/** A one-image ICO holding `image` (PNG or a BMP DIB). */
function ico(image: Buffer, width: number, bpp: number): Buffer {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = width;
  header[7] = width;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(bpp, 12);
  header.writeUInt32LE(image.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, image]);
}

/** A 32-bit DIB of one colour, top-left pixel transparent. */
function dib(width: number, [r, g, b]: number[]): Buffer {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(width, 4);
  head.writeInt32LE(width * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const px = Buffer.alloc(width * width * 4);
  for (let i = 0; i < width * width; i++) px.set([b!, g!, r!, 255], i * 4);
  px[(width - 1) * width * 4 + 3] = 0; // rows are bottom-up: the last row in the file is the top one
  return Buffer.concat([head, px, Buffer.alloc(Math.ceil(width / 32) * 4 * width)]);
}

async function rgbaAt(png: Buffer, x: number, y: number) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 64);
  assert.equal(info.height, 64);
  const o = (y * info.width + x) * 4;
  return [...data.subarray(o, o + 4)];
}

test('favicons in any usual format become a 64×64 PNG', async () => {
  const red = await toIcon(await pixel(16, { r: 255, g: 0, b: 0 }));
  assert.deepEqual(await rgbaAt(red!, 32, 32), [255, 0, 0, 255]);

  const inIcoPng = await toIcon(ico(await pixel(32, { r: 0, g: 0, b: 255 }), 32, 32));
  assert.deepEqual(await rgbaAt(inIcoPng!, 32, 32), [0, 0, 255, 255]);

  const inIcoBmp = await toIcon(ico(dib(16, [0, 200, 0]), 16, 32));
  assert.deepEqual(await rgbaAt(inIcoBmp!, 40, 40), [0, 200, 0, 255]);
  assert.equal((await rgbaAt(inIcoBmp!, 0, 0))[3], 0, 'the transparent corner stays transparent');

  const svg = await toIcon(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#fca311"/></svg>'));
  assert.deepEqual(await rgbaAt(svg!, 32, 32), [252, 163, 17, 255]);

  assert.equal(await toIcon(Buffer.from('<html>not an image</html>')), null);
  assert.equal(await toIcon(Buffer.from([0, 0, 1, 0, 1, 0, 255, 255])), null, 'a broken ICO is refused, not thrown');
});

// ---- The API ----

let app: Awaited<ReturnType<typeof buildServer>>;
const as: Record<string, { cookie: string; 'x-berlina-csrf': string }> = {};
const get = (who: string, url: string) => app.inject({ method: 'GET', url, headers: as[who] });
const send = (who: string, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: as[who], ...(payload === undefined ? {} : { payload: payload as object }) });
const fetched: string[] = [];
let icon: Buffer;

before(async () => {
  useDb(openDb(':memory:'));
  icon = (await toIcon(await pixel(32, { r: 20, g: 33, b: 61 })))!;
  setPageFetcher(async (url): Promise<PageInfo> => {
    fetched.push(url);
    if (url.includes('no-details')) return { title: '', description: '', icon: null };
    return { title: `Title of ${new URL(url).hostname}`, description: 'From the page', icon };
  });
  for (const [username, groups] of [['bob', ['admins']], ['cleo', ['family']], ['test', []]] as const) {
    await createUser({ username, displayName: username === 'cleo' ? 'Cleo' : username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    const me = await (async () => {
      app ??= await buildServer();
      return (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: `${SESSION_COOKIE}=${token}` } })).json();
    })();
    as[username] = { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': me.csrf };
  }
});

test('everyone can add a bookmark; empty fields and the icon come from the page', async () => {
  const res = await send('test', 'POST', '/api/bookmarks', { url: 'example.com/docs', title: '', description: '' });
  assert.equal(res.statusCode, 200, res.body);
  const b = res.json();
  assert.equal(b.url, 'https://example.com/docs');
  assert.equal(b.title, 'Title of example.com');
  assert.equal(b.description, 'From the page');
  assert.equal(b.shared, false);
  assert.equal(b.canEdit, true);
  assert.equal(typeof b.iconVersion, 'number');

  const img = await get('test', `/api/bookmarks/${b.id}/icon?v=${b.iconVersion}`);
  assert.equal(img.statusCode, 200);
  assert.equal(img.headers['content-type'], 'image/png');
  assert.match(String(img.headers['content-security-policy']), /sandbox/);
  assert.deepEqual(img.rawPayload, icon);
});

test('what the person typed wins over the page; a page without details falls back to the host name', async () => {
  const typed = (await send('test', 'POST', '/api/bookmarks', { url: 'https://typed.example/', title: 'Mine', description: 'My words' })).json();
  assert.equal(typed.title, 'Mine');
  assert.equal(typed.description, 'My words');
  const bare = (await send('test', 'POST', '/api/bookmarks', { url: 'https://no-details.example/x' })).json();
  assert.equal(bare.title, 'no-details.example');
  assert.equal(bare.description, '');
  assert.equal(bare.iconVersion, null);
  assert.equal((await get('test', `/api/bookmarks/${bare.id}/icon`)).statusCode, 404);
});

test('only http and https links can be saved', async () => {
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'ftp://x.example/', '', 'http://']) {
    const res = await send('test', 'POST', '/api/bookmarks', { url });
    assert.equal(res.statusCode, 400, url);
  }
});

test('the modal prefill reads the page once, and the save reuses it', async () => {
  fetched.length = 0;
  const pre = await send('cleo', 'POST', '/api/bookmarks/preview', { url: 'https://recipes.example/' });
  assert.equal(pre.statusCode, 200);
  assert.deepEqual(pre.json(), { url: 'https://recipes.example/', title: 'Title of recipes.example', description: 'From the page', hasIcon: true });
  await send('cleo', 'POST', '/api/bookmarks', { url: 'https://recipes.example/', title: 'Recipes', description: 'From the page' });
  assert.deepEqual(fetched, ['https://recipes.example/']);
});

test('private bookmarks stay private; shared ones are seen by all and changed only by their owner or an admin', async () => {
  const priv = (await send('cleo', 'POST', '/api/bookmarks', { url: 'https://private.example/', title: 'Private' })).json();
  const pub = (await send('cleo', 'POST', '/api/bookmarks', { url: 'https://shared.example/', title: 'Shared', shared: true })).json();

  const seen = (who: string) => get(who, '/api/bookmarks').then((r) => r.json().bookmarks as Array<{ id: string; canEdit: boolean; ownerName: string }>);
  const testSees = await seen('test');
  assert.equal(testSees.some((b) => b.id === priv.id), false);
  assert.deepEqual(testSees.find((b) => b.id === pub.id) && { canEdit: testSees.find((b) => b.id === pub.id)!.canEdit, ownerName: testSees.find((b) => b.id === pub.id)!.ownerName }, { canEdit: false, ownerName: 'Cleo' });
  assert.equal((await get('test', `/api/bookmarks/${priv.id}/icon`)).statusCode, 404, 'not even the icon of a private one');

  assert.equal((await send('test', 'PATCH', `/api/bookmarks/${pub.id}`, { title: 'Mine now' })).statusCode, 403);
  assert.equal((await send('test', 'DELETE', `/api/bookmarks/${pub.id}`)).statusCode, 403);
  assert.equal((await send('bob', 'PATCH', `/api/bookmarks/${priv.id}`, { title: 'x' })).statusCode, 404, "admins can't see others' private bookmarks");

  const edited = await send('bob', 'PATCH', `/api/bookmarks/${pub.id}`, { title: 'Shared (tidied)' });
  assert.equal(edited.statusCode, 200);
  assert.equal(edited.json().title, 'Shared (tidied)');
  assert.equal((await seen('bob')).find((b) => b.id === pub.id)!.canEdit, true);

  const unshared = (await send('cleo', 'PATCH', `/api/bookmarks/${pub.id}`, { shared: false })).json();
  assert.equal(unshared.shared, false);
  assert.equal((await seen('test')).some((b) => b.id === pub.id), false);

  assert.equal((await send('cleo', 'DELETE', `/api/bookmarks/${priv.id}`)).statusCode, 200);
  assert.equal((await seen('cleo')).some((b) => b.id === priv.id), false);
});

test('a new URL gets a new icon and a new icon version; other edits keep the icon', async () => {
  const b = (await send('test', 'POST', '/api/bookmarks', { url: 'https://first.example/', title: 'First' })).json();
  const renamed = (await send('test', 'PATCH', `/api/bookmarks/${b.id}`, { title: 'Renamed', description: 'Edited' })).json();
  assert.equal(renamed.title, 'Renamed');
  assert.notEqual(renamed.iconVersion, null);
  const moved = (await send('test', 'PATCH', `/api/bookmarks/${b.id}`, { url: 'https://no-details.example/moved' })).json();
  assert.equal(moved.url, 'https://no-details.example/moved');
  assert.equal(moved.title, 'Renamed', 'the title the person gave stays');
  assert.equal(moved.iconVersion, null, 'the new page has no icon');
});

test('bookmark changes are in the activity log', async () => {
  const log = (await get('bob', '/api/audit?limit=200')).json();
  const actions = new Set((log.events as Array<{ action: string }>).map((e) => e.action));
  for (const a of ['bookmark.create', 'bookmark.update', 'bookmark.delete']) assert.ok(actions.has(a), a);
});
