import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { LOGS_SCHEMA, openLogsDb, insertLogs } from '../store/site-logs.mjs';
import { HOUR_MS } from '../store/site-rollups.mjs';
import { openDashboardDb } from '../store/dashboard.mjs';
import { createApi } from '../lib/api.mjs';
import { openSourceDb } from '../lib/api-routes.mjs';
import { createApiQueryRunner } from '../lib/api-runner.mjs';
import { createRuntimeSettingsStore, SHARED_DEFAULTS } from '../lib/runtime-settings.mjs';
import { DAY_MS, beijingDayStart, formatLocal } from '../lib/time.mjs';
import {
  apiCacheKey,
  createApiCache,
  createRequestHandler,
  warmup,
} from '../server.mjs';

const DEFAULT_CFG = {
  file: null,
  writable: false,
  currency: 'USD',
  quota_per_unit: 500_000,
  upstream: {},
};

function makeLogRow(overrides) {
  const tMs = overrides.t_ms ?? 1_760_000_000_000;
  return {
    req_id: overrides.req_id ?? `req-${tMs}-${Math.random()}`,
    ck: null,
    site: 'test-site',
    source_kind: 'export',
    input_format: 'ndjson',
    t_ms: tMs,
    t_local: formatLocal(tMs),
    user_name: 'alice',
    token_name: 'prod',
    group_name: 'default',
    channel_id: 1,
    channel_name: 'ch-1',
    model: 'gpt-4o',
    endpoint: '/v1/chat/completions',
    is_stream: 1,
    reasoning_effort: null,
    ip: null,
    input_total: 1000,
    input_uncached: 800,
    cache_read: 200,
    cache_write: 0,
    output: 500,
    token_semantic: 'v1',
    cost: 0.12,
    cost_original: 0.12,
    rate_multiplier: 1,
    billing_mode: 'quota',
    currency: 'USD',
    quota_raw: 60_000,
    latency_ms: 420,
    first_token_ms: 80,
    log_type: 2,
    content: null,
    src_file: null,
    src_mtime: null,
    ingested_at: tMs,
    raw_json: '{}',
    ...overrides,
  };
}

