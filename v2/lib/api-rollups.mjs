/**
 * 基于站点物化表（`agg_hourly` / `agg_hourly_user` / `agg_15m_channel`）的高速聚合查询。
 *
 * - 将任意 `[from, to]` 区间拆为「对齐的完整物化桶区间 + 至多首尾两个微切片」；
 * - 整桶区间直读百 KB 级 `WITHOUT ROWID` 聚合表，边界未对齐的残缺首尾才回查 `logs`（走 `idx_logs_t`）；
 * - 若站点库尚未生成或未同步物化表（如旧测试临时库），自动退回修复双排序后的原始 SQL。
 */

import {
  addLatency,
  createHistogram,
  histogramPercentiles,
  mergeHistogramBlob,
} from './latency-histogram.mjs';
import {
  BUCKET_15M_MS,
  CHANNEL_NULL_SENTINEL,
  HOUR_MS,
} from '../store/site-rollups.mjs';
import { DAY_MS, TZ_OFFSET_MS, dayKey, formatLocal } from './time.mjs';

const LOCAL_FILTER = "log_type = 2 AND (token_name IS NULL OR token_name <> 'Model test')";

/**
 * 修正 SQLite 窗口函数双重全量排序缺陷：
 * `COUNT(*) OVER (... ORDER BY latency_ms ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`
 * 与 `ROW_NUMBER() OVER (... ORDER BY latency_ms)` 共用同一组排序，只建一次 Temp B-Tree。
 */
export function latencyPercentileSql({ partitionBy = null, keyAlias = null } = {}) {
  const keyColumn = partitionBy ? (keyAlias ?? partitionBy) : '';
  const rankedKey = partitionBy
    ? (keyAlias ? `${partitionBy} AS ${keyAlias}` : partitionBy)
    : '';
  const partition = partitionBy ? `PARTITION BY ${partitionBy} ` : '';
  const groupColumn = partitionBy ? `${keyColumn}, ` : '';
  const groupBy = partitionBy ? `\n       GROUP BY ${keyColumn}` : '';
  const orderBy = partitionBy ? `\n      ORDER BY ${keyColumn}` : '';
  return `
    WITH ranked AS (
      SELECT ${rankedKey ? `${rankedKey}, ` : ''}latency_ms,
             ROW_NUMBER() OVER (${partition}ORDER BY latency_ms) - 1 AS rn,
             COUNT(*) OVER (${partition}ORDER BY latency_ms ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS cnt
        FROM logs
       WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ? AND latency_ms IS NOT NULL
    ),
    bounds AS (
      SELECT ${groupColumn}cnt, rn, latency_ms,
             CAST((cnt - 1) * 0.5 AS INTEGER) AS i50,
             CAST((cnt - 1) * 0.95 AS INTEGER) AS i95
        FROM ranked
    ),
    picked AS (
      SELECT ${groupColumn}MAX(cnt) AS cnt,
             MAX(CASE WHEN rn = i50 THEN latency_ms END) AS lo50,
             MAX(CASE WHEN rn = i50 + 1 THEN latency_ms END) AS hi50,
             MAX(CASE WHEN rn = i95 THEN latency_ms END) AS lo95,
             MAX(CASE WHEN rn = i95 + 1 THEN latency_ms END) AS hi95,
             MAX(i50) AS i50,
             MAX(i95) AS i95
        FROM bounds
       WHERE rn IN (i50, i50 + 1, i95, i95 + 1)${groupBy}
    )
    SELECT ${groupColumn}cnt,
           CASE WHEN cnt IS NULL OR cnt = 0 THEN NULL
                WHEN hi50 IS NULL THEN lo50
                ELSE CAST(FLOOR((lo50 + (hi50 - lo50) * ((cnt - 1) * 0.5 - i50)) * 10 + 0.5) AS INTEGER) / 10.0
           END AS p50,
           CASE WHEN cnt IS NULL OR cnt = 0 THEN NULL
                WHEN hi95 IS NULL THEN lo95
                ELSE CAST(FLOOR((lo95 + (hi95 - lo95) * ((cnt - 1) * 0.95 - i95)) * 10 + 0.5) AS INTEGER) / 10.0
           END AS p95
      FROM picked${orderBy}`;
}

export const OVERVIEW_LATENCY_SQL = latencyPercentileSql();
export const CHANNEL_LATENCY_SQL = latencyPercentileSql({ partitionBy: 'channel_id' });

/** 将毫秒闭区间 `[from, to]` 拆分为对齐整桶区间 `[fullFrom, fullTo]` 与首尾残缺切片。 */
export function splitAlignedRange(from, to, stepMs) {
  const startBucket = Math.floor(from / stepMs) * stepMs;
  const fullFrom = from === startBucket ? startBucket : startBucket + stepMs;
  const endBucket = Math.floor(to / stepMs) * stepMs;
  const fullTo = to >= endBucket + stepMs - 1 ? endBucket : endBucket - stepMs;
  if (fullFrom <= fullTo) {
    const slices = [];
    if (from < fullFrom) slices.push({ from, to: fullFrom - 1 });
    const rightStart = fullTo + stepMs;
    if (rightStart <= to) slices.push({ from: rightStart, to });
    return { fullFrom, fullTo, slices };
  }
  return { fullFrom: null, fullTo: null, slices: [{ from, to }] };
}

