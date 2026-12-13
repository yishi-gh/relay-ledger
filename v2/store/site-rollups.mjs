/**
 * 站点日志增量物化表管理（`agg_meta` / `agg_hourly` / `agg_hourly_user` / `agg_15m_channel`）。
 *
 * 与 `logs` 明细同库同事务维护：
 * - 口径与 `LOCAL_FILTER` 完全一致：`log_type = 2 AND (token_name IS NULL OR token_name <> 'Model test')`；
 * - `agg_hourly` 使用 `channel_id = -1` 表示原表 `channel_id IS NULL`，读取时还原为 `null`；
 * - `agg_15m_channel` 对齐 `/api/status` 口径，使用 `COALESCE(channel_id, 0)`；
 * - 延迟分布用 256 桶稀疏对数直方图（`latency_hist` BLOB）存储在 `agg_hourly`。
 */

import {
  addLatency,
  createHistogram,
  encodeHistogram,
} from '../lib/latency-histogram.mjs';

export const ROLLUP_SCHEMA_VERSION = '1';
export const HOUR_MS = 3_600_000;
export const BUCKET_15M_MS = 900_000;
export const CHANNEL_NULL_SENTINEL = -1;

const BILLABLE_FILTER = "log_type = 2 AND (token_name IS NULL OR token_name <> 'Model test')";

export const LEGACY_WIDE_INDEXES = [
  'idx_logs_agg',
  'idx_logs_overview',
  'idx_logs_channels',
  'idx_logs_groups',
  'idx_logs_users',
];

function withTransaction(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 忽略回滚失败，保留原始异常
    }
    throw err;
  }
}