function createTempFixture(rows = [], { withRollup = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-view-api-'));
  const siteFile = path.join(dir, 'site.db');
  const dashFile = path.join(dir, 'dashboard.db');
  const webDir = path.join(dir, 'web');
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, 'index.html'), `<!doctype html><html><body>${'x'.repeat(1600)}</body></html>`);

  const raw = new DatabaseSync(siteFile);
  raw.exec(LOGS_SCHEMA);
  raw.close();

  const wdb = openLogsDb(siteFile);
  if (rows.length > 0) insertLogs(wdb, rows);
  if (!withRollup) {
    wdb.exec('DROP TABLE IF EXISTS agg_meta; DROP TABLE IF EXISTS agg_hourly; DROP TABLE IF EXISTS agg_hourly_user; DROP TABLE IF EXISTS agg_15m_channel;');
  }
  wdb.close();

  const dashWrite = openDashboardDb(dashFile);
  dashWrite.close();

  const source = openSourceDb(siteFile);
  const dashboard = openDashboardDb(dashFile, { readOnly: true });
  const settingsStore = createRuntimeSettingsStore({
    dataDir: dir,
    collectionDefaults: { logsMinutes: 15, spendMinutes: 30 },
  });

  return {
    dir,
    siteFile,
    dashFile,
    webDir,
    source,
    dashboard,
    settingsStore,
    cleanup() {
      try { source.close(); } catch {}
      try { dashboard.close(); } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeRichRows(anchorNow) {
  const baseHour = Math.floor((anchorNow - 6 * HOUR_MS) / HOUR_MS) * HOUR_MS;
  const rows = [];
  for (let i = 0; i < 64; i += 1) {
    const chId = i === 0 ? null : ((i % 12) + 1);
    rows.push(makeLogRow({
      req_id: `rich-${i}`,
      t_ms: baseHour + i * 320_000,
      channel_id: chId,
      channel_name: chId === null ? null : `ch-provider-${chId}`,
      group_name: `group-${i % 4}`,
      user_name: `user-${i % 5}`,
      token_name: i === 5 ? 'Model test' : `tok-${i % 3}`,
      log_type: i === 6 ? 1 : 2,
      model: `model-alpha-beta-long-name-${i % 10}`,
      cost: 0.05 * ((i % 7) + 1),
      quota_raw: 25_000 * ((i % 7) + 1),
      input_total: 1000 + i * 25,
      input_uncached: 700 + i * 20,
      cache_read: 300 + i * 5,
      cache_write: i % 3 === 0 ? 40 : 0,
      output: 300 + i * 10,
      latency_ms: i % 11 === 0 ? null : (i === 1 ? 0 : 120 + i * 37),
    }));
  }
  return { baseHour, rows };
}

test('空库调用 api.view 覆盖全部 11 个视图不报错且字段完整', () => {
  const fix = createTempFixture([]);
  try {
    const nowMs = Date.parse('2026-10-22T12:00:00+08:00');
    const api = createApi({
      source: fix.source,
      dashboard: fix.dashboard,
      config: DEFAULT_CFG,
      siteName: 'empty-site',
      siteDisplayName: '空测试站',
      sourceLabel: 'db',
      siteBaseUrl: 'https://empty.example',
      getHealthSettings: () => SHARED_DEFAULTS.health,
      getServiceHealthInput: () => ({
        settings: fix.settingsStore.read().settings,
        collector: fix.settingsStore.readCollectorStatus(),
      }),
      now: () => nowMs,
    });

    const allViews = [
      'overview', 'profit', 'rank', 'models', 'channels_detail',
      'groups_detail', 'upstreams', 'routes', 'quality', 'system', 'settings',
    ];
    for (const name of allViews) {
      const data = api.view(new URLSearchParams(`name=${name}&range=24h`));
      assert.ok(data && typeof data === 'object', `${name} 应返回对象`);
      assert.equal(data.meta?.site_name, '空测试站');
      assert.equal(data.meta?.base_url, 'https://empty.example');
      assert.equal(data.meta?.rows, 0);
    }
    const ov = api.view(new URLSearchParams('name=overview&range=24h'));
    assert.equal(ov.overview.requests, 0);
    assert.equal(ov.overview.revenue, 0);
    assert.deepEqual(ov.channel_shares.rows, []);
    assert.equal(api.view(new URLSearchParams('name=quality')).quality.error_rows, null);
    assert.equal(api.view(new URLSearchParams('name=routes')).range, undefined);
    assert.equal(api.view(new URLSearchParams('name=quality')).range, undefined);
    assert.equal(api.view(new URLSearchParams('name=settings')).range, undefined);
  } finally {
    fix.cleanup();
  }
});

test('api.view 全视图对 24h / 7d / today / custom 区间解析与单端点逐字段一致，非法参数抛 400', () => {
  const anchorNow = Date.parse('2026-10-22T12:34:56+08:00');
  const { rows } = makeRichRows(anchorNow);
  const fix = createTempFixture(rows);
  try {
    const api = createApi({
      source: fix.source,
      dashboard: fix.dashboard,
      config: DEFAULT_CFG,
      siteName: 'rich-site',
      sourceLabel: 'db',
      getHealthSettings: () => SHARED_DEFAULTS.health,
      getServiceHealthInput: () => ({
        settings: fix.settingsStore.read().settings,
        collector: fix.settingsStore.readCollectorStatus(),
      }),
      now: () => anchorNow,
    });

    const customFrom = anchorNow - 4 * HOUR_MS;
    const customTo = anchorNow - 1000;
    const queries = [
      { qs: 'range=24h', check24h: true },
      { qs: 'range=7d', check7d: true },
      { qs: 'range=today', checkToday: true },
      { qs: `from=${customFrom}&to=${customTo}`, exact: { from: customFrom, to: customTo } },
    ];

    for (const item of queries) {
      const ovView = api.view(new URLSearchParams(`name=overview&${item.qs}`));
      if (item.check24h) {
        assert.equal(ovView.range.from, Math.floor(ovView.meta.max_t / HOUR_MS) * HOUR_MS - 23 * HOUR_MS);
        assert.equal(ovView.range.to, ovView.meta.max_t);
      }
      if (item.check7d) {
        assert.equal(ovView.range.from, beijingDayStart(ovView.meta.max_t) - 6 * DAY_MS);
        assert.equal(ovView.range.to, ovView.meta.max_t);
      }
      if (item.checkToday) {
        assert.equal(ovView.range.from, beijingDayStart(anchorNow));
        assert.equal(ovView.range.to, Math.floor(anchorNow / 60_000) * 60_000 + 59_999);
      }
      if (item.exact) {
        assert.deepEqual(ovView.range, item.exact);
      }

      const q = new URLSearchParams({
        from: String(ovView.range.from),
        to: String(ovView.range.to),
      });
      const gran = ovView.range.to - ovView.range.from <= 36 * HOUR_MS ? 'hour' : 'day';
      const bucket = ovView.range.to - ovView.range.from <= 36 * HOUR_MS ? '15m' : '1h';
      const qGran = new URLSearchParams(q);
      qGran.set('granularity', gran);

      assert.deepEqual(ovView.overview, api.overview(q));
      assert.deepEqual(ovView.trend, api.trend(qGran));
      assert.deepEqual(ovView.profit, api.profit(qGran));
      assert.deepEqual(ovView.capital, api.capital(q));

      const rankView = api.view(new URLSearchParams(`name=rank&${item.qs}`));
      assert.deepEqual(rankView.channels, api.channels(q));
      assert.deepEqual(rankView.groups, api.groups(q));
      assert.deepEqual(rankView.users, api.users(q));
      assert.deepEqual(rankView.models, api.models(q));

      const chView = api.view(new URLSearchParams(`name=channels_detail&${item.qs}`));
      assert.deepEqual(chView.channels, api.channels(q));
      const sqCh = new URLSearchParams(q);
      sqCh.set('level', 'channel');
      sqCh.set('bucket', bucket);
      assert.deepEqual(chView.status, api.status(sqCh));

      const grpView = api.view(new URLSearchParams(`name=groups_detail&${item.qs}`));
      assert.deepEqual(grpView.groups, api.groups(q));
      const sqGrp = new URLSearchParams(q);
      sqGrp.set('level', 'group');
      sqGrp.set('bucket', bucket);
      assert.deepEqual(grpView.status, api.status(sqGrp));

      const modView = api.view(new URLSearchParams(`name=models&${item.qs}`));
      assert.deepEqual(modView.models, api.models(q));
    }

    assert.throws(() => api.view(new URLSearchParams('name=unknown_view')), RangeError);
    assert.throws(() => api.view(new URLSearchParams('name=overview&range=99d')), RangeError);
    assert.throws(() => api.view(new URLSearchParams('name=overview&from=abc&to=123')), TypeError);
  } finally {
    fix.cleanup();
  }
});

test('跨整小时与首尾未对齐切片下，物化路径与原始回退路径非延迟指标严格一致 (<= 1e-6)', () => {
  const anchorNow = Date.parse('2026-10-22T12:34:56+08:00');
  const { baseHour, rows } = makeRichRows(anchorNow);
  const fRollup = createTempFixture(rows, { withRollup: true });
  const fRaw = createTempFixture(rows, { withRollup: false });
  try {
    const apiRollup = createApi({ source: fRollup.source, dashboard: fRollup.dashboard, config: DEFAULT_CFG, siteName: 's', sourceLabel: 'db', now: () => anchorNow });
    const apiRaw = createApi({ source: fRaw.source, dashboard: fRaw.dashboard, config: DEFAULT_CFG, siteName: 's', sourceLabel: 'db', now: () => anchorNow });

    const from = baseHour + 17 * 60_000;
    const to = baseHour + 4 * HOUR_MS + 41 * 60_000;
    const q = new URLSearchParams(`from=${from}&to=${to}`);

    const o1 = apiRollup.overview(q);
    const o2 = apiRaw.overview(q);
    assert.equal(o1.requests, o2.requests);
    assert.ok(Math.abs(o1.revenue - o2.revenue) <= 1e-6);
    assert.deepEqual(o1.tokens, o2.tokens);
    assert.ok(Math.abs(o1.cache_rate - o2.cache_rate) <= 1e-6);
    assert.equal(o1.latency.count, o2.latency.count);

    const c1 = apiRollup.channels(q).rows;
    const c2 = apiRaw.channels(q).rows;
    assert.equal(c1.length, c2.length);
    for (let i = 0; i < c1.length; i += 1) {
      assert.equal(c1[i].channel_id, c2[i].channel_id);
      assert.equal(c1[i].requests, c2[i].requests);
      assert.ok(Math.abs(c1[i].revenue - c2[i].revenue) <= 1e-6);
      assert.deepEqual(c1[i].tokens, c2[i].tokens);
      assert.deepEqual(c1[i].top_model, c2[i].top_model);
    }

    assert.equal(apiRollup.groups(q).groups.length, apiRaw.groups(q).groups.length);
    assert.equal(apiRollup.users(q).users.length, apiRaw.users(q).users.length);
    assert.equal(apiRollup.models(q).models.length, apiRaw.models(q).models.length);
    assert.equal(apiRollup.trend(q).points.length, apiRaw.trend(q).points.length);
    assert.equal(apiRollup.status(q).components.length, apiRaw.status(q).components.length);
  } finally {
    fRollup.cleanup();
    fRaw.cleanup();
  }
});

test('apiCacheKey 仅对 today/system/routes 附带分钟桶，24h/7d 稳态键跨分钟保持一致', () => {
  const api = { cacheVersion: () => 'v42' };
  const t1 = 1_760_000_000_000;
  const t2 = t1 + 90_000;

  const ov24_1 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=overview&range=24h'), now: () => t1 });
  const ov24_2 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=overview&range=24h'), now: () => t2 });
  assert.equal(ov24_1, ov24_2);

  const today1 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=overview&range=today'), now: () => t1 });
  const today2 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=overview&range=today'), now: () => t2 });
  assert.notEqual(today1, today2);

  const sys1 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=system&range=24h'), now: () => t1 });
  const sys2 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=system&range=24h'), now: () => t2 });
  assert.notEqual(sys1, sys2);

  const rt1 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=routes'), now: () => t1 });
  const rt2 = apiCacheKey({ api, pathname: '/api/view', url: new URL('http://localhost/api/view?name=routes'), now: () => t2 });
  assert.notEqual(rt1, rt2);
});

test('HTTP + Worker + warmup() 命中 X-Cache: HIT + API gzip + 静态资源 ETag 304 端到端链路', async () => {
  const anchorNow = Date.now() - 1000;
  const { rows } = makeRichRows(anchorNow);
  const fix = createTempFixture(rows);
  let server = null;
  let queryRunner = null;
  const prevWarmup = process.env.WARMUP;
  delete process.env.WARMUP;
  try {
    const api = createApi({
      source: fix.source,
      dashboard: fix.dashboard,
      config: DEFAULT_CFG,
      siteName: 'e2e-site',
      siteDisplayName: '端到端站点',
      sourceLabel: 'db',
      getHealthSettings: () => SHARED_DEFAULTS.health,
      getServiceHealthInput: () => ({
        settings: fix.settingsStore.read().settings,
        collector: fix.settingsStore.readCollectorStatus(),
      }),
    });

    queryRunner = createApiQueryRunner({
      sourcePath: fix.siteFile,
      dashboardPath: fix.dashFile,
      config: DEFAULT_CFG,
      siteName: 'e2e-site',
      siteDisplayName: '端到端站点',
      sourceLabel: 'db',
      settingsDataDir: fix.dir,
      collectionDefaults: { logsMinutes: 15, spendMinutes: 30 },
    }, { heavyConcurrency: 2 });

    const cache = createApiCache({ ttlMs: 900_000 });
    const handler = createRequestHandler({
      api,
      cache,
      settingsStore: fix.settingsStore,
      dashboard: fix.dashboard,
      queryRunner,
      webDir: fix.webDir,
    });

    server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const warmRes = await warmup({ api, cache, collectionStore: null, queryRunner });
    assert.equal(warmRes.failed, 0);

    for (const range of ['24h', '7d']) {
      const res = await fetch(`${base}/api/view?name=overview&range=${range}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-cache'), 'HIT', `warmup 后 overview ${range} 应命中缓存`);
      const body = await res.json();
      assert.equal(body.meta.site_name, '端到端站点');
      assert.ok(body.overview.requests > 0);
    }
    const qWarmRes = await fetch(`${base}/api/view?name=quality`);
    assert.equal(qWarmRes.status, 200);
    assert.equal(qWarmRes.headers.get('x-cache'), 'HIT', 'warmup 后 quality 应命中缓存');

    // 验证非法 /api/view 视图参数通过 HTTP 返回 400
    const badRes = await fetch(`${base}/api/view?name=invalid_view`);
    assert.equal(badRes.status, 400);

    // 验证 API >1024B 条件 gzip
    const gzipResp = await new Promise((resolve, reject) => {
      http.get(`${base}/api/view?name=rank&range=24h`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(gzipResp.status, 200);
    assert.equal(gzipResp.headers['content-encoding'], 'gzip');
    const parsed = JSON.parse(zlib.gunzipSync(gzipResp.raw).toString('utf8'));
    assert.ok(parsed.channels.rows.length >= 10);

    // 验证非 hash 静态资源返回 weak ETag 与 gzip，并支持 If-None-Match 304
    const htmlResp = await new Promise((resolve, reject) => {
      http.get(`${base}/`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(htmlResp.status, 200);
    assert.equal(htmlResp.headers['content-encoding'], 'gzip');
    assert.match(String(htmlResp.headers.etag ?? ''), /^W\/"/);

    const notModResp = await new Promise((resolve, reject) => {
      http.get(`${base}/`, {
        headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': htmlResp.headers.etag },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(notModResp.status, 304);
    assert.equal(notModResp.raw.byteLength, 0);
  } finally {
    if (prevWarmup !== undefined) process.env.WARMUP = prevWarmup;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (queryRunner) await queryRunner.close();
    fix.cleanup();
  }
});

test('job_runs 表达式索引消除排序全表扫描（readJobRuns / readLastRun / service-health / errorCoverage）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-job-idx-'));
  const dashFile = path.join(dir, 'dashboard.db');
  const db = openDashboardDb(dashFile);
  try {
    const ins = db.prepare('INSERT INTO job_runs (job, started_at, finished_at, status, detail) VALUES (?, ?, ?, ?, ?)');
    for (let i = 0; i < 16; i += 1) {
      ins.run(i % 2 === 0 ? 'collect-spend' : 'upstream-errors', 1_760_000_000_000 + i * 1000, 1_760_000_000_500 + i * 1000, 'ok', '{}');
    }
    db.exec('ANALYZE');

    const plans = [
      {
        name: 'readJobRuns',
        sql: 'SELECT job, started_at, finished_at, status, detail FROM job_runs ORDER BY COALESCE(finished_at, started_at, 0) DESC, id DESC LIMIT 20',
        expectedIdx: 'idx_job_runs_effective_at',
        noTempSort: true,
      },
      {
        name: 'readLastRun',
        sql: "SELECT job, started_at, finished_at, status, detail FROM job_runs WHERE job = 'collect-spend' ORDER BY COALESCE(finished_at, started_at, 0) DESC, id DESC LIMIT 1",
        expectedIdx: 'idx_job_runs_job_effective_at',
        noTempSort: true,
      },
      {
        name: 'serviceHealthLatestRun',
        sql: "SELECT job, started_at, finished_at, status FROM job_runs WHERE job = 'collect-spend' ORDER BY COALESCE(finished_at, started_at, 0) DESC, id DESC LIMIT 1",
        expectedIdx: 'idx_job_runs_job_effective_at',
        noTempSort: true,
      },
      {
        name: 'serviceHealthBucketCounts',
        sql: "SELECT job, COALESCE(started_at, finished_at, 0) AS ts, status, finished_at FROM job_runs WHERE job IN ('collect-spend', 'upstream-errors') AND COALESCE(started_at, finished_at, 0) >= 1760000000000 AND COALESCE(started_at, finished_at, 0) < 1760000100000",
        expectedIdx: 'idx_job_runs_started_effective',
        noTempSort: true,
      },
      {
        name: 'errorCoverageLastOk',
        sql: "SELECT MAX(finished_at) AS t FROM job_runs WHERE job = 'upstream-errors' AND status = 'ok'",
        expectedIdx: 'idx_job_runs_job_status_fin',
        noTempSort: true,
      },
    ];

    for (const item of plans) {
      const details = db.prepare(`EXPLAIN QUERY PLAN ${item.sql}`).all().map((row) => row.detail);
      const joined = details.join(' | ');
      assert.match(joined, new RegExp(item.expectedIdx), `${item.name} 应命中 ${item.expectedIdx}，实际: ${joined}`);
      if (item.noTempSort) {
        assert.doesNotMatch(joined, /TEMP B-TREE FOR ORDER BY/i, `${item.name} 不应产生排序 Temp B-Tree，实际: ${joined}`);
      }
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('api.view(quality) 不触碰 agg_hourly/agg_15m_channel，且账户状态与完整口径一致', () => {
  const anchorNow = Date.parse('2026-10-22T12:34:56+08:00');
  const { rows } = makeRichRows(anchorNow);
  const fix = createTempFixture(rows, { withRollup: true });
  try {
    const dashWrite = openDashboardDb(fix.dashFile);
    const maxT = rows.reduce((m, r) => Math.max(m, r.t_ms), 0);
    const startMs = beijingDayStart(maxT) - 6 * DAY_MS;
    dashWrite.prepare(
      'INSERT INTO balance_snapshot (account_id, t_ms, day, balance, source, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('acc1', startMs, '2026-10-16', 100, 'api', startMs);
    dashWrite.prepare(
      'INSERT INTO balance_snapshot (account_id, t_ms, day, balance, source, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('acc1', maxT, '2026-10-22', 80, 'api', maxT);
    dashWrite.prepare(
      'INSERT INTO job_runs (job, started_at, finished_at, status, detail) VALUES (?, ?, ?, ?, ?)',
    ).run('collect-spend', maxT - 1000, maxT, 'ok', JSON.stringify({ accounts: [] }));
    dashWrite.close();

    const cfg = {
      ...DEFAULT_CFG,
      accounts: [
        { id: 'acc1', name: '账户一', kind: 'newapi', base_url: 'https://acc1.example', channels: [1, 2], enabled: true },
        { id: 'acc2', name: '账户二', kind: 'newapi', base_url: 'https://acc2.example', channels: [3], enabled: true },
      ],
    };

    const executedSql = [];
    const rawPrepare = fix.source.prepare.bind(fix.source);
    fix.source.prepare = (sql) => {
      executedSql.push(String(sql));
      return rawPrepare(sql);
    };

    const api = createApi({
      source: fix.source,
      dashboard: fix.dashboard,
      config: cfg,
      siteName: 'quality-lite-site',
      sourceLabel: 'db',
      now: () => anchorNow,
    });

    const qualityView = api.view(new URLSearchParams('name=quality'));
    for (const sql of executedSql) {
      assert.doesNotMatch(sql, /\bagg_hourly\b|\bagg_hourly_user\b|\bagg_15m_channel\b/i, `quality 视图不应查询物化大表: ${sql}`);
    }

    const upstreamsView = api.view(new URLSearchParams('name=upstreams&range=7d'));
    assert.equal(qualityView.accounts.length, upstreamsView.upstreams.accounts.length);
    for (let i = 0; i < qualityView.accounts.length; i += 1) {
      const lite = qualityView.accounts[i];
      const full = upstreamsView.upstreams.accounts[i];
      assert.equal(lite.id, full.id);
      assert.equal(lite.name, full.name);
      assert.equal(lite.status, full.status);
      assert.equal(lite.reason, full.reason);
      assert.equal(lite.last_sync, full.last_sync);
      assert.equal(lite.consumption, full.consumption);
      assert.deepEqual(lite.last_job, full.last_job);
    }
  } finally {
    fix.cleanup();
  }
});