function restoreChannelId(raw) {
  if (raw == null) return null;
  const n = Number(raw);
  return n === CHANNEL_NULL_SENTINEL ? null : n;
}

function maxChannelName(current, candidate) {
  if (candidate == null) return current;
  const text = String(candidate);
  if (current == null || text > current) return text;
  return current;
}

function beijingDayBucketLabel(ms) {
  return dayKey(ms);
}

function beijingHourBucketLabel(hourMs) {
  return `${formatLocal(hourMs).slice(0, 13)}:00`;
}

/** 汇总总览区间指标与延迟分位数。 */
export function queryOverviewMetrics(source, range, rollupReady) {
  if (!rollupReady) {
    const agg = source.prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(quota_raw), 0) AS quota,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(input_uncached), 0) AS input_uncached,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(cache_write), 0) AS cache_write,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?`,
    ).get(range.from, range.to);
    const latency = source.prepare(OVERVIEW_LATENCY_SQL).get(range.from, range.to);
    return {
      requests: agg?.requests ?? 0,
      revenue: agg?.revenue ?? 0,
      quota: agg?.quota ?? 0,
      input_total: agg?.input_total ?? 0,
      input_uncached: agg?.input_uncached ?? 0,
      cache_read: agg?.cache_read ?? 0,
      cache_write: agg?.cache_write ?? 0,
      output: agg?.output ?? 0,
      latency: {
        p50: latency?.p50 ?? null,
        p95: latency?.p95 ?? null,
        count: latency?.cnt ?? 0,
      },
    };
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  let requests = 0;
  let revenue = 0;
  let quota = 0;
  let inputTotal = 0;
  let inputUncached = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let latencySum = 0;
  let latencyCnt = 0;
  const hist = createHistogram();

  if (split.fullFrom !== null) {
    const row = source.prepare(
      `SELECT COALESCE(SUM(requests), 0) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(quota_raw), 0) AS quota,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(input_uncached), 0) AS input_uncached,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(cache_write), 0) AS cache_write,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(latency_sum), 0) AS latency_sum,
              COALESCE(SUM(latency_cnt), 0) AS latency_cnt
         FROM agg_hourly
        WHERE hour_ms BETWEEN ? AND ?`,
    ).get(split.fullFrom, split.fullTo);
    requests += Number(row?.requests ?? 0);
    revenue += Number(row?.revenue ?? 0);
    quota += Number(row?.quota ?? 0);
    inputTotal += Number(row?.input_total ?? 0);
    inputUncached += Number(row?.input_uncached ?? 0);
    cacheRead += Number(row?.cache_read ?? 0);
    cacheWrite += Number(row?.cache_write ?? 0);
    output += Number(row?.output ?? 0);
    latencySum += Number(row?.latency_sum ?? 0);
    latencyCnt += Number(row?.latency_cnt ?? 0);

    const histStmt = source.prepare(
      'SELECT latency_hist FROM agg_hourly WHERE hour_ms BETWEEN ? AND ? AND latency_hist IS NOT NULL',
    );
    for (const r of histStmt.iterate(split.fullFrom, split.fullTo)) {
      mergeHistogramBlob(hist, r.latency_hist);
    }
  }

  if (split.slices.length > 0) {
    const sliceStmt = source.prepare(
      `SELECT cost, quota_raw, input_total, input_uncached, cache_read, cache_write, output, latency_ms
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?`,
    );
    for (const slice of split.slices) {
      for (const r of sliceStmt.iterate(slice.from, slice.to)) {
        requests += 1;
        revenue += Number(r.cost ?? 0);
        quota += Number(r.quota_raw ?? 0);
        inputTotal += Number(r.input_total ?? 0);
        inputUncached += Number(r.input_uncached ?? 0);
        cacheRead += Number(r.cache_read ?? 0);
        cacheWrite += Number(r.cache_write ?? 0);
        output += Number(r.output ?? 0);
        if (r.latency_ms != null) {
          const lms = Number(r.latency_ms);
          if (Number.isFinite(lms)) {
            latencySum += lms;
            if (addLatency(hist, lms) >= 0) latencyCnt += 1;
          }
        }
      }
    }
  }

  return {
    requests,
    revenue,
    quota,
    input_total: inputTotal,
    input_uncached: inputUncached,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    latency: histogramPercentiles(hist, { count: latencyCnt, sum: latencySum }),
  };
}

/** 趋势分桶查询（day / hour）。 */
export function queryTrendRows(source, range, granularity, rollupReady) {
  if (!rollupReady) {
    const bucketSql = granularity === 'day'
      ? "strftime('%Y-%m-%d', t_ms / 1000, 'unixepoch', '+8 hours')"
      : "strftime('%Y-%m-%d %H:00', t_ms / 1000, 'unixepoch', '+8 hours')";
    return source.prepare(
      `SELECT ${bucketSql} AS bucket,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(quota_raw), 0) AS quota,
              COUNT(*) AS requests,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(input_uncached), 0) AS input_uncached
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY bucket
        ORDER BY bucket`,
    ).all(range.from, range.to);
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  const byBucket = new Map();
  const addRow = (bucket, r) => {
    let hit = byBucket.get(bucket);
    if (!hit) {
      hit = {
        bucket,
        revenue: 0,
        quota: 0,
        requests: 0,
        input_total: 0,
        output: 0,
        cache_read: 0,
        input_uncached: 0,
      };
      byBucket.set(bucket, hit);
    }
    hit.revenue += Number(r.revenue ?? 0);
    hit.quota += Number(r.quota ?? 0);
    hit.requests += Number(r.requests ?? 0);
    hit.input_total += Number(r.input_total ?? 0);
    hit.output += Number(r.output ?? 0);
    hit.cache_read += Number(r.cache_read ?? 0);
    hit.input_uncached += Number(r.input_uncached ?? 0);
  };

  if (split.fullFrom !== null) {
    if (granularity === 'day') {
      const rows = source.prepare(
        `SELECT ((hour_ms + ${TZ_OFFSET_MS}) / ${DAY_MS}) AS day_idx,
                COALESCE(SUM(cost), 0) AS revenue,
                COALESCE(SUM(quota_raw), 0) AS quota,
                COALESCE(SUM(requests), 0) AS requests,
                COALESCE(SUM(input_total), 0) AS input_total,
                COALESCE(SUM(output), 0) AS output,
                COALESCE(SUM(cache_read), 0) AS cache_read,
                COALESCE(SUM(input_uncached), 0) AS input_uncached
           FROM agg_hourly
          WHERE hour_ms BETWEEN ? AND ?
          GROUP BY day_idx`,
      ).all(split.fullFrom, split.fullTo);
      for (const r of rows) {
        addRow(beijingDayBucketLabel(Number(r.day_idx) * DAY_MS - TZ_OFFSET_MS), r);
      }
    } else {
      const rows = source.prepare(
        `SELECT hour_ms,
                COALESCE(SUM(cost), 0) AS revenue,
                COALESCE(SUM(quota_raw), 0) AS quota,
                COALESCE(SUM(requests), 0) AS requests,
                COALESCE(SUM(input_total), 0) AS input_total,
                COALESCE(SUM(output), 0) AS output,
                COALESCE(SUM(cache_read), 0) AS cache_read,
                COALESCE(SUM(input_uncached), 0) AS input_uncached
           FROM agg_hourly
          WHERE hour_ms BETWEEN ? AND ?
          GROUP BY hour_ms`,
      ).all(split.fullFrom, split.fullTo);
      for (const r of rows) {
        addRow(beijingHourBucketLabel(Number(r.hour_ms)), r);
      }
    }
  }

  if (split.slices.length > 0) {
    const bucketSql = granularity === 'day'
      ? "strftime('%Y-%m-%d', t_ms / 1000, 'unixepoch', '+8 hours')"
      : "strftime('%Y-%m-%d %H:00', t_ms / 1000, 'unixepoch', '+8 hours')";
    const stmt = source.prepare(
      `SELECT ${bucketSql} AS bucket,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(quota_raw), 0) AS quota,
              COUNT(*) AS requests,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(input_uncached), 0) AS input_uncached
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY bucket`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) addRow(r.bucket, r);
    }
  }

  return [...byBucket.values()].sort((a, b) => (a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0));
}

/** 盈利视角按「时间桶 × 渠道」的售出查询。 */
export function queryProfitRevenueRows(source, range, granularity, rollupReady) {
  if (!rollupReady) {
    const bucketSql = granularity === 'day'
      ? "strftime('%Y-%m-%d', t_ms / 1000, 'unixepoch', '+8 hours')"
      : "strftime('%Y-%m-%d %H:00', t_ms / 1000, 'unixepoch', '+8 hours')";
    return source.prepare(
      `SELECT ${bucketSql} AS bucket,
              channel_id,
              MAX(channel_name) AS channel_name,
              COALESCE(SUM(cost), 0) AS revenue
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY bucket, channel_id`,
    ).all(range.from, range.to);
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  const byKey = new Map();
  const add = (bucket, channelId, channelName, revenue) => {
    const ch = channelId == null ? null : Number(channelId);
    const key = `${bucket}\0${ch === null ? 'null' : ch}`;
    let hit = byKey.get(key);
    if (!hit) {
      hit = {
        bucket,
        channel_id: ch,
        channel_name: channelName == null ? null : String(channelName),
        revenue: 0,
      };
      byKey.set(key, hit);
    } else {
      hit.channel_name = maxChannelName(hit.channel_name, channelName);
    }
    hit.revenue += Number(revenue ?? 0);
  };

  if (split.fullFrom !== null) {
    if (granularity === 'day') {
      const rows = source.prepare(
        `SELECT ((hour_ms + ${TZ_OFFSET_MS}) / ${DAY_MS}) AS day_idx,
                channel_id,
                MAX(channel_name) AS channel_name,
                COALESCE(SUM(cost), 0) AS revenue
           FROM agg_hourly
          WHERE hour_ms BETWEEN ? AND ?
          GROUP BY day_idx, channel_id`,
      ).all(split.fullFrom, split.fullTo);
      for (const r of rows) {
        add(
          beijingDayBucketLabel(Number(r.day_idx) * DAY_MS - TZ_OFFSET_MS),
          restoreChannelId(r.channel_id),
          r.channel_name,
          r.revenue,
        );
      }
    } else {
      const rows = source.prepare(
        `SELECT hour_ms,
                channel_id,
                MAX(channel_name) AS channel_name,
                COALESCE(SUM(cost), 0) AS revenue
           FROM agg_hourly
          WHERE hour_ms BETWEEN ? AND ?
          GROUP BY hour_ms, channel_id`,
      ).all(split.fullFrom, split.fullTo);
      for (const r of rows) {
        add(
          beijingHourBucketLabel(Number(r.hour_ms)),
          restoreChannelId(r.channel_id),
          r.channel_name,
          r.revenue,
        );
      }
    }
  }

  if (split.slices.length > 0) {
    const bucketSql = granularity === 'day'
      ? "strftime('%Y-%m-%d', t_ms / 1000, 'unixepoch', '+8 hours')"
      : "strftime('%Y-%m-%d %H:00', t_ms / 1000, 'unixepoch', '+8 hours')";
    const stmt = source.prepare(
      `SELECT ${bucketSql} AS bucket,
              channel_id,
              MAX(channel_name) AS channel_name,
              COALESCE(SUM(cost), 0) AS revenue
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY bucket, channel_id`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) {
        add(r.bucket, r.channel_id, r.channel_name, r.revenue);
      }
    }
  }

  return [...byKey.values()];
}

/** 区间按 `channel_id` 汇总的售出额 Map（不含 NULL channel_id）。 */
export function queryChannelRevenueMap(source, range, rollupReady) {
  const map = new Map();
  if (!rollupReady) {
    const rows = source.prepare(
      `SELECT channel_id, COALESCE(SUM(cost), 0) AS revenue
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ? AND channel_id IS NOT NULL
        GROUP BY channel_id`,
    ).all(range.from, range.to);
    for (const r of rows) {
      const id = Number(r.channel_id);
      map.set(id, (map.get(id) ?? 0) + Number(r.revenue ?? 0));
    }
    return map;
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  if (split.fullFrom !== null) {
    const rows = source.prepare(
      `SELECT channel_id, COALESCE(SUM(cost), 0) AS revenue
         FROM agg_hourly
        WHERE hour_ms BETWEEN ? AND ? AND channel_id <> ?
        GROUP BY channel_id`,
    ).all(split.fullFrom, split.fullTo, CHANNEL_NULL_SENTINEL);
    for (const r of rows) {
      const id = Number(r.channel_id);
      map.set(id, (map.get(id) ?? 0) + Number(r.revenue ?? 0));
    }
  }
  if (split.slices.length > 0) {
    const stmt = source.prepare(
      `SELECT channel_id, COALESCE(SUM(cost), 0) AS revenue
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ? AND channel_id IS NOT NULL
        GROUP BY channel_id`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) {
        const id = Number(r.channel_id);
        map.set(id, (map.get(id) ?? 0) + Number(r.revenue ?? 0));
      }
    }
  }
  return map;
}

/** 单次扫描产出渠道汇总、主力模型和延迟分位数。 */
export function queryChannelsAndTopModels(source, range, rollupReady, pickTopModelsFn) {
  if (!rollupReady) {
    const aggRows = source.prepare(
      `SELECT channel_id,
              MAX(channel_name) AS channel_name,
              COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(quota_raw), 0) AS quota,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(input_uncached), 0) AS input_uncached,
              COALESCE(SUM(latency_ms), 0) AS latency_sum,
              MAX(t_ms) AS last_t
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY channel_id
        ORDER BY revenue DESC, requests DESC, channel_id ASC`,
    ).all(range.from, range.to);

    const latencyByChannel = new Map();
    for (const row of source.prepare(CHANNEL_LATENCY_SQL).all(range.from, range.to)) {
      latencyByChannel.set(String(row.channel_id), row);
    }

    const topModelByChannel = pickTopModelsFn(source.prepare(
      `SELECT channel_id AS group_key, model,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY channel_id, model`,
    ).all(range.from, range.to));

    return { aggRows, latencyByChannel, topModelByChannel };
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  const byChannel = new Map();
  const modelPairs = new Map();
  const latencyState = new Map();

  const ensureChannel = (ch) => {
    const key = String(ch);
    let entry = byChannel.get(key);
    if (!entry) {
      entry = {
        channel_id: ch,
        channel_name: null,
        requests: 0,
        revenue: 0,
        quota: 0,
        input_total: 0,
        output: 0,
        cache_read: 0,
        input_uncached: 0,
        latency_sum: 0,
        last_t: null,
      };
      byChannel.set(key, entry);
      latencyState.set(key, { hist: createHistogram(), count: 0, sum: 0 });
    }
    return { key, entry, lat: latencyState.get(key) };
  };

  const addModelPair = (chKey, model, revenue, inputTotal, output) => {
    const modelStr = model == null ? '' : String(model);
    const pKey = `${chKey}\0${modelStr}`;
    let p = modelPairs.get(pKey);
    if (!p) {
      p = { group_key: chKey, model: modelStr, revenue: 0, input_total: 0, output: 0 };
      modelPairs.set(pKey, p);
    }
    p.revenue += Number(revenue ?? 0);
    p.input_total += Number(inputTotal ?? 0);
    p.output += Number(output ?? 0);
  };

  if (split.fullFrom !== null) {
    const stmt = source.prepare(
      `SELECT channel_id, model, channel_name, requests, cost, quota_raw,
              input_total, input_uncached, cache_read, output,
              latency_sum, latency_cnt, latency_hist, last_t
         FROM agg_hourly
        WHERE hour_ms BETWEEN ? AND ?`,
    );
    for (const r of stmt.iterate(split.fullFrom, split.fullTo)) {
      const ch = restoreChannelId(r.channel_id);
      const { key, entry, lat } = ensureChannel(ch);
      entry.channel_name = maxChannelName(entry.channel_name, r.channel_name);
      entry.requests += Number(r.requests ?? 0);
      const rev = Number(r.cost ?? 0);
      entry.revenue += rev;
      entry.quota += Number(r.quota_raw ?? 0);
      const inTot = Number(r.input_total ?? 0);
      const outTot = Number(r.output ?? 0);
      entry.input_total += inTot;
      entry.output += outTot;
      entry.cache_read += Number(r.cache_read ?? 0);
      entry.input_uncached += Number(r.input_uncached ?? 0);
      const lSum = Number(r.latency_sum ?? 0);
      entry.latency_sum += lSum;
      if (r.last_t != null) {
        const lt = Number(r.last_t);
        entry.last_t = entry.last_t === null ? lt : Math.max(entry.last_t, lt);
      }
      lat.sum += lSum;
      lat.count += Number(r.latency_cnt ?? 0);
      if (r.latency_hist) mergeHistogramBlob(lat.hist, r.latency_hist);
      addModelPair(key, r.model, rev, inTot, outTot);
    }
  }

  if (split.slices.length > 0) {
    const stmt = source.prepare(
      `SELECT channel_id, model, channel_name, cost, quota_raw,
              input_total, input_uncached, cache_read, output, latency_ms, t_ms
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.iterate(slice.from, slice.to)) {
        const ch = r.channel_id == null ? null : Number(r.channel_id);
        const { key, entry, lat } = ensureChannel(ch);
        entry.channel_name = maxChannelName(entry.channel_name, r.channel_name);
        entry.requests += 1;
        const rev = Number(r.cost ?? 0);
        entry.revenue += rev;
        entry.quota += Number(r.quota_raw ?? 0);
        const inTot = Number(r.input_total ?? 0);
        const outTot = Number(r.output ?? 0);
        entry.input_total += inTot;
        entry.output += outTot;
        entry.cache_read += Number(r.cache_read ?? 0);
        entry.input_uncached += Number(r.input_uncached ?? 0);
        const tMs = Number(r.t_ms);
        entry.last_t = entry.last_t === null ? tMs : Math.max(entry.last_t, tMs);
        if (r.latency_ms != null) {
          const lms = Number(r.latency_ms);
          if (Number.isFinite(lms)) {
            entry.latency_sum += lms;
            lat.sum += lms;
            if (addLatency(lat.hist, lms) >= 0) lat.count += 1;
          }
        }
        addModelPair(key, r.model, rev, inTot, outTot);
      }
    }
  }

  const latencyByChannel = new Map();
  for (const [key, lat] of latencyState) {
    const pct = histogramPercentiles(lat.hist, { count: lat.count, sum: lat.sum });
    latencyByChannel.set(key, { channel_id: byChannel.get(key).channel_id, p50: pct.p50, p95: pct.p95, cnt: pct.count });
  }

  const aggRows = [...byChannel.values()].sort(
    (a, b) => (b.revenue - a.revenue) || (b.requests - a.requests) || ((a.channel_id ?? 0) - (b.channel_id ?? 0)),
  );
  const topModelByChannel = pickTopModelsFn([...modelPairs.values()]);
  return { aggRows, latencyByChannel, topModelByChannel };
}

