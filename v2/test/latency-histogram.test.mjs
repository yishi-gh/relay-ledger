import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXACT_INT_LIMIT,
  HISTOGRAM_BUCKETS,
  LOG_MAX_MS,
  LOG_MIN_MS,
  OVERFLOW_BUCKET,
  addLatency,
  bucketOfLatency,
  createHistogram,
  encodeHistogram,
  histogramPercentiles,
  mergeHistogramBlob,
} from '../lib/latency-histogram.mjs';

function exactPercentileR7(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const val = lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  return Math.round(val * 10) / 10;
}

test('bucketOfLatency 覆盖边界值与异常输入', () => {
  assert.equal(bucketOfLatency(-1), -1);
  assert.equal(bucketOfLatency(Number.NaN), -1);
  assert.equal(bucketOfLatency(Number.POSITIVE_INFINITY), -1);
  assert.equal(bucketOfLatency(null), -1);
  assert.equal(bucketOfLatency('10'), -1);

  assert.equal(bucketOfLatency(0), 0);
  assert.equal(bucketOfLatency(0.9), 0);
  assert.equal(bucketOfLatency(3.7), 3);
  assert.equal(bucketOfLatency(EXACT_INT_LIMIT - 1), 9);

  assert.equal(bucketOfLatency(LOG_MIN_MS), EXACT_INT_LIMIT);
  assert.equal(bucketOfLatency(LOG_MAX_MS - 1), OVERFLOW_BUCKET - 1);
  assert.equal(bucketOfLatency(LOG_MAX_MS), OVERFLOW_BUCKET);
  assert.equal(bucketOfLatency(LOG_MAX_MS * 3), OVERFLOW_BUCKET);
  assert.equal(HISTOGRAM_BUCKETS, 256);
});

test('encodeHistogram 与 mergeHistogramBlob 往返编码精确', () => {
  const h1 = createHistogram();
  assert.equal(encodeHistogram(h1), null);

  addLatency(h1, 0);
  addLatency(h1, 5);
  addLatency(h1, 5);
  addLatency(h1, 250);
  addLatency(h1, 700_000);

  const b1 = encodeHistogram(h1);
  assert.ok(Buffer.isBuffer(b1));
  assert.equal(b1.byteLength, 4 * 5);

  const h2 = createHistogram();
  addLatency(h2, 5);
  addLatency(h2, 1200);
  const b2 = encodeHistogram(h2);

  const merged = createHistogram();
  mergeHistogramBlob(merged, null);
  mergeHistogramBlob(merged, Buffer.from([1, 2]));
  mergeHistogramBlob(merged, b1);
  mergeHistogramBlob(merged, b2);

  assert.equal(merged[0], 1);
  assert.equal(merged[5], 3);
  assert.equal(merged[bucketOfLatency(250)], 1);
  assert.equal(merged[bucketOfLatency(1200)], 1);
  assert.equal(merged[OVERFLOW_BUCKET], 1);
});

test('histogramPercentiles 处理空集、单点精确值、零延迟与溢出兜底', () => {
  const empty = createHistogram();
  assert.deepEqual(histogramPercentiles(empty), { p50: null, p95: null, count: 0 });
  assert.deepEqual(histogramPercentiles(null), { p50: null, p95: null, count: 0 });

  const single = createHistogram();
  addLatency(single, 123.4);
  assert.deepEqual(histogramPercentiles(single, { count: 1, sum: 123.4 }), {
    p50: 123.4,
    p95: 123.4,
    count: 1,
  });

  const zeros = createHistogram();
  addLatency(zeros, 0);
  addLatency(zeros, 0);
  addLatency(zeros, 0);
  assert.deepEqual(histogramPercentiles(zeros, { count: 3, sum: 0 }), {
    p50: 0,
    p95: 0,
    count: 3,
  });

  const overflow = createHistogram();
  addLatency(overflow, 700_000);
  addLatency(overflow, 800_000);
  assert.deepEqual(histogramPercentiles(overflow, { count: 2, sum: 1_500_000 }), {
    p50: 750_000,
    p95: 750_000,
    count: 2,
  });
});

test('histogramPercentiles 对多峰与长尾分布的估算误差不超过 2.3%', () => {
  // 固定种子伪随机，确保结果确定
  let seed = 0x5eed1234;
  function rand() {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  }

  const samples = [];
  const hist = createHistogram();
  for (let i = 0; i < 3000; i += 1) {
    const r = rand();
    let v;
    if (r < 0.55) {
      v = 12 + rand() * 380;
    } else if (r < 0.9) {
      v = 800 + rand() * 8200;
    } else {
      v = 15000 * Math.exp(rand() * Math.log(12));
    }
    samples.push(v);
    addLatency(hist, v);
  }

  samples.sort((a, b) => a - b);
  const exactP50 = exactPercentileR7(samples, 0.5);
  const exactP95 = exactPercentileR7(samples, 0.95);
  const est = histogramPercentiles(hist, {
    count: samples.length,
    sum: samples.reduce((s, v) => s + v, 0),
  });

  assert.equal(est.count, samples.length);
  assert.ok(Math.abs(est.p50 - exactP50) / exactP50 <= 0.023, `p50 误差过大: ${est.p50} vs ${exactP50}`);
  assert.ok(Math.abs(est.p95 - exactP95) / exactP95 <= 0.023, `p95 误差过大: ${est.p95} vs ${exactP95}`);
});
