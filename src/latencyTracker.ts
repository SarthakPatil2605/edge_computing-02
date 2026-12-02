import type { LatencySummary } from './types.js';

/**
 * LatencyTracker: fixed-memory, O(1)-record rolling latency histogram.
 *
 * Design
 *  - Log-linear buckets (HDR-style): 32 sub-buckets per power of two => <= ~3% relative
 *    error, exact below 32 ns. Covers 0 .. 2^32-1 ns (~4.29 s). Larger values clamp.
 *  - Rolling window = ring of N time slices (default 6 x 10 s = 60 s). Old slices are
 *    cleared as time advances, so percentiles describe "recent" behaviour, not all-time.
 *  - A lifetime histogram is kept too (exact min/max/mean) for end-of-run benchmark reports.
 *  - record() allocates nothing and does no sorting; percentile math only runs in summary(),
 *    which is called off the hot path (~1 Hz).
 *  - Input unit is NANOSECONDS; output unit is MICROSECONDS (LatencySummary).
 *
 * Memory: (slices + 1) * 896 counters. Constant, no leak regardless of sample count.
 */

const SUB_BITS = 5;
const SUB_COUNT = 1 << SUB_BITS; // 32
const MAX_VALUE_NS = 0xffffffff;
const BUCKET_COUNT = 896; // max index = 26 * 32 + 63 = 895

function bucketIndex(ns: number): number {
  const v = ns >= MAX_VALUE_NS ? MAX_VALUE_NS : ns > 0 ? ns >>> 0 : 0;
  if (v < SUB_COUNT) return v;
  const shift = 31 - Math.clz32(v) - SUB_BITS;
  return shift * SUB_COUNT + (v >>> shift);
}

function bucketLower(idx: number): number {
  if (idx < SUB_COUNT) return idx;
  const shift = (idx >>> SUB_BITS) - 1;
  const top = (idx & (SUB_COUNT - 1)) + SUB_COUNT;
  return top * 2 ** shift;
}

function bucketUpper(idx: number): number {
  if (idx < SUB_COUNT) return idx;
  const shift = (idx >>> SUB_BITS) - 1;
  const top = (idx & (SUB_COUNT - 1)) + SUB_COUNT;
  return (top + 1) * 2 ** shift - 1;
}

function bucketMid(idx: number): number {
  return idx < SUB_COUNT ? idx : (bucketLower(idx) + bucketUpper(idx)) / 2;
}

const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const nsToUs = (ns: number): number => round3(ns / 1000);

const EMPTY_SUMMARY: LatencySummary = Object.freeze({
  count: 0,
  meanUs: 0,
  minUs: 0,
  p50Us: 0,
  p95Us: 0,
  p99Us: 0,
  maxUs: 0,
});

export interface LatencyTrackerOptions {
  /** Total rolling window length in ms. Default 60_000. */
  windowMs?: number;
  /** Number of slices in the ring. Default 6. */
  slices?: number;
}

export type SummaryScope = 'window' | 'lifetime';

export class LatencyTracker {
  private readonly sliceCounts: Uint32Array[];
  private readonly sliceSumNs: Float64Array;
  private readonly sliceSamples: Float64Array;
  private readonly sliceMs: number;
  private cursor = 0;
  private sliceStartMs: number;
  private sinceRotateCheck = 0;

  private readonly lifeCounts = new Float64Array(BUCKET_COUNT);
  private lifeSamples = 0;
  private lifeSumNs = 0;
  private lifeMinNs = Number.POSITIVE_INFINITY;
  private lifeMaxNs = 0;

  private readonly scratch = new Float64Array(BUCKET_COUNT);

  constructor(opts: LatencyTrackerOptions = {}) {
    const windowMs = opts.windowMs ?? 60_000;
    const slices = Math.max(2, opts.slices ?? 6);
    this.sliceMs = Math.max(1, windowMs / slices);
    this.sliceCounts = Array.from({ length: slices }, () => new Uint32Array(BUCKET_COUNT));
    this.sliceSumNs = new Float64Array(slices);
    this.sliceSamples = new Float64Array(slices);
    this.sliceStartMs = performance.now();
  }

  /** Current monotonic time in ns. Pair with recordSince(). */
  static nowNs(): bigint {
    return process.hrtime.bigint();
  }

  /** Record one latency sample in nanoseconds. Hot path: no allocation. */
  record(ns: number): void {
    if ((++this.sinceRotateCheck & 63) === 0) this.rotate(performance.now());