function hasTable(db, name) {
  return Boolean(
    db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function detectLogColumns(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(logs)').all().map((c) => c.name));
  return {
    hasGroupName: cols.has('group_name'),
    hasUserName: cols.has('user_name'),
  };
}

/** 创建物化聚合表与基础时间索引 `idx_logs_t`。 */
export function ensureRollupSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agg_meta (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS agg_hourly (
      hour_ms        INTEGER NOT NULL,
      channel_id     INTEGER NOT NULL,
      group_name     TEXT NOT NULL,
      model          TEXT NOT NULL,
      channel_name   TEXT,
      requests       INTEGER NOT NULL DEFAULT 0,
      cost           REAL NOT NULL DEFAULT 0,
      quota_raw      INTEGER NOT NULL DEFAULT 0,
      input_total    INTEGER NOT NULL DEFAULT 0,
      input_uncached INTEGER NOT NULL DEFAULT 0,
      cache_read     INTEGER NOT NULL DEFAULT 0,
      cache_write    INTEGER NOT NULL DEFAULT 0,
      output         INTEGER NOT NULL DEFAULT 0,
      latency_sum    INTEGER NOT NULL DEFAULT 0,
      latency_cnt    INTEGER NOT NULL DEFAULT 0,
      latency_hist   BLOB,
      last_t         INTEGER,
      PRIMARY KEY (hour_ms, channel_id, group_name, model)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS agg_hourly_user (
      hour_ms     INTEGER NOT NULL,
      user_name   TEXT NOT NULL,
      requests    INTEGER NOT NULL DEFAULT 0,
      cost        REAL NOT NULL DEFAULT 0,
      input_total INTEGER NOT NULL DEFAULT 0,
      output      INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour_ms, user_name)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS agg_15m_channel (
      bucket_ms    INTEGER NOT NULL,
      channel_id   INTEGER NOT NULL,
      group_name   TEXT NOT NULL,
      channel_name TEXT,
      requests     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bucket_ms, channel_id, group_name)
    ) WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS idx_logs_t ON logs(t_ms);
  `);
}

/** 删除已被物化表取代的 5 张宽覆盖索引，减少写入放大与冷盘读取体积。 */
export function dropLegacyWideIndexes(db) {
  for (const name of LEGACY_WIDE_INDEXES) {
    db.exec(`DROP INDEX IF EXISTS ${name}`);
  }
}

/** 刷新 `agg_meta` 中的计数、水位与时间戳摘要。 */
export function refreshAggMeta(db, now = Date.now()) {
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM logs').get();
  const rowidRow = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS r FROM logs').get();
  const minRow = db.prepare('SELECT MIN(t_ms) AS t FROM logs').get();
  const maxRow = db.prepare('SELECT MAX(t_ms) AS t FROM logs').get();
  const maxBillableRow = db.prepare('SELECT MAX(t_ms) AS t FROM logs WHERE log_type = 2').get();

  const entries = [
    ['schema_version', ROLLUP_SCHEMA_VERSION],
    ['logs_count', String(Number(countRow?.n ?? 0))],
    ['logs_max_rowid', String(Number(rowidRow?.r ?? 0))],
    ['logs_min_t', minRow?.t == null ? '' : String(Number(minRow.t))],
    ['logs_max_t', maxRow?.t == null ? '' : String(Number(maxRow.t))],
    ['logs_max_t_billable', maxBillableRow?.t == null ? '' : String(Number(maxBillableRow.t))],
    ['updated_at', String(Number(now))],
  ];

  const upsert = db.prepare(
    `INSERT INTO agg_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  for (const [key, value] of entries) {
    upsert.run(key, value);
  }
}

function buildSelectLogsSql({ hasGroupName, hasUserName, withTimeBound = false }) {
  const groupExpr = hasGroupName ? "COALESCE(group_name, '')" : "''";
  const userExpr = hasUserName ? "COALESCE(user_name, '')" : "''";
  const timeClause = withTimeBound ? ' AND t_ms >= ? AND t_ms < ?' : '';
  return `
    SELECT t_ms,
           channel_id,
           channel_name,
           ${groupExpr} AS group_name,
           COALESCE(model, '') AS model,
           ${userExpr} AS user_name,
           cost,
           quota_raw,
           input_total,
           input_uncached,
           cache_read,
           cache_write,
           output,
           latency_ms
      FROM logs
     WHERE ${BILLABLE_FILTER}${timeClause}`;
}

function accumulateRows(iter, { includeHourly = true, include15m = true } = {}) {
  const hourlyMap = includeHourly ? new Map() : null;
  const userMap = includeHourly ? new Map() : null;
  const bucket15Map = include15m ? new Map() : null;

  for (const r of iter) {
    const tMs = Number(r.t_ms);
    if (!Number.isFinite(tMs)) continue;
    const groupName = r.group_name == null ? '' : String(r.group_name);
    const chName = r.channel_name == null ? null : String(r.channel_name);
    const cost = Number(r.cost ?? 0);
    const inputTotal = Number(r.input_total ?? 0);
    const output = Number(r.output ?? 0);

    if (includeHourly) {
      const hourMs = Math.floor(tMs / HOUR_MS) * HOUR_MS;
      const chHourly = r.channel_id == null ? CHANNEL_NULL_SENTINEL : Number(r.channel_id);
      const model = r.model == null ? '' : String(r.model);
      const hKey = `${hourMs}\0${chHourly}\0${groupName}\0${model}`;
      let h = hourlyMap.get(hKey);
      if (!h) {
        h = {
          hour_ms: hourMs,
          channel_id: chHourly,
          group_name: groupName,
          model,
          channel_name: chName,
          requests: 0,
          cost: 0,
          quota_raw: 0,
          input_total: 0,
          input_uncached: 0,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          latency_sum: 0,
          latency_cnt: 0,
          hist: createHistogram(),
          last_t: tMs,
        };
        hourlyMap.set(hKey, h);
      } else {
        if (chName !== null && (h.channel_name === null || chName > h.channel_name)) {
          h.channel_name = chName;
        }
        if (tMs > h.last_t) h.last_t = tMs;
      }
      h.requests += 1;
      h.cost += cost;
      h.quota_raw += Number(r.quota_raw ?? 0);
      h.input_total += inputTotal;
      h.input_uncached += Number(r.input_uncached ?? 0);
      h.cache_read += Number(r.cache_read ?? 0);
      h.cache_write += Number(r.cache_write ?? 0);
      h.output += output;
      if (r.latency_ms != null) {
        const lms = Number(r.latency_ms);
        if (Number.isFinite(lms)) {
          h.latency_sum += lms;
          const bucket = addLatency(h.hist, lms);
          if (bucket >= 0) h.latency_cnt += 1;
        }
      }

      const userName = r.user_name == null ? '' : String(r.user_name);
      const uKey = `${hourMs}\0${userName}`;
      let u = userMap.get(uKey);
      if (!u) {
        u = {
          hour_ms: hourMs,
          user_name: userName,
          requests: 0,
          cost: 0,
          input_total: 0,
          output: 0,
        };
        userMap.set(uKey, u);
      }
      u.requests += 1;
      u.cost += cost;
      u.input_total += inputTotal;
      u.output += output;
    }

    if (include15m) {
      const bucketMs = Math.floor(tMs / BUCKET_15M_MS) * BUCKET_15M_MS;
      const ch15 = r.channel_id == null ? 0 : Number(r.channel_id);
      const bKey = `${bucketMs}\0${ch15}\0${groupName}`;
      let b = bucket15Map.get(bKey);
      if (!b) {
        b = {
          bucket_ms: bucketMs,
          channel_id: ch15,
          group_name: groupName,
          channel_name: chName,
          requests: 0,
        };
        bucket15Map.set(bKey, b);
      } else if (chName !== null && (b.channel_name === null || chName > b.channel_name)) {
        b.channel_name = chName;
      }
      b.requests += 1;
    }
  }

  return { hourlyMap, userMap, bucket15Map };
}

function insertHourlyMaps(db, { hourlyMap, userMap }) {
  const insHourly = db.prepare(`
    INSERT INTO agg_hourly (
      hour_ms, channel_id, group_name, model, channel_name,
      requests, cost, quota_raw, input_total, input_uncached,
      cache_read, cache_write, output, latency_sum, latency_cnt,
      latency_hist, last_t
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const h of hourlyMap.values()) {
    insHourly.run(
      h.hour_ms,
      h.channel_id,
      h.group_name,
      h.model,
      h.channel_name,
      h.requests,
      h.cost,
      h.quota_raw,
      h.input_total,
      h.input_uncached,
      h.cache_read,
      h.cache_write,
      h.output,
      h.latency_sum,
      h.latency_cnt,
      encodeHistogram(h.hist),
      h.last_t,
    );
  }

  const insUser = db.prepare(`
    INSERT INTO agg_hourly_user (hour_ms, user_name, requests, cost, input_total, output)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const u of userMap.values()) {
    insUser.run(u.hour_ms, u.user_name, u.requests, u.cost, u.input_total, u.output);
  }
}

function insert15mMap(db, bucket15Map) {
  const ins15 = db.prepare(`
    INSERT INTO agg_15m_channel (bucket_ms, channel_id, group_name, channel_name, requests)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const b of bucket15Map.values()) {
    ins15.run(b.bucket_ms, b.channel_id, b.group_name, b.channel_name, b.requests);
  }
}

/** 按指定小时桶覆盖重算 `agg_hourly` 与 `agg_hourly_user`。 */
export function recomputeHours(db, hourMsList) {
  const hours = [...new Set(
    (hourMsList ?? [])
      .map(Number)
      .filter(Number.isFinite)
      .map((ms) => Math.floor(ms / HOUR_MS) * HOUR_MS),
  )].sort((a, b) => a - b);
  if (hours.length === 0) return;

  const cols = detectLogColumns(db);
  const selectSql = buildSelectLogsSql({ ...cols, withTimeBound: true });

  withTransaction(db, () => {
    const delHourly = db.prepare('DELETE FROM agg_hourly WHERE hour_ms = ?');
    const delUser = db.prepare('DELETE FROM agg_hourly_user WHERE hour_ms = ?');
    const sel = db.prepare(selectSql);
    for (const hourMs of hours) {
      delHourly.run(hourMs);
      delUser.run(hourMs);
      const { hourlyMap, userMap } = accumulateRows(sel.iterate(hourMs, hourMs + HOUR_MS), {
        includeHourly: true,
        include15m: false,
      });
      insertHourlyMaps(db, { hourlyMap, userMap });
    }
  });
}

/** 按指定 15 分钟桶覆盖重算 `agg_15m_channel`。 */
export function recomputeBuckets15m(db, bucketMsList) {
  const buckets = [...new Set(
    (bucketMsList ?? [])
      .map(Number)
      .filter(Number.isFinite)
      .map((ms) => Math.floor(ms / BUCKET_15M_MS) * BUCKET_15M_MS),
  )].sort((a, b) => a - b);
  if (buckets.length === 0) return;

  const { hasGroupName } = detectLogColumns(db);
  const groupExpr = hasGroupName ? "COALESCE(group_name, '')" : "''";

  withTransaction(db, () => {
    const del15 = db.prepare('DELETE FROM agg_15m_channel WHERE bucket_ms = ?');
    const sel = db.prepare(`
      SELECT COALESCE(channel_id, 0) AS channel_id,
             ${groupExpr} AS group_name,
             MAX(channel_name) AS channel_name,
             COUNT(*) AS requests
        FROM logs
       WHERE ${BILLABLE_FILTER} AND t_ms >= ? AND t_ms < ?
       GROUP BY COALESCE(channel_id, 0), ${groupExpr}
    `);
    const ins = db.prepare(`
      INSERT INTO agg_15m_channel (bucket_ms, channel_id, group_name, channel_name, requests)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const bucketMs of buckets) {
      del15.run(bucketMs);
      for (const r of sel.all(bucketMs, bucketMs + BUCKET_15M_MS)) {
        ins.run(
          bucketMs,
          Number(r.channel_id ?? 0),
          r.group_name == null ? '' : String(r.group_name),
          r.channel_name == null ? null : String(r.channel_name),
          Number(r.requests ?? 0),
        );
      }
    }
  });
}

