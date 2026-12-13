/**
 * 站点日志库 `db/sites/<site>.db` 的 `logs` 表读写原语。
 *
 * - 表结构以现有库为准（37 列，`req_id` 为主键）；这里只读不建、不补列、不 DROP。
 * - 去重键与 v1 `tools/lib/db/ingest.mjs` 一致：`req_id` 主键；无请求 ID 的行用
 *   `fp:<ck>`（内容指纹）兜底。带请求 ID 的行入库后，若库里已有同指纹的 `fp:` 行则删掉它，
 *   避免同一笔消费因来源不同留两行。
 * - 写入模式开启 WAL 并同步维护增量物化表（`agg_meta`/`agg_hourly`/`agg_hourly_user`/`agg_15m_channel`）。
 * - `LOGS_SCHEMA` 只是现有表结构的快照，供测试建临时库与首次空库初始化使用。
 */

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import {
  BUCKET_15M_MS,
  ensureRollupSchema,
  HOUR_MS,
  readRollupState,
  recomputeBuckets15m,
  recomputeHours,
  refreshAggMeta,
  syncAllRollups,
} from './site-rollups.mjs';

/** 现有 `logs` 表的列（顺序即插入顺序） */
export const LOGS_COLUMNS = [
  'req_id',
  'ck',
  'site',
  'source_kind',
  'input_format',
  't_ms',
  't_local',
  'user_name',
  'token_name',
  'group_name',
  'channel_id',
  'channel_name',
  'model',
  'endpoint',
  'is_stream',
  'reasoning_effort',
  'ip',
  'input_total',
  'input_uncached',
  'cache_read',
  'cache_write',
  'output',
  'token_semantic',
  'cost',
  'cost_original',
  'rate_multiplier',
  'billing_mode',
  'currency',
  'quota_raw',
  'latency_ms',
  'first_token_ms',
  'log_type',
  'content',
  'src_file',
  'src_mtime',
  'ingested_at',
  'raw_json',
];

/** 现有表结构快照（37 列），只用于测试建临时库与首次空库初始化 */
export const LOGS_SCHEMA = `CREATE TABLE logs (
  req_id           TEXT PRIMARY KEY,
  ck               TEXT,
  site             TEXT NOT NULL,
  source_kind      TEXT NOT NULL,
  input_format     TEXT NOT NULL,
  t_ms             INTEGER NOT NULL,
  t_local          TEXT NOT NULL,
  user_name        TEXT,
  token_name       TEXT,
  group_name       TEXT,
  channel_id       INTEGER,
  channel_name     TEXT,
  model            TEXT,
  endpoint         TEXT,
  is_stream        INTEGER,
  reasoning_effort TEXT,
  ip               TEXT,
  input_total      INTEGER,
  input_uncached   INTEGER,
  cache_read       INTEGER,
  cache_write      INTEGER,
  output           INTEGER,
  token_semantic   TEXT,
  cost             REAL,
  cost_original    REAL,
  rate_multiplier  REAL,
  billing_mode     TEXT,
  currency         TEXT DEFAULT 'USD',
  quota_raw        INTEGER,
  latency_ms       INTEGER,
  first_token_ms   INTEGER,
  log_type         INTEGER,
  content          TEXT,
  src_file         TEXT,
  src_mtime        INTEGER,
  ingested_at      INTEGER,
  raw_json         TEXT NOT NULL
)`;

/**
 * 兼容导出名：确保物化表结构与 `idx_logs_t` 就绪，并同步现有明细。
 */
export function ensureAggIndexes(db) {
  ensureRollupSchema(db);
  syncAllRollups(db);
}

/**
 * 打开站点库。库文件不存在或没有 `logs` 表时直接报错，不建库、不改表。
 * 写入模式下开启 WAL 并同步增量物化表（已同步时 O(1) 返回）。
 * @param {string} file
 * @param {{readOnly?: boolean}} [options]
 */