    const v = ns > 0 ? ns : 0;
    const idx = bucketIndex(v);

    this.sliceCounts[this.cursor]![idx]! += 1;
    this.sliceSumNs[this.cursor]! += v;
    this.sliceSamples[this.cursor]! += 1;

    this.lifeCounts[idx]! += 1;
    this.lifeSamples += 1;
    this.lifeSumNs += v;
    if (v < this.lifeMinNs) this.lifeMinNs = v;
    if (v > this.lifeMaxNs) this.lifeMaxNs = v;
  }

  /** Record elapsed time since an hrtime bigint taken earlier. Returns elapsed ns. */
  recordSince(startHrNs: bigint): number {
    const ns = Number(process.hrtime.bigint() - startHrNs);
    this.record(ns);
    return ns;
  }

  /** Percentiles in microseconds. Call off the hot path (e.g. 1 Hz metrics tick). */
  summary(scope: SummaryScope = 'window'): LatencySummary {
    if (scope === 'lifetime') {
      return this.summarize(this.lifeCounts, this.lifeSamples, this.lifeSumNs, this.lifeMinNs, this.lifeMaxNs);
    }

    this.rotate(performance.now());
    const merged = this.scratch;
    merged.fill(0);
    let samples = 0;
    let sumNs = 0;
    for (let s = 0; s < this.sliceCounts.length; s++) {
      const c = this.sliceCounts[s]!;
      for (let i = 0; i < BUCKET_COUNT; i++) merged[i]! += c[i]!;
      samples += this.sliceSamples[s]!;
      sumNs += this.sliceSumNs[s]!;
    }
    return this.summarize(merged, samples, sumNs, Number.NaN, Number.NaN);
  }

  /** Clear everything (window and lifetime). */
  reset(): void {
    for (const c of this.sliceCounts) c.fill(0);
    this.sliceSumNs.fill(0);
    this.sliceSamples.fill(0);
    this.lifeCounts.fill(0);
    this.lifeSamples = 0;
    this.lifeSumNs = 0;
    this.lifeMinNs = Number.POSITIVE_INFINITY;
    this.lifeMaxNs = 0;
    this.cursor = 0;
    this.sliceStartMs = performance.now();
  }

  private rotate(nowMs: number): void {
    const elapsed = nowMs - this.sliceStartMs;
    if (elapsed < this.sliceMs) return;
    const steps = Math.floor(elapsed / this.sliceMs);
    const clear = Math.min(steps, this.sliceCounts.length);
    for (let i = 0; i < clear; i++) {
      this.cursor = (this.cursor + 1) % this.sliceCounts.length;
      this.sliceCounts[this.cursor]!.fill(0);
      this.sliceSumNs[this.cursor] = 0;
      this.sliceSamples[this.cursor] = 0;
    }
    this.sliceStartMs += steps * this.sliceMs;
  }

  /**
   * exactMin/exactMax: pass NaN to derive from bucket bounds (window scope).
   */
  private summarize(
    counts: ArrayLike<number>,
    total: number,
    sumNs: number,
    exactMinNs: number,
    exactMaxNs: number,
  ): LatencySummary {
    if (total === 0) return EMPTY_SUMMARY;

    const r50 = Math.ceil(total * 0.5);
    const r95 = Math.ceil(total * 0.95);
    const r99 = Math.ceil(total * 0.99);

    let p50 = -1;
    let p95 = -1;
    let p99 = -1;
    let firstIdx = -1;
    let lastIdx = 0;
    let cum = 0;

    for (let i = 0; i < BUCKET_COUNT; i++) {
      const c = counts[i]!;
      if (c === 0) continue;
      if (firstIdx < 0) firstIdx = i;
      lastIdx = i;
      cum += c;
      if (p50 < 0 && cum >= r50) p50 = bucketMid(i);
      if (p95 < 0 && cum >= r95) p95 = bucketMid(i);
      if (p99 < 0 && cum >= r99) p99 = bucketMid(i);
    }

    const minNs = Number.isNaN(exactMinNs) ? bucketLower(firstIdx) : exactMinNs;
    const maxNs = Number.isNaN(exactMaxNs) ? bucketUpper(lastIdx) : exactMaxNs;

    return {
      count: total,
      meanUs: nsToUs(sumNs / total),
      minUs: nsToUs(minNs),
      p50Us: nsToUs(p50),
      p95Us: nsToUs(p95),
      p99Us: nsToUs(p99),
      maxUs: nsToUs(maxNs),
    };
  }
}