function readMetaMap(db) {
  const rows = db.prepare('SELECT key, value FROM agg_meta').all();
  const map = new Map();
  for (const r of rows) map.set(r.key, r.value);
  return map;
}

function parseNullableNum(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * 只读检查当前数据库物化表是否就绪且与 `logs` 同步。
 * 只比对 `MAX(rowid)` 与 `MIN(t_ms)`（`O(1)` / `O(log N)`），不执行全表 `COUNT(*)`。
 */
export function readRollupState(db) {
  try {
    const metaMap = readMetaMap(db);
    if (metaMap.get('schema_version') !== ROLLUP_SCHEMA_VERSION) {
      return { ready: false, meta: null };
    }
    const maxRowid = Number(db.prepare('SELECT COALESCE(MAX(rowid), 0) AS r FROM logs').get()?.r ?? 0);
    const metaMaxRowid = parseNullableNum(metaMap.get('logs_max_rowid'));
    if (metaMaxRowid === null || metaMaxRowid !== maxRowid) {
      return { ready: false, meta: null };
    }
    const minT = db.prepare('SELECT MIN(t_ms) AS t FROM logs').get()?.t ?? null;
    const normalizedMinT = typeof minT === 'number' && Number.isFinite(minT) ? minT : null;
    const metaMinT = parseNullableNum(metaMap.get('logs_min_t'));
    if (metaMinT !== normalizedMinT) {
      return { ready: false, meta: null };
    }
    return {
      ready: true,
      meta: {
        count: Number(metaMap.get('logs_count') ?? 0),
        maxRowid: metaMaxRowid,
        minT: metaMinT,
        maxT: parseNullableNum(metaMap.get('logs_max_t')),
        maxTBillable: parseNullableNum(metaMap.get('logs_max_t_billable')),
        updatedAt: parseNullableNum(metaMap.get('updated_at')),
      },
    };
  } catch (err) {
    if (/no such table/i.test(String(err?.message ?? ''))) {
      return { ready: false, meta: null };
    }
    throw err;
  }
}

/**
 * 若物化表缺失或与 `logs` 不一致，则在单事务内全量重建并清理旧的 5 张宽索引；
 * 已同步时立即返回（不重复写库）。
 */
export function syncAllRollups(db) {
  ensureRollupSchema(db);
  const state = readRollupState(db);
  if (state.ready) {
    // 还要检查 logs_count，防止仅靠 rowid 与 min_t 未检出的局部删改
    const actualCount = Number(db.prepare('SELECT COUNT(*) AS n FROM logs').get()?.n ?? 0);
    if (actualCount === state.meta.count) {
      dropLegacyWideIndexes(db);
      return { rebuilt: false, rows: actualCount };
    }
  }

  const cols = detectLogColumns(db);
  const selectSql = buildSelectLogsSql({ ...cols, withTimeBound: false });

  return withTransaction(db, () => {
    db.exec('DELETE FROM agg_hourly; DELETE FROM agg_hourly_user; DELETE FROM agg_15m_channel;');
    const sel = db.prepare(selectSql);
    const { hourlyMap, userMap, bucket15Map } = accumulateRows(sel.iterate(), {
      includeHourly: true,
      include15m: true,
    });
    insertHourlyMaps(db, { hourlyMap, userMap });
    insert15mMap(db, bucket15Map);
    refreshAggMeta(db);
    dropLegacyWideIndexes(db);
    return {
      rebuilt: true,
      hourlyRows: hourlyMap.size,
      userRows: userMap.size,
      bucket15Rows: bucket15Map.size,
    };
  });
}

/**
 * 清理已归档时间段对应的物化行并刷新 `agg_meta`，防止与 `logs_daily` 重复计费。
 */
export function pruneRollupsBefore(db, fromMs, toMs) {
  if (!hasTable(db, 'agg_hourly') || !hasTable(db, 'agg_meta')) return;
  withTransaction(db, () => {
    db.prepare('DELETE FROM agg_hourly WHERE hour_ms BETWEEN ? AND ?').run(fromMs, toMs);
    db.prepare('DELETE FROM agg_hourly_user WHERE hour_ms BETWEEN ? AND ?').run(fromMs, toMs);
    db.prepare('DELETE FROM agg_15m_channel WHERE bucket_ms BETWEEN ? AND ?').run(fromMs, toMs);
    refreshAggMeta(db);
  });
}
