/*
 * Proever af adgangen mod en RIGTIG server paa en kasserbar database.
 *
 * Databasen laves med v3's skema, saa migreringen proeves i samme ombaering -
 * det er den, der koerer paa den installerede rune ved naeste genstart.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ROD = new URL('..', import.meta.url).pathname;
const DEP = '4c183424-902b-415d-a396-1c4aea94130a';
const KUNDE_DEP = 'aaaaaaaa-902b-415d-a396-1c4aea94130a';
let mappe; let proces; let base; let admin;

const id = (n) => String(n).padStart(18, '0');

before(async () => {
  mappe = mkdtempSync(path.join(tmpdir(), 'gds-adgang-'));
  const db = new DatabaseSync(path.join(mappe, 'demosite.db'));
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE pages (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, type TEXT NOT NULL,
      nav INTEGER NOT NULL DEFAULT 1, forside INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0,
      widget INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL DEFAULT '{}', html TEXT, source_url TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
  const side = db.prepare('INSERT INTO pages VALUES(?,?,?,?,1,?,?,1,?,NULL,NULL,?,?)');
  side.run(id(1), 'forside', 'Forside', 'forside', 1, 0, '{}', 'x', 'x');
  side.run(id(2), 'kunde-a', 'Kunde A', 'indhold', 0, 1, '{}', 'x', 'x');
  side.run(id(3), 'kunde-b', 'Kunde B', 'indhold', 0, 2, '{}', 'x', 'x');
  const s = db.prepare('INSERT INTO settings VALUES(?,?)');
  s.run('genesys_deployment_id', DEP);
  s.run('gate_enabled', '1');
  s.run('gate_salt', 'salt');
  s.run('gate_hash', crypto.scryptSync('gammelkode', 'salt', 64, { N: 16384, r: 8, p: 1 }).toString('hex'));
  db.close();

  const port = await new Promise((ok) => {
    const l = net.createServer().listen(0, () => { const { port: p } = l.address(); l.close(() => ok(p)); });
  });
  base = `http://127.0.0.1:${port}`;
  proces = spawn(process.execPath, [path.join(ROD, 'app/server.js')],
    { env: { ...process.env, BIND_PORT: String(port), DATA_DIR: mappe }, stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((ok, nej) => {
    let log = '';
    proces.stdout.on('data', (d) => { log += d; if (log.includes('lytter')) ok(); });
    proces.stderr.on('data', (d) => { log += d; });
    proces.on('exit', () => nej(new Error(log)));
  });
  const r = await fetch(`${base}/api/admin/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ brugernavn: 'proeve', kodeord: crypto.randomUUID() }),
  });
  admin = r.headers.get('set-cookie').split(';')[0];
});
after(() => { proces.kill(); rmSync(mappe, { recursive: true, force: true }); });

async function kald(sti, metode = 'GET', krop) {
  const r = await fetch(`${base}/api/admin${sti}`, {
    method: metode, headers: { cookie: admin, 'content-type': 'application/json' },
    body: krop === undefined ? undefined : JSON.stringify(krop),
  });
  return { status: r.status, j: await r.json() };
}
const hent = async (sti, cookie = '') => (await fetch(base + sti, { headers: { cookie } })).text();
async function laasOp(kodeord, naeste = '/') {
  const r = await fetch(`${base}/laas`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ kodeord, naeste }) });
  return { status: r.status, til: r.headers.get('location'), cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const erLaast = (html) => html.includes('laasekort');

test('sitets gamle kode bliver synlig for admin, naar en gaest har brugt den', async () => {
  assert.equal((await kald('/data')).j.laas.kodeord, '');
  assert.equal((await laasOp('gammelkode')).status, 303);
  assert.equal((await kald('/data')).j.laas.kodeord, 'gammelkode');
});

test('koderne kommer hverken ud uden login eller med i eksporten', async () => {
  await kald(`/sider/${id(2)}`, 'PATCH', { kode: 'kodetil-a' });
  assert.equal((await fetch(`${base}/api/admin/data`)).status, 401);
  const tekst = JSON.stringify((await kald('/eksport')).j);
  assert.ok(!tekst.includes('gammelkode') && !tekst.includes('kodetil-a'));
});

test('sidens kode aabner kun sidens egen adresse', async () => {
  await kald(`/sider/${id(3)}`, 'PATCH', { kode: 'kodetil-b' });
  const svar = await laasOp('kodetil-a', '/kunde-a');
  assert.equal(svar.til, '/kunde-a');
  const html = await hent('/kunde-a', svar.cookie);
  assert.ok(!erLaast(html));
  assert.ok(!html.includes('Kunde B'), 'menuen roeber ikke de andre kunder');
  assert.ok(erLaast(await hent('/kunde-b', svar.cookie)));
  assert.ok(erLaast(await hent('/', svar.cookie)));
  assert.equal((await fetch(`${base}/api/kb/soeg?q=x`, { headers: { cookie: svar.cookie } })).status, 401);
});

test('koden tastet paa forsiden foerer hen til kundens side', async () => {
  assert.equal((await laasOp('kodetil-b', '/')).til, '/kunde-b');
  assert.equal((await laasOp('forkert', '/kunde-b')).status, 401);
});

test('siden kraever sin kode, ogsaa naar sitets laas er slaaet fra', async () => {
  await kald('/laas', 'PATCH', { taendt: false });
  const forside = await hent('/');
  assert.ok(!erLaast(forside));
  assert.ok(!forside.includes('Kunde A'));
  assert.ok(erLaast(await hent('/kunde-a')));
  await kald('/laas', 'PATCH', { taendt: true });
});

test('sitets kode aabner alt, og en ny sidekode lukker den gamle ude', async () => {
  const site = await laasOp('gammelkode', '/kunde-a');
  assert.ok(!erLaast(await hent('/kunde-a', site.cookie)));
  const gaest = await laasOp('kodetil-a', '/kunde-a');
  await kald(`/sider/${id(2)}`, 'PATCH', { kode: 'nykodetil-a' });
  assert.ok(erLaast(await hent('/kunde-a', gaest.cookie)));
});

test('sitets og sidernes koder maa ikke vaere ens', async () => {
  assert.equal((await kald(`/sider/${id(2)}`, 'PATCH', { kode: 'gammelkode' })).status, 400);
  assert.equal((await kald('/laas', 'PATCH', { kodeord: 'kodetil-b' })).status, 400);
});

test('samme kode igen logger ingen ud; en ny goer', async () => {
  const site = await laasOp('gammelkode');
  await kald('/laas', 'PATCH', { kodeord: 'gammelkode' });
  assert.ok(!erLaast(await hent('/', site.cookie)));
  await kald('/laas', 'PATCH', { kodeord: 'helt-ny-kode' });
  assert.ok(erLaast(await hent('/', site.cookie)));
  assert.equal((await kald('/data')).j.laas.kodeord, 'helt-ny-kode');
});

test('opsaetning: opret, vaelg paa én side, eksport/import og slet', async () => {
  assert.equal((await kald('/messengers', 'POST', { navn: 'X', env: 'prod-euw1', deployment_id: "x'});alert(1)" })).status, 400);
  const { j } = await kald('/messengers', 'POST', { navn: 'Kunde A', env: 'prod-euw1', deployment_id: KUNDE_DEP });
  const m = j.messengers[0].id;
  assert.equal((await kald(`/sider/${id(2)}`, 'PATCH', { messenger: m })).status, 200);
  const { cookie } = await laasOp('helt-ny-kode');
  assert.ok((await hent('/kunde-a', cookie)).includes(KUNDE_DEP));
  assert.ok((await hent('/', cookie)).includes(DEP));

  const fil = (await kald('/eksport')).j;
  assert.equal((await kald('/import-opsaetning', 'POST', fil)).status, 200);
  let side = (await kald(`/sider/${id(2)}`)).j;
  assert.equal(side.messenger, m);
  assert.equal(side.kode, 'nykodetil-a', 'en kendt side beholder sin kode');

  fil.sider.find((s) => s.id === id(3)).id = id(9);
  await kald('/import-opsaetning', 'POST', fil);
  assert.ok((await kald(`/sider/${id(9)}`)).j.kode.length >= 8, 'en ukendt side faar en ny kode - aldrig ingen');

  await kald(`/messengers/${m}`, 'DELETE');
  side = (await kald(`/sider/${id(2)}`)).j;
  assert.equal(side.messenger, '');
  assert.ok((await hent('/kunde-a', cookie)).includes(DEP));
});

test('en skaev %-kode i adressen vaelter ikke serveren', async () => {
  assert.equal((await fetch(`${base}/%E0`)).status, 400);
  assert.equal((await laasOp('forkert', '/%E0')).status, 401);
  assert.equal((await fetch(`${base}/robots.txt`)).status, 200);
});
