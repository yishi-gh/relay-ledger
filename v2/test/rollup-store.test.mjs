import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { LOGS_SCHEMA, openLogsDb, insertLogs } from '../store/site-logs.mjs';
import {
  BUCKET_15M_MS,
  CHANNEL_NULL_SENTINEL,
  HOUR_MS,
  LEGACY_WIDE_INDEXES,
  readRollupState,
} from '../store/site-rollups.mjs';
import { splitAlignedRange } from '../lib/api-rollups.mjs';
import { runRollup } from '../jobs/rollup-logs.mjs';
import { formatLocal } from '../lib/time.mjs';

function makeTempDir(prefix = 'relay-rollup-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLogRow(overrides) {
  const tMs = overrides.t_ms ?? 1_760_000_000_000;
  return {
    req_id: overrides.req_id ?? `req-${tMs}`,
    ck: overrides.ck ?? null,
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
    input_total: 100,
    input_uncached: 80,
    cache_read: 20,
    cache_write: 0,
    output: 50,
    token_semantic: 'v1',
    cost: 0.1,
    cost_original: 0.1,
    rate_multiplier: 1,
    billing_mode: 'quota',
    currency: 'USD',
    quota_raw: 50_000,
    latency_ms: 200,
    first_token_ms: null,
    log_type: 2,
    content: null,
    src_file: null,
    src_mtime: null,
    ingested_at: tMs,
    raw_json: '{}',
    ...overrides,
  };
}

