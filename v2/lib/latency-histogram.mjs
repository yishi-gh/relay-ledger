/**
 * 256 桶稀疏对数线性延迟直方图：
 * - 桶 0：0 ms；桶 1..9：1..9 ms 精确整数桶；
 * - 桶 10..254（245 桶）：对数等比覆盖 [10, 600000) ms，最大单桶半宽 ≤ 2.3%；
 * - 桶 255：>= 600000 ms 溢出桶。
 *
 * 稀疏编码每非零桶占 5 字节（1B 桶索引 + 4B uint32 小端计数）。
 */

export const HISTOGRAM_BUCKETS = 256;
export const EXACT_INT_LIMIT = 10;
export const LOG_MIN_MS = 10;
export const LOG_MAX_MS = 600_000;
export const LOG_BUCKET_COUNT = 245;
export const OVERFLOW_BUCKET = 255;

const LOG_SPAN = Math.log(LOG_MAX_MS / LOG_MIN_MS);
const LOG_STEP = LOG_SPAN / LOG_BUCKET_COUNT;

const BUCKET_BOUNDS = (() => {
  const bounds = new Array(HISTOGRAM_BUCKETS);
  for (let i = 0; i < EXACT_INT_LIMIT; i += 1) {
    bounds[i] = [i, i + 1];
  }
  for (let i = 0; i < LOG_BUCKET_COUNT; i += 1) {
    const k = EXACT_INT_LIMIT + i;
    const lo = LOG_MIN_MS * Math.exp(i * LOG_STEP);
    const hi = i === LOG_BUCKET_COUNT - 1
      ? LOG_MAX_MS
      : LOG_MIN_MS * Math.exp((i + 1) * LOG_STEP);
    bounds[k] = [lo, hi];
  }
  bounds[OVERFLOW_BUCKET] = [LOG_MAX_MS, Infinity];
  return bounds;
})();

/** 将延迟毫秒值映射到 0..255 桶索引；非有限数或负值返回 -1。 */
export function bucketOfLatency(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return -1;
  if (ms < EXACT_INT_LIMIT) return Math.floor(ms);
  if (ms >= LOG_MAX_MS) return OVERFLOW_BUCKET;
  const idx = EXACT_INT_LIMIT + Math.floor(Math.log(ms / LOG_MIN_MS) / LOG_STEP);
  if (idx < EXACT_INT_LIMIT) return EXACT_INT_LIMIT;
  if (idx >= OVERFLOW_BUCKET) return OVERFLOW_BUCKET - 1;
  return idx;
}

/** 创建空直方图数组（256 槽 uint32）。 */
export function createHistogram() {
  return new Uint32Array(HISTOGRAM_BUCKETS);
}

/** 将单个延迟样本计入直方图；忽略非法/负值，返回命中的桶索引或 -1。 */
export function addLatency(hist, ms) {
  const idx = bucketOfLatency(ms);
  if (idx >= 0) hist[idx] += 1;
  return idx;
}

/** 稀疏编码直方图为 Buffer；全空时返回 null。 */
export function encodeHistogram(hist) {
  if (!hist) return null;
  let nonZero = 0;
  for (let i = 0; i < HISTOGRAM_BUCKETS; i += 1) {
    if (hist[i] > 0) nonZero += 1;
  }
  if (nonZero === 0) return null;
  const buf = Buffer.allocUnsafe(nonZero * 5);
  let offset = 0;
  for (let i = 0; i < HISTOGRAM_BUCKETS; i += 1) {
    const count = hist[i];
    if (count > 0) {
      buf.writeUInt8(i, offset);
      buf.writeUInt32LE(count >>> 0, offset + 1);
      offset += 5;
    }
  }
  return buf;
}

/** 将稀疏二进制直方图累加到目标 Uint32Array。 */
export function mergeHistogramBlob(target, blob) {
  if (!blob || !target) return target;
  const bytes = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const len = bytes.byteLength;
  if (len < 5) return target;
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  for (let off = 0; off + 5 <= len; off += 5) {
    const idx = bytes[off];
    const count = view.getUint32(off + 1, true);
    target[idx] += count;
  }
  return target;
}

function valueAtRank(hist, rank) {
  let cum = 0;
  for (let b = 0; b < HISTOGRAM_BUCKETS; b += 1) {
    const c = hist[b];
    if (c === 0) continue;
    if (rank < cum + c) {
      if (b < EXACT_INT_LIMIT) return b;
      if (b === OVERFLOW_BUCKET) return LOG_MAX_MS;
      const [lo, hi] = BUCKET_BOUNDS[b];
      const local = rank - cum;
      return lo + (hi - lo) * ((local + 0.5) / c);
    }
    cum += c;
  }
  return null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function interpolateRank(hist, total, p) {
  const pos = (total - 1) * p;
  const loRank = Math.floor(pos);
  const hiRank = Math.ceil(pos);
  const v0 = valueAtRank(hist, loRank);
  if (v0 === null) return null;
  if (loRank === hiRank) return round1(v0);
  const v1 = valueAtRank(hist, hiRank);
  if (v1 === null) return round1(v0);
  const val = v0 + (v1 - v0) * (pos - loRank);
  return round1(val);
}

/**
 * 基于直方图估算 R-7 p50 与 p95；
 * - count = 0 返回 null；
 * - count = 1 且传入 sum 时原样返回精确值（不取整）；
 * - 全部样本均在溢出桶（>= 600000ms）且传入 sum 时用均值兜底。
 */
export function histogramPercentiles(hist, { count, sum } = {}) {
  if (!hist) return { p50: null, p95: null, count: 0 };
  let total = 0;
  for (let i = 0; i < HISTOGRAM_BUCKETS; i += 1) {
    total += hist[i];
  }
  const effectiveCount = typeof count === 'number' && Number.isFinite(count) ? count : total;
  if (effectiveCount <= 0 || total <= 0) {
    return { p50: null, p95: null, count: 0 };
  }
  if (effectiveCount === 1 && typeof sum === 'number' && Number.isFinite(sum)) {
    return { p50: sum, p95: sum, count: 1 };
  }
  if (hist[OVERFLOW_BUCKET] === total && typeof sum === 'number' && Number.isFinite(sum)) {
    const fallback = round1(sum / effectiveCount);
    return { p50: fallback, p95: fallback, count: effectiveCount };
  }
  return {
    p50: interpolateRank(hist, total, 0.5),
    p95: interpolateRank(hist, total, 0.95),
    count: effectiveCount,
  };
}