/** 单次扫描产出分组×渠道汇总、分组主力模型和延迟分位数。 */
export function queryGroupsAndTopModels(source, range, hasGroupName, rollupReady, pickTopModelsFn) {
  const GROUP_KEY_SQL = hasGroupName ? "COALESCE(group_name, '')" : "''";

  if (!rollupReady) {
    const aggRows = source.prepare(
      `SELECT ${GROUP_KEY_SQL} AS group_name,
              channel_id,
              MAX(channel_name) AS channel_name,
              COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(quota_raw), 0) AS quota,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(cache_read), 0) AS cache_read,
              COALESCE(SUM(input_uncached), 0) AS input_uncached,
              COALESCE(SUM(latency_ms), 0) AS latency_sum,
              MAX(t_ms) AS last_t
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY ${GROUP_KEY_SQL}, channel_id`,
    ).all(range.from, range.to);

    const latencyByGroup = new Map();
    if (hasGroupName) {
      const sql = latencyPercentileSql({ partitionBy: "COALESCE(group_name, '')", keyAlias: 'group_key' });
      for (const row of source.prepare(sql).all(range.from, range.to)) {
        latencyByGroup.set(String(row.group_key ?? ''), row);
      }
    } else {
      const row = source.prepare(OVERVIEW_LATENCY_SQL).get(range.from, range.to);
      latencyByGroup.set('', { ...row, group_key: '' });
    }

    const topByGroup = pickTopModelsFn(source.prepare(
      `SELECT ${GROUP_KEY_SQL} AS group_key, model,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY ${GROUP_KEY_SQL}, model`,
    ).all(range.from, range.to));

    return { aggRows, latencyByGroup, topByGroup };
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  const byGroupChannel = new Map();
  const groupLat = new Map();
  const modelPairs = new Map();

  const ensureGroupChannel = (groupName, ch) => {
    const key = `${groupName}\0${ch === null ? 'null' : ch}`;
    let entry = byGroupChannel.get(key);
    if (!entry) {
      entry = {
        group_name: groupName,
        channel_id: ch,
        channel_name: null,
        requests: 0,
        revenue: 0,
        quota: 0,
        input_total: 0,
        output: 0,
        cache_read: 0,
        input_uncached: 0,
        latency_sum: 0,
        last_t: null,
      };
      byGroupChannel.set(key, entry);
    }
    let lat = groupLat.get(groupName);
    if (!lat) {
      lat = { hist: createHistogram(), count: 0, sum: 0 };
      groupLat.set(groupName, lat);
    }
    return { entry, lat };
  };

  const addModelPair = (groupName, model, revenue, inputTotal, output) => {
    const modelStr = model == null ? '' : String(model);
    const pKey = `${groupName}\0${modelStr}`;
    let p = modelPairs.get(pKey);
    if (!p) {
      p = { group_key: groupName, model: modelStr, revenue: 0, input_total: 0, output: 0 };
      modelPairs.set(pKey, p);
    }
    p.revenue += Number(revenue ?? 0);
    p.input_total += Number(inputTotal ?? 0);
    p.output += Number(output ?? 0);
  };

  if (split.fullFrom !== null) {
    const stmt = source.prepare(
      `SELECT group_name, channel_id, model, channel_name, requests, cost, quota_raw,
              input_total, input_uncached, cache_read, output,
              latency_sum, latency_cnt, latency_hist, last_t
         FROM agg_hourly
        WHERE hour_ms BETWEEN ? AND ?`,
    );
    for (const r of stmt.iterate(split.fullFrom, split.fullTo)) {
      const groupName = hasGroupName && r.group_name != null ? String(r.group_name) : '';
      const ch = restoreChannelId(r.channel_id);
      const { entry, lat } = ensureGroupChannel(groupName, ch);
      entry.channel_name = maxChannelName(entry.channel_name, r.channel_name);
      entry.requests += Number(r.requests ?? 0);
      const rev = Number(r.cost ?? 0);
      entry.revenue += rev;
      entry.quota += Number(r.quota_raw ?? 0);
      const inTot = Number(r.input_total ?? 0);
      const outTot = Number(r.output ?? 0);
      entry.input_total += inTot;
      entry.output += outTot;
      entry.cache_read += Number(r.cache_read ?? 0);
      entry.input_uncached += Number(r.input_uncached ?? 0);
      const lSum = Number(r.latency_sum ?? 0);
      entry.latency_sum += lSum;
      if (r.last_t != null) {
        const lt = Number(r.last_t);
        entry.last_t = entry.last_t === null ? lt : Math.max(entry.last_t, lt);
      }
      lat.sum += lSum;
      lat.count += Number(r.latency_cnt ?? 0);
      if (r.latency_hist) mergeHistogramBlob(lat.hist, r.latency_hist);
      addModelPair(groupName, r.model, rev, inTot, outTot);
    }
  }

  if (split.slices.length > 0) {
    const groupSelect = hasGroupName ? "COALESCE(group_name, '')" : "''";
    const stmt = source.prepare(
      `SELECT ${groupSelect} AS group_name, channel_id, model, channel_name, cost, quota_raw,
              input_total, input_uncached, cache_read, output, latency_ms, t_ms
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.iterate(slice.from, slice.to)) {
        const groupName = String(r.group_name ?? '');
        const ch = r.channel_id == null ? null : Number(r.channel_id);
        const { entry, lat } = ensureGroupChannel(groupName, ch);
        entry.channel_name = maxChannelName(entry.channel_name, r.channel_name);
        entry.requests += 1;
        const rev = Number(r.cost ?? 0);
        entry.revenue += rev;
        entry.quota += Number(r.quota_raw ?? 0);
        const inTot = Number(r.input_total ?? 0);
        const outTot = Number(r.output ?? 0);
        entry.input_total += inTot;
        entry.output += outTot;
        entry.cache_read += Number(r.cache_read ?? 0);
        entry.input_uncached += Number(r.input_uncached ?? 0);
        const tMs = Number(r.t_ms);
        entry.last_t = entry.last_t === null ? tMs : Math.max(entry.last_t, tMs);
        if (r.latency_ms != null) {
          const lms = Number(r.latency_ms);
          if (Number.isFinite(lms)) {
            entry.latency_sum += lms;
            lat.sum += lms;
            if (addLatency(lat.hist, lms) >= 0) lat.count += 1;
          }
        }
        addModelPair(groupName, r.model, rev, inTot, outTot);
      }
    }
  }

  const latencyByGroup = new Map();
  for (const [groupName, lat] of groupLat) {
    const pct = histogramPercentiles(lat.hist, { count: lat.count, sum: lat.sum });
    latencyByGroup.set(groupName, { group_key: groupName, p50: pct.p50, p95: pct.p95, cnt: pct.count });
  }

  return {
    aggRows: [...byGroupChannel.values()],
    latencyByGroup,
    topByGroup: pickTopModelsFn([...modelPairs.values()]),
  };
}

/** 用户聚合查询。 */
export function queryUserRows(source, range, hasUserName, rollupReady) {
  const USER_KEY_SQL = hasUserName ? "COALESCE(user_name, '')" : "''";
  if (!rollupReady) {
    return source.prepare(
      `SELECT ${USER_KEY_SQL} AS user_name,
              COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY ${USER_KEY_SQL}`,
    ).all(range.from, range.to);
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  const byUser = new Map();
  const add = (userName, r) => {
    const key = String(userName ?? '');
    let hit = byUser.get(key);
    if (!hit) {
      hit = { user_name: key, requests: 0, revenue: 0, input_total: 0, output: 0 };
      byUser.set(key, hit);
    }
    hit.requests += Number(r.requests ?? 0);
    hit.revenue += Number(r.revenue ?? 0);
    hit.input_total += Number(r.input_total ?? 0);
    hit.output += Number(r.output ?? 0);
  };

  if (split.fullFrom !== null) {
    const rows = source.prepare(
      `SELECT user_name,
              COALESCE(SUM(requests), 0) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM agg_hourly_user
        WHERE hour_ms BETWEEN ? AND ?
        GROUP BY user_name`,
    ).all(split.fullFrom, split.fullTo);
    for (const r of rows) add(hasUserName ? r.user_name : '', r);
  }

  if (split.slices.length > 0) {
    const stmt = source.prepare(
      `SELECT ${USER_KEY_SQL} AS user_name,
              COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY ${USER_KEY_SQL}`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) add(r.user_name, r);
    }
  }

  return [...byUser.values()];
}

/** 模型 × 渠道聚合查询。 */
export function queryModelChannelRows(source, range, rollupReady) {
  if (!rollupReady) {
    return source.prepare(
      `SELECT model,
              channel_id,
              COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY model, channel_id`,
    ).all(range.from, range.to);
  }

  const split = splitAlignedRange(range.from, range.to, HOUR_MS);
  const byKey = new Map();
  const add = (model, channelId, r) => {
    const m = model == null ? '' : String(model);
    const ch = channelId == null ? null : Number(channelId);
    const key = `${m}\0${ch === null ? 'null' : ch}`;
    let hit = byKey.get(key);
    if (!hit) {
      hit = { model: m, channel_id: ch, requests: 0, revenue: 0, input_total: 0, output: 0 };
      byKey.set(key, hit);
    }
    hit.requests += Number(r.requests ?? 0);
    hit.revenue += Number(r.revenue ?? 0);
    hit.input_total += Number(r.input_total ?? 0);
    hit.output += Number(r.output ?? 0);
  };

  if (split.fullFrom !== null) {
    const rows = source.prepare(
      `SELECT model,
              channel_id,
              COALESCE(SUM(requests), 0) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM agg_hourly
        WHERE hour_ms BETWEEN ? AND ?
        GROUP BY model, channel_id`,
    ).all(split.fullFrom, split.fullTo);
    for (const r of rows) add(r.model, restoreChannelId(r.channel_id), r);
  }

  if (split.slices.length > 0) {
    const stmt = source.prepare(
      `SELECT model,
              channel_id,
              COUNT(*) AS requests,
              COALESCE(SUM(cost), 0) AS revenue,
              COALESCE(SUM(input_total), 0) AS input_total,
              COALESCE(SUM(output), 0) AS output
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY model, channel_id`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) add(r.model, r.channel_id, r);
    }
  }

  return [...byKey.values()];
}

/** 按 7 日售出构建 `channel_id -> [{ g, rev }]`（供 `/api/capital` 主力分组使用）。 */
export function queryTopGroupByChannel(source, avgFrom, nowMs, rollupReady) {
  const map = new Map();
  const add = (channelId, groupName, rev) => {
    if (channelId == null) return;
    const chId = Number(channelId);
    let list = map.get(chId);
    if (!list) {
      list = [];
      map.set(chId, list);
    }
    const g = groupName ? String(groupName) : '(未分组)';
    const existing = list.find((item) => item.g === g);
    if (existing) existing.rev += Number(rev ?? 0);
    else list.push({ g, rev: Number(rev ?? 0) });
  };

  if (!rollupReady) {
    const rows = source.prepare(
      `SELECT channel_id,
              COALESCE(NULLIF(group_name, ''), '(未分组)') AS g,
              SUM(cost) AS rev
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY channel_id, g`,
    ).all(avgFrom, nowMs);
    for (const r of rows) add(r.channel_id, r.g, r.rev);
    return map;
  }

  const split = splitAlignedRange(avgFrom, nowMs, HOUR_MS);
  if (split.fullFrom !== null) {
    const rows = source.prepare(
      `SELECT channel_id,
              COALESCE(NULLIF(group_name, ''), '(未分组)') AS g,
              SUM(cost) AS rev
         FROM agg_hourly
        WHERE hour_ms BETWEEN ? AND ? AND channel_id <> ?
        GROUP BY channel_id, g`,
    ).all(split.fullFrom, split.fullTo, CHANNEL_NULL_SENTINEL);
    for (const r of rows) add(r.channel_id, r.g, r.rev);
  }
  if (split.slices.length > 0) {
    const stmt = source.prepare(
      `SELECT channel_id,
              COALESCE(NULLIF(group_name, ''), '(未分组)') AS g,
              SUM(cost) AS rev
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ? AND channel_id IS NOT NULL
        GROUP BY channel_id, g`,
    );
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) add(r.channel_id, r.g, r.rev);
    }
  }
  return map;
}

/** `/api/status` 请求分桶与分组渠道映射查询（走 `agg_15m_channel` + 边界切片）。 */
export function queryStatusRequests(source, range, { isChannel, bucketStep, hasGroupName, needsLiveGroups }, rollupReady) {
  const bucketExpr = `(t_ms / ${bucketStep}) * ${bucketStep}`;
  const GROUP_KEY_SQL = hasGroupName ? "COALESCE(group_name, '')" : "''";
  const keySql = isChannel ? 'COALESCE(channel_id, 0)' : GROUP_KEY_SQL;

  if (!rollupReady) {
    const livePairs = needsLiveGroups
      ? source.prepare(
        `SELECT DISTINCT COALESCE(channel_id, 0) AS channel_id, ${GROUP_KEY_SQL} AS key
           FROM logs
          WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?`,
      ).all(range.from, range.to)
      : [];
    const requestRows = source.prepare(
      `SELECT ${bucketExpr} AS bucket_ms,
              ${keySql} AS key,
              ${isChannel ? 'MAX(channel_name)' : 'NULL'} AS name,
              COUNT(*) AS requests
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY bucket_ms, key`,
    ).all(range.from, range.to);
    return { requestRows, livePairs };
  }

  const split = splitAlignedRange(range.from, range.to, BUCKET_15M_MS);
  const reqMap = new Map();
  const liveSet = new Map();

  const addReq = (bucketMs, key, name, count) => {
    const kStr = String(key ?? '');
    const mapKey = `${bucketMs}\0${kStr}`;
    let hit = reqMap.get(mapKey);
    if (!hit) {
      hit = { bucket_ms: Number(bucketMs), key: kStr, name: isChannel && name ? String(name) : null, requests: 0 };
      reqMap.set(mapKey, hit);
    } else if (isChannel && name) {
      hit.name = maxChannelName(hit.name, name);
    }
    hit.requests += Number(count ?? 0);
  };

  const addLivePair = (channelId, key) => {
    const ch = Number(channelId);
    const kStr = String(key ?? '');
    liveSet.set(`${ch}\0${kStr}`, { channel_id: ch, key: kStr });
  };

  if (split.fullFrom !== null) {
    const aggBucketExpr = `(bucket_ms / ${bucketStep}) * ${bucketStep}`;
    const rows = source.prepare(
      `SELECT ${aggBucketExpr} AS bucket_ms,
              ${isChannel ? 'channel_id' : (hasGroupName ? 'group_name' : "''")} AS key,
              ${isChannel ? 'MAX(channel_name)' : 'NULL'} AS name,
              SUM(requests) AS requests
         FROM agg_15m_channel
        WHERE bucket_ms BETWEEN ? AND ?
        GROUP BY bucket_ms, key`,
    ).all(split.fullFrom, split.fullTo);
    for (const r of rows) addReq(r.bucket_ms, r.key, r.name, r.requests);

    if (needsLiveGroups) {
      const pairs = source.prepare(
        `SELECT DISTINCT channel_id, ${hasGroupName ? 'group_name' : "''"} AS key
           FROM agg_15m_channel
          WHERE bucket_ms BETWEEN ? AND ?`,
      ).all(split.fullFrom, split.fullTo);
      for (const p of pairs) addLivePair(p.channel_id, p.key);
    }
  }

  if (split.slices.length > 0) {
    const stmt = source.prepare(
      `SELECT ${bucketExpr} AS bucket_ms,
              ${keySql} AS key,
              ${isChannel ? 'MAX(channel_name)' : 'NULL'} AS name,
              COUNT(*) AS requests
         FROM logs
        WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?
        GROUP BY bucket_ms, key`,
    );
    const liveStmt = needsLiveGroups
      ? source.prepare(
        `SELECT DISTINCT COALESCE(channel_id, 0) AS channel_id, ${GROUP_KEY_SQL} AS key
           FROM logs
          WHERE ${LOCAL_FILTER} AND t_ms BETWEEN ? AND ?`,
      )
      : null;
    for (const slice of split.slices) {
      for (const r of stmt.all(slice.from, slice.to)) addReq(r.bucket_ms, r.key, r.name, r.requests);
      if (liveStmt) {
        for (const p of liveStmt.all(slice.from, slice.to)) addLivePair(p.channel_id, p.key);
      }
    }
  }

  return { requestRows: [...reqMap.values()], livePairs: [...liveSet.values()] };
}