test('openLogsDb 开启 WAL、初始化物化表并清理历史 5 张宽索引', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'site.db');
  let db = null;
  try {
    const legacy = new DatabaseSync(file);
    legacy.exec(LOGS_SCHEMA);
    legacy.exec(`
      CREATE INDEX idx_logs_agg ON logs (log_type, t_ms, token_name);
      CREATE INDEX idx_logs_overview ON logs (t_ms, channel_id);
      CREATE INDEX idx_logs_channels ON logs (t_ms, model);
      CREATE INDEX idx_logs_groups ON logs (t_ms, group_name);
      CREATE INDEX idx_logs_users ON logs (t_ms, user_name);
    `);
    legacy.prepare(`
      INSERT INTO logs (
        req_id, site, source_kind, input_format, t_ms, t_local,
        channel_id, channel_name, group_name, user_name, token_name, model,
        quota_raw, cost, input_total, input_uncached, cache_read, output, latency_ms, log_type, raw_json
      ) VALUES ('legacy-1', 's', 'k', 'f', ?, '2026-10-15 00:00:00', 10, 'ch-a', 'g1', 'u1', 'tok', 'gpt-4o', 1000, 0.25, 100, 80, 20, 50, 320, 2, '{}')
    `).run(1_760_000_000_000);
    legacy.close();

    db = openLogsDb(file);

    const journal = db.prepare('PRAGMA journal_mode').get();
    assert.equal(String(journal.journal_mode).toLowerCase(), 'wal');

    const indexes = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => r.name),
    );
    assert.ok(indexes.has('idx_logs_t'));
    for (const oldIdx of LEGACY_WIDE_INDEXES) {
      assert.equal(indexes.has(oldIdx), false, `应移除旧宽索引 ${oldIdx}`);
    }

    const state = readRollupState(db);
    assert.equal(state.ready, true);
    assert.equal(state.meta.count, 1);

    const hourly = db.prepare('SELECT * FROM agg_hourly').all();
    assert.equal(hourly.length, 1);
    assert.equal(hourly[0].requests, 1);
    assert.equal(hourly[0].model, 'gpt-4o');
    assert.equal(hourly[0].channel_name, 'ch-a');
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('insertLogs 同事务增量维护物化表，并正确处理 NULL channel 与 fp: 指纹替换', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'site.db');
  let db = null;
  try {
    const raw = new DatabaseSync(file);
    raw.exec(LOGS_SCHEMA);
    raw.close();

    db = openLogsDb(file);

    const h0 = Math.floor(1_760_000_000_000 / HOUR_MS) * HOUR_MS;
    insertLogs(db, [
      makeLogRow({
        req_id: 'r1',
        t_ms: h0 + 10_000,
        channel_id: null,
        channel_name: null,
        group_name: 'default',
        user_name: 'alice',
        token_name: 'prod',
        model: 'm1',
        quota_raw: 500_000,
        cost: 1.0,
        input_total: 200,
        input_uncached: 150,
        cache_read: 50,
        output: 100,
        latency_ms: 100,
        log_type: 2,
      }),
      makeLogRow({
        req_id: 'r2',
        t_ms: h0 + 20_000,
        channel_id: 1,
        channel_name: 'ch-1',
        token_name: 'Model test',
        cost: 9.9,
        log_type: 2,
      }),
      makeLogRow({
        req_id: 'r3',
        t_ms: h0 + 30_000,
        channel_id: 1,
        channel_name: 'ch-1',
        token_name: 'prod',
        cost: 5.0,
        log_type: 1,
      }),
      makeLogRow({
        req_id: 'fp:abc',
        ck: 'abc',
        t_ms: h0 + 40_000,
        channel_id: 2,
        channel_name: 'ch-2',
        group_name: 'vip',
        user_name: 'bob',
        model: 'm2',
        quota_raw: 100_000,
        cost: 0.2,
        input_total: 80,
        input_uncached: 80,
        cache_read: 0,
        output: 40,
        latency_ms: 200,
        log_type: 2,
      }),
    ]);

    let rows = db.prepare('SELECT * FROM agg_hourly ORDER BY channel_id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].channel_id, CHANNEL_NULL_SENTINEL);
    assert.equal(rows[0].requests, 1);
    assert.equal(rows[0].cost, 1.0);
    assert.equal(rows[1].channel_id, 2);
    assert.equal(rows[1].requests, 1);

    const b15 = db.prepare('SELECT * FROM agg_15m_channel ORDER BY channel_id').all();
    assert.equal(b15.length, 2);
    assert.equal(b15[0].channel_id, 0);
    assert.equal(b15[0].requests, 1);

    // 同指纹用真实 req_id 覆盖到下一小时：旧小时应重算清理，新小时应记录新值，不能双倍计费
    const h1 = h0 + HOUR_MS;
    const rep = insertLogs(db, [
      makeLogRow({
        req_id: 'real-req-abc',
        ck: 'abc',
        t_ms: h1 + 5_000,
        channel_id: 2,
        channel_name: 'ch-2',
        group_name: 'vip',
        user_name: 'bob',
        model: 'm2',
        quota_raw: 150_000,
        cost: 0.3,
        input_total: 90,
        input_uncached: 90,
        cache_read: 0,
        output: 50,
        latency_ms: 250,
        log_type: 2,
      }),
    ]);
    assert.equal(rep.replaced, 1);

    rows = db.prepare('SELECT hour_ms, channel_id, cost, requests FROM agg_hourly ORDER BY hour_ms, channel_id').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].hour_ms, h0);
    assert.equal(rows[0].channel_id, CHANNEL_NULL_SENTINEL);
    assert.equal(rows[1].hour_ms, h1);
    assert.equal(rows[1].channel_id, 2);
    assert.ok(Math.abs(rows[1].cost - 0.3) < 1e-9);

    const state = readRollupState(db);
    assert.equal(state.ready, true);
    assert.equal(state.meta.count, 4);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readRollupState 能识别绕过写入口造成的失步，runRollup 同步裁剪物化行', () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'site.db');
  const dashboardFile = path.join(dir, 'dashboard.db');
  let db = null;
  try {
    const raw = new DatabaseSync(file);
    raw.exec(LOGS_SCHEMA);
    raw.close();

    db = openLogsDb(file);

    const oldDayMs = Date.parse('2024-01-01T00:00:00+08:00') + 2 * HOUR_MS;
    const recentMs = Date.now() - 10_000;

    insertLogs(db, [
      makeLogRow({
        req_id: 'old-1',
        t_ms: oldDayMs,
        channel_id: 5,
        channel_name: 'ch-old',
        cost: 2.0,
        latency_ms: 150,
      }),
      makeLogRow({
        req_id: 'recent-1',
        t_ms: recentMs,
        channel_id: 5,
        channel_name: 'ch-recent',
        cost: 3.0,
        latency_ms: 180,
      }),
    ]);

    assert.equal(readRollupState(db).ready, true);
    db.close();
    db = null;

    const res = runRollup({
      dbFile: file,
      dashboardDbFile: dashboardFile,
      keepDays: 1,
      site: 'test-site',
      now: Date.now,
      log: () => {},
      errorLog: () => {},
    });
    assert.equal(res.days, 1);

    db = openLogsDb(file);
    const afterRollup = db.prepare('SELECT COUNT(*) AS n, SUM(cost) AS c FROM agg_hourly').get();
    assert.equal(afterRollup.n, 1);
    assert.ok(Math.abs(afterRollup.c - 3.0) < 1e-9);
    assert.equal(readRollupState(db).ready, true);

    db.prepare(`
      INSERT INTO logs (req_id, site, source_kind, input_format, t_ms, t_local, log_type, cost, raw_json)
      VALUES ('bypass-1', 's', 'k', 'f', ?, '2026-10-15 00:00:00', 2, 1.0, '{}')
    `).run(recentMs + 1000);
    assert.equal(readRollupState(db).ready, false);
  } finally {
    db?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('splitAlignedRange 正确拆分对齐区间与边界切片', () => {
  const h = HOUR_MS;
  assert.deepEqual(splitAlignedRange(10 * h, 15 * h - 1, h), {
    fullFrom: 10 * h,
    fullTo: 14 * h,
    slices: [],
  });

  assert.deepEqual(splitAlignedRange(10 * h + 123, 13 * h + 456, h), {
    fullFrom: 11 * h,
    fullTo: 12 * h,
    slices: [
      { from: 10 * h + 123, to: 11 * h - 1 },
      { from: 13 * h, to: 13 * h + 456 },
    ],
  });

  assert.deepEqual(splitAlignedRange(10 * h + 10, 10 * h + 500, h), {
    fullFrom: null,
    fullTo: null,
    slices: [{ from: 10 * h + 10, to: 10 * h + 500 }],
  });

  assert.deepEqual(splitAlignedRange(10 * BUCKET_15M_MS, 10 * BUCKET_15M_MS, BUCKET_15M_MS), {
    fullFrom: null,
    fullTo: null,
    slices: [{ from: 10 * BUCKET_15M_MS, to: 10 * BUCKET_15M_MS }],
  });
});
