import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from '../dist/server/index.js';

const schema = readFileSync(new URL('../drizzle/0001_initial.sql', import.meta.url), 'utf8');
const owner = 'a'.repeat(64);
const outsider = 'b'.repeat(64);
const collector = 'c'.repeat(64);

function database() {
  const connection = new DatabaseSync(':memory:');
  connection.exec(schema);
  connection.exec(readFileSync(new URL('../drizzle/0002_employee_suffix.sql', import.meta.url), 'utf8'));
  for (const migration of ['0003_employee', '0004_activity', '0005_name', '0006_fifth_machine', '0007_messages']) {
    connection.exec(readFileSync(new URL('../drizzle/' + migration + '.sql', import.meta.url), 'utf8'));
  }
  return {
    connection,
    prepare(sql) {
      const statement = connection.prepare(sql);
      function bound(parameters) {
        return {
          execute() {
            if (sql.trimStart().startsWith('SELECT')) return { results: statement.all(...parameters) };
            return { meta: statement.run(...parameters) };
          },
          async run() { return this.execute(); },
          async all() { return this.execute(); },
        };
      }
      return { ...bound([]), bind: (...parameters) => bound(parameters) };
    },
    async batch(statements) {
      connection.exec('BEGIN');
      try {
        const result = statements.map(statement => statement.execute());
        connection.exec('COMMIT');
        return result;
      } catch (error) {
        connection.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

function app(extra = {}) {
  const db = database();
  async function call(path, method = 'GET', payload, headers = {}) {
    return worker.fetch(new Request('https://board.example' + path, {
      method, headers: { ...(payload && { 'content-type': 'application/json' }), ...headers },
      body: payload ? JSON.stringify(payload) : undefined,
    }), { DB: db, COLLECTOR_TOKEN_1: collector, ...extra });
  }
  const reserve = (team, cards, key = owner, machineId = 1) => call('/api/reservations', 'POST',
    { machineId, team, cards, name: '张 三', endsAt: Date.now() + 3_600_000 }, { 'x-board-key': key });
  return { db, call, reserve };
}

test('anonymous board lists five hosts and never includes private metrics fields', async () => {
  const { call } = app();
  assert.equal((await call('/')).status, 200);
  const body = { cpu: 68, memory: 21, disk: 31, hostname: 'private.host', cards: [
    { id: 0, utilization: 0, hbmUsed: 4800, hbmTotal: 98304, processes: 2, processName: 'private' },
  ] };
  assert.equal((await call('/api/ingest/1', 'POST', body)).status, 401);
  assert.equal((await call('/api/ingest/2', 'POST', body, { authorization: 'Bearer ' + collector })).status, 401);
  assert.equal((await call('/api/ingest/1', 'POST', body, { authorization: 'Bearer ' + collector })).status, 204);
  const response = await call('/api/board');
  const text = await response.text();
  assert.doesNotMatch(text, /private|token|hash/i);
  const { machines } = JSON.parse(text);
  assert.equal(machines.length, 5);
  assert.equal(machines[4].name, '195.121.30.14');
  assert.equal(machines[0].status, 'online');
  assert.equal(machines[0].metrics.cards[0].processes, 2);
  assert.equal(machines[0].metrics.cards[0].utilization, 0);
});

test('exclusive reservations support free-form team, multiple cards and whole-machine conflicts', async () => {
  const { call, reserve } = app();
  const concurrent = await Promise.all([reserve('多模态组', [0, 1]), reserve('另一个队', [1], outsider)]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409]);
  assert.equal((await reserve('整机组', 'all', outsider)).status, 409);
  assert.equal((await reserve('整机组', 'all', outsider, 2)).status, 201);
  assert.equal((await reserve('另一组', [6], owner, 2)).status, 409);
  assert.equal((await reserve('其他组', [7])).status, 201);
  assert.equal((await reserve('超出编号', [8])).status, 400);
  const json = await (await call('/api/board')).json();
  assert.equal(json.machines[0].reservations.length, 2);
  assert.equal(json.machines[1].reservations[0].cards.length, 8);
  assert.equal(json.machines[1].reservations[0].name, '张 三');
  assert.equal('employee' in json.machines[1].reservations[0], false);
  assert.equal((await call('/api/reservations', 'POST',
    { machineId: 3, team: 'X', cards: [0], name: '<b>', endsAt: Date.now() + 3_600_000 }, { 'x-board-key': owner })).status, 400);
});

test('only the original browser can extend or release, and expired reservations free cards', async () => {
  const { call, reserve, db } = app();
  const { id } = await (await reserve('A 团队', [2])).json();
  const path = '/api/reservations/' + id;
  const next = { endsAt: Date.now() + 7_200_000 };
  assert.equal((await call(path, 'DELETE', null, { 'x-board-key': outsider })).status, 409);
  assert.equal((await call(path, 'PATCH', next, { 'x-board-key': owner })).status, 204);
  assert.equal((await call(path, 'PATCH', next, { 'x-board-key': owner })).status, 409);
  assert.equal((await call(path, 'DELETE', null, { 'x-board-key': owner })).status, 204);
  const second = await (await reserve('B 团队', [2])).json();
  db.connection.prepare('UPDATE reservations SET ends_at = ? WHERE id = ?').run(Date.now() - 1, second.id);
  assert.deepEqual((await (await call('/api/board')).json()).machines[0].reservations, []);
  assert.equal((await reserve('C 团队', [2])).status, 201);
});

test('a stale machine is distinct from a machine awaiting its first sample', async () => {
  const { db, call } = app();
  db.connection.prepare('INSERT INTO snapshots VALUES (1, ?, ?)').run(Date.now() - 181_000, '{"cards":[]}');
  assert.deepEqual((await (await call('/api/board')).json()).machines.map(machine => machine.status),
    ['stale', 'pending', 'pending', 'pending', 'pending']);
});


test('relay snapshots require a valid machine signature and fresh timestamp', async t => {
  const timestamp = Date.now() - 1000;
  const sample = JSON.stringify({ cpu: 42, cards: [{ id: 0, processes: 2 }] });
  const signature = createHmac('sha256', Buffer.from(collector, 'hex')).update(timestamp + '\n' + sample).digest('hex');
  const { call } = app({
    COLLECTOR_RELAY_URL: 'https://relay.example/v1/metrics',
    RELAY_TOKEN_1: collector,
    RELAY_TOKEN_2: outsider,
    RELAY_TOKEN_3: collector,
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ records: [
    { machine: 1, timestamp, sample, signature },
    { machine: 2, timestamp, sample, signature },
    { machine: 3, timestamp: timestamp - 190_000, sample, signature },
  ] }));
  const { machines } = await (await call('/api/board')).json();
  assert.equal(machines[0].status, 'online');
  assert.equal(machines[0].metrics.cards[0].processes, 2);
  assert.equal(machines[1].status, 'pending');
  assert.equal(machines[2].status, 'pending');
});

test('GitHub Pages can use board and reservation APIs without exposing ingest cross origin', async () => {
  const origin = 'https://huangzjun.github.io';
  const { call } = app({ PAGES_ORIGIN: origin });
  const preflight = await call('/api/reservations', 'OPTIONS', null, { origin });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  const result = await call('/api/reservations', 'POST', {
    machineId: 1, team: 'Pages 测试', name: 'test003', cards: [0], endsAt: Date.now() + 120_000,
  }, { origin, 'x-board-key': owner });
  assert.equal(result.status, 201);
  assert.equal(result.headers.get('access-control-allow-origin'), origin);
  assert.equal((await call('/api/ingest/1', 'OPTIONS', null, { origin })).headers.get('access-control-allow-origin'), null);
  assert.equal((await call('/api/reservations', 'POST', {}, { origin: 'https://other.github.io' })).status, 403);
  assert.equal((await call('/api/activity', 'GET', null, { origin })).headers.get('access-control-allow-origin'), origin);
});

test('the shared activity log records reservations, extensions, releases and expiries', async () => {
  const { call, reserve, db } = app();
  const { id } = await (await reserve('A 团队', [2])).json();
  const path = '/api/reservations/' + id;
  assert.equal((await call(path, 'PATCH', { endsAt: Date.now() + 7_200_000 }, { 'x-board-key': owner })).status, 204);
  assert.equal((await call(path, 'PATCH', { endsAt: Date.now() + 3_000_000 }, { 'x-board-key': owner })).status, 409);
  assert.equal((await call(path, 'DELETE', null, { 'x-board-key': outsider })).status, 409);
  assert.equal((await call(path, 'DELETE', null, { 'x-board-key': owner })).status, 204);
  const second = await (await reserve('B 团队', [3])).json();
  db.connection.prepare('UPDATE reservations SET ends_at = ? WHERE id = ?').run(Date.now() - 1000, second.id);
  assert.equal((await reserve('C 团队', [2], outsider)).status, 201);

  const response = await call('/api/activity');
  const text = await response.text();
  assert.doesNotMatch(text, /key_hash|employee/);
  const { events } = JSON.parse(text);
  assert.deepEqual(events.map(event => event.type).sort(), ['expire', 'extend', 'release', 'reserve', 'reserve', 'reserve']);
  const release = events.find(event => event.type === 'release');
  assert.deepEqual({ machine: release.machine, team: release.data.team, name: release.data.name, cards: release.data.cards },
    { machine: 1, team: 'A 团队', name: '张 三', cards: [2] });
  assert.equal(events.find(event => event.type === 'expire').data.team, 'B 团队');
});

test('ingest logs job and connectivity changes and usage reports half-hour slots of the day', async () => {
  const { call, db } = app();
  const now = Date.now();
  const card = processes => ({ id: 0, utilization: processes ? 80 : 0, hbmUsed: 50, hbmTotal: 100, processes });
  db.connection.prepare('INSERT INTO snapshots VALUES (1, ?, ?)').run(now - 200_000, JSON.stringify({ cards: [card(0)] }));
  const upload = (processes, sampledAt) => call('/api/ingest/1', 'POST', { cards: [card(processes)], sampledAt },
    { authorization: 'Bearer ' + collector });
  assert.equal((await upload(1, now - 1000)).status, 204);
  assert.equal((await upload(1, now - 2000)).status, 204);
  assert.equal((await upload(0, now)).status, 204);
  const { events } = await (await call('/api/activity')).json();
  assert.deepEqual(events.map(event => event.type).sort(), ['job-start', 'job-stop', 'offline', 'online']);
  assert.deepEqual(events.find(event => event.type === 'job-start').data.cards, [0]);

  const from = now - 3_600_000;
  const report = await (await call('/api/usage?from=' + from + '&to=' + (from + 86_400_000))).json();
  assert.equal(report.slot, 1_800_000);
  assert.equal(report.cells.length, 1);
  const [slot, machine, utilization, hbm] = report.cells[0];
  assert.equal(machine, 1);
  assert.equal(slot, Math.floor((Math.floor(now / 60_000) * 60_000 - from) / 1_800_000));
  assert.equal(hbm, 50);
  assert.ok(utilization === 0 || utilization === 80);
  assert.equal(report.summary.minutes >= 1, true);
  assert.equal((await call('/api/usage?from=' + from + '&to=' + (from + 3 * 86_400_000))).status, 400);
});

test('GitHub raw relay supports auth token, history backfill and pull throttling', async t => {
  const now = Date.now();
  const minuteAt = Math.floor((now - 120_000) / 60_000) * 60_000;
  const timestamp = now - 1000;
  const sample = JSON.stringify({ cpu: 30, cards: [{ id: 0, utilization: 50, hbmUsed: 40, hbmTotal: 100, processes: 1 }] });
  const signature = createHmac('sha256', Buffer.from(collector, 'hex')).update(timestamp + '\n' + sample).digest('hex');
  const historyRows = JSON.stringify([[minuteAt, 75, 60, 4]]);
  const historySig = createHmac('sha256', Buffer.from(collector, 'hex')).update('history\n' + historyRows).digest('hex');
  const { call } = app({
    COLLECTOR_RELAY_URL: 'https://api.github.com/repos/example/npu/contents/metrics.json?ref=telemetry',
    COLLECTOR_RELAY_TOKEN: 'gh_test_token',
    RELAY_TOKEN_1: collector,
    RELAY_TOKEN_2: outsider,
  });
  let fetchCount = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    fetchCount++;
    assert.equal(init.headers.authorization, 'Bearer gh_test_token');
    assert.ok(init.headers['user-agent']);
    return new Response(JSON.stringify({
      records: [{ machine: 1, timestamp, sample, signature }],
      history: [
        { machine: 1, samples: historyRows, signature: historySig },
        { machine: 2, samples: historyRows, signature: historySig },
      ],
    }), { headers: { 'content-type': 'application/vnd.github.raw+json; charset=utf-8' } });
  });

  const first = await (await call('/api/board')).json();
  assert.equal(first.machines[0].status, 'online');
  await call('/api/board');
  assert.equal(fetchCount, 1);

  const from = minuteAt - 60_000;
  const report = await (await call('/api/usage?from=' + from + '&to=' + (from + 86_400_000))).json();
  assert.equal(report.cells.length, 1);
  assert.equal(report.cells[0][1], 1);
  assert.equal(report.summary.minutes >= 2, true);
});