export function openLogsDb(file, { readOnly = false } = {}) {
  if (!fs.existsSync(file)) throw new Error(`站点库不存在：${file}`);
  const db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    const table = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'logs'").get();
    if (!table) throw new Error(`站点库里没有 logs 表：${file}`);
    if (!readOnly) {
      try {
        const mode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '').toLowerCase();
        if (mode !== 'wal') db.exec('PRAGMA journal_mode = WAL');
        db.exec('PRAGMA synchronous = NORMAL');
      } catch {
        // 只读或不支持 WAL 的文件系统退回默认日志模式
      }
      syncAllRollups(db);
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** 库里最后一条日志的时间（毫秒），空库返回 null */
export function readLastLogTime(db) {
  const row = db.prepare('SELECT MAX(t_ms) AS t FROM logs').get();
  const t = row?.t;
  return typeof t === 'number' && Number.isFinite(t) ? t : t == null ? null : Number(t);
}

/** `logs` 总行数 */
export function countLogs(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM logs').get().n);
}

/** 给定 req_id 里已存在的数量（dry-run 统计「会跳过多少行」用） */
export function countExistingLogs(db, reqIds) {
  const ids = [...new Set((reqIds ?? []).map((v) => String(v ?? '')).filter(Boolean))];
  if (ids.length === 0) return 0;
  const stmt = db.prepare('SELECT 1 AS ok FROM logs WHERE req_id = ?');
  let found = 0;
  for (const id of ids) if (stmt.get(id)) found++;
  return found;
}

function insertSql() {
  const cols = LOGS_COLUMNS.join(', ');
  const marks = LOGS_COLUMNS.map(() => '?').join(', ');
  return `INSERT INTO logs (${cols}) VALUES (${marks}) ON CONFLICT(req_id) DO NOTHING`;
}

/**
 * 幂等写入一批行（同一批跑两次，第二次插入 0），并在同一事务内增量更新物化表。
 *
 * @returns {{inserted: number, replaced: number, skipped: number}}
 *   inserted = 成功 INSERT 的行数（含替换指纹行的行）；replaced = 其中替换掉旧 `fp:` 行的行数；
 *   skipped  = 因 req_id 已存在而跳过的行数。净新增行数 = inserted - replaced。
 */
export function insertLogs(db, rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return { inserted: 0, replaced: 0, skipped: 0 };

  const wasReady = readRollupState(db).ready;
  const ins = db.prepare(insertSql());
  const selFpTime = db.prepare('SELECT t_ms, log_type FROM logs WHERE req_id = ?');
  const delFp = db.prepare('DELETE FROM logs WHERE req_id = ?');
  let inserted = 0;
  let replaced = 0;
  let skipped = 0;
  const affectedHours = new Set();
  const affectedBuckets15 = new Set();

  const markTime = (tMs) => {
    const n = Number(tMs);
    if (!Number.isFinite(n)) return;
    affectedHours.add(Math.floor(n / HOUR_MS) * HOUR_MS);
    affectedBuckets15.add(Math.floor(n / BUCKET_15M_MS) * BUCKET_15M_MS);
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of list) {
      const values = LOGS_COLUMNS.map((c) => (row[c] === undefined ? null : row[c]));
      const changes = Number(ins.run(...values).changes);
      if (changes === 0) {
        skipped++;
        continue;
      }
      inserted++;
      if (Number(row.log_type) === 2) markTime(row.t_ms);
      const reqId = String(row.req_id ?? '');
      const ck = row.ck == null ? '' : String(row.ck);
      // 带请求 ID 的行取代先落库的同内容指纹行（v1 ingest 的同一行为）
      if (ck && reqId && !reqId.startsWith('fp:')) {
        const fpId = `fp:${ck}`;
        const existingFp = wasReady ? selFpTime.get(fpId) : null;
        const removed = Number(delFp.run(fpId).changes);
        if (removed > 0) {
          replaced++;
          if (existingFp && Number(existingFp.log_type) === 2) markTime(existingFp.t_ms);
        }
      }
    }

    if (inserted > 0) {
      if (wasReady) {
        if (affectedHours.size > 0) {
          recomputeHours(db, [...affectedHours]);
          recomputeBuckets15m(db, [...affectedBuckets15]);
        }
        refreshAggMeta(db);
      } else {
        syncAllRollups(db);
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { inserted, replaced, skipped };
}