test('shared team chat supports posting, rate limiting, owner deletion and Pages CORS', async () => {
  const origin = 'https://huangzjun.github.io';
  const { call, db } = app({ PAGES_ORIGIN: origin });

  // Also ensure auto table creation works if migration has not yet been run manually.
  db.connection.exec('DROP TABLE messages');
  const empty = await call('/api/messages', 'GET', null, { origin });
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('access-control-allow-origin'), origin);
  assert.deepEqual((await empty.json()).messages, []);

  // Validation and origin checks
  assert.equal((await call('/api/messages', 'POST', { name: '张三', text: 'hi' }, { origin: 'https://other.github.io', 'x-board-key': owner })).status, 403);
  assert.equal((await call('/api/messages', 'POST', { name: '张三', text: 'hi' })).status, 400);
  assert.equal((await call('/api/messages', 'POST', { name: '张三', text: '   ' }, { 'x-board-key': owner })).status, 400);
  assert.equal((await call('/api/messages', 'POST', { name: '张三', text: 'x'.repeat(301) }, { 'x-board-key': owner })).status, 400);

  // Post a message from owner and another from outsider
  const firstRes = await call('/api/messages', 'POST', { name: '张三', team: '多模态组', text: '195.121.1.17 卡 4 还有 20 分钟跑完' }, { origin, 'x-board-key': owner });
  assert.equal(firstRes.status, 201);
  assert.equal(firstRes.headers.get('access-control-allow-origin'), origin);
  const first = await firstRes.json();

  // Same browser immediately hits 3s cooldown; another user can post right away
  assert.equal((await call('/api/messages', 'POST', { name: '张三', text: '连发测试' }, { 'x-board-key': owner })).status, 429);
  const secondRes = await call('/api/messages', 'POST', { name: '李四', text: '收到，等会接力' }, { 'x-board-key': outsider });
  assert.equal(secondRes.status, 201);

  const listRes = await call('/api/messages');
  const raw = await listRes.text();
  assert.doesNotMatch(raw, /key_hash/);
  const { messages } = JSON.parse(raw);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].id, first.id);
  assert.equal(messages[1].name, '李四');

  // Only author can delete their own message
  assert.equal((await call('/api/messages/' + first.id, 'DELETE', null, { 'x-board-key': outsider })).status, 404);
  const delRes = await call('/api/messages/' + first.id, 'DELETE', null, { origin, 'x-board-key': owner });
  assert.equal(delRes.status, 204);
  assert.equal(delRes.headers.get('access-control-allow-origin'), origin);
  assert.equal((await (await call('/api/messages')).json()).messages.length, 1);
});

test('index.html CSP hashes match inline style and script', () => {
  const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
  const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(style && script);
  const styleHash = createHash('sha256').update(style, 'utf8').digest('base64');
  const scriptHash = createHash('sha256').update(script, 'utf8').digest('base64');
  assert.match(html, new RegExp(`style-src 'sha256-${styleHash.replace(/[+]/g, '\\+')}'`));
  assert.match(html, new RegExp(`script-src 'sha256-${scriptHash.replace(/[+]/g, '\\+')}'`));
});
