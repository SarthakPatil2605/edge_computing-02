/**
 * =====================================================================================
 *  SHARED DATA CONTRACT  —  edge-market-normalizer  (contract version 1)
 * =====================================================================================
 *  This file is the single source of truth between:
 *    - the edge engine (producer of snapshots / price bands / metrics)
 *    - the pre-trade risk engine (consumer)
 *    - the simulator, the dashboard, and the persistence worker
 *
 *  It has ZERO runtime dependencies. Copy it as-is into the risk engine repo.
 *
 *  Rules every consumer MUST follow:
 *   1. PRICES and QUANTITIES are FIXED-POINT INTEGERS (type `number`, always a safe
 *      integer). Real value = integer / SCALE. Never convert to float for comparisons
 *      or arithmetic. Convert to decimal only for display (`fixedToDecimalString`).
 *   2. PRICE_SCALE = QTY_SCALE = 10_000  (4 decimal places).
 *        189.2500 USD  ->  1_892_500
 *        1.5 shares    ->  15_000
 *   3. Timestamps on the wire are epoch time (ms or µs, as named in the field).
 *      Process-local `bigint` hrtime values NEVER cross a process boundary.
 *   4. Everything on the Risk Engine wire is newline-delimited JSON (NDJSON) over TCP.
 *      No bigint, no NaN, no Infinity, ever.
 * =====================================================================================
 */

export const CONTRACT_VERSION = 1 as const;

/* ------------------------------------------------------------------------------------
 * 1. Fixed-point helpers
 * ---------------------------------------------------------------------------------- */

export const SCALE_DIGITS = 4 as const;
export const PRICE_SCALE = 10_000 as const; // 10^SCALE_DIGITS
export const QTY_SCALE = 10_000 as const;

/** Integer = decimal price * PRICE_SCALE. */
export type FixedPrice = number;
/** Integer = decimal quantity * QTY_SCALE. */
export type FixedQty = number;

/**
 * Convert a decimal value to fixed-point.
 *  - string input is parsed digit-by-digit (NO float math) and rounded half-up at the
 *    5th decimal. This is the preferred path ("189.2500").
 *  - number input is rounded once at the boundary (venues that emit floats force this).
 * Returns NaN for malformed / unsafe input (never throws: hot-path friendly).
 * Callers must check `Number.isSafeInteger(result)`.
 */
export function decimalToFixed(input: string | number, scaleDigits: number = SCALE_DIGITS): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return Number.NaN;
    const out = Math.round(input * 10 ** scaleDigits);
    return Number.isSafeInteger(out) ? out + 0 : Number.NaN; // "+ 0" normalizes -0
  }

  const m = DECIMAL_RE.exec(input.trim());
  if (m === null) return Number.NaN;

  const negative = m[1] === '-';
  const intPart = m[2] as string;
  const fracRaw = m[3] ?? '';
  const fracKept = fracRaw.slice(0, scaleDigits).padEnd(scaleDigits, '0');
  const roundUp = fracRaw.length > scaleDigits && (fracRaw.charCodeAt(scaleDigits) >= 53 /* '5' */);

  let out = Number(intPart + fracKept) + (roundUp ? 1 : 0);
  if (!Number.isSafeInteger(out)) return Number.NaN;
  if (negative) out = -out;
  return out + 0;
}
const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

/** Display only. 1_892_500 -> "189.2500". */
export function fixedToDecimalString(fixed: number, scaleDigits: number = SCALE_DIGITS): string {
  const sign = fixed < 0 ? '-' : '';
  const abs = Math.abs(fixed);
  const scale = 10 ** scaleDigits;
  const whole = Math.floor(abs / scale);
  const frac = String(abs - whole * scale).padStart(scaleDigits, '0');
  return `${sign}${whole}.${frac}`;
}

/* ------------------------------------------------------------------------------------
 * 2. Raw venue schemas (what the wire looks like BEFORE normalization)
 *    Intentionally inconsistent, like real life.
 * ---------------------------------------------------------------------------------- */

export type VenueId = 'A' | 'B';
export type Side = 'BID' | 'ASK';
export type TickAction = 'ADD' | 'MODIFY' | 'CANCEL' | 'TRADE';

/**
 * VenueA: compact keys, US-suffixed symbols, price as STRING, ms timestamps,
 * single-letter codes. For act "t" (trade), `side` is the AGGRESSOR side.
 */
export interface RawVenueAMessage {
  v: 'A';
  sym: string; // "AAPL.US"
  seq: number; // per-symbol monotonic sequence
  ts: number; // exchange time, epoch ms
  act: 'a' | 'm' | 'd' | 't'; // add | modify | delete(cancel) | trade
  side: 'B' | 'S';
  px: string; // "189.2500"
  qty: number; // may be fractional
}

/**
 * VenueB: verbose keys, bare symbols, price as FLOAT, µs timestamps, upper-case words.
 * For type "EXEC" (trade), `direction` is the AGGRESSOR side.
 */
export interface RawVenueBMessage {
  venue: 'B';
  symbol: string; // "AAPL"
  sequence: number; // per-symbol monotonic sequence
  timestampUs: number; // exchange time, epoch µs
  type: 'NEW' | 'AMEND' | 'CANCEL' | 'EXEC';
  direction: 'BUY' | 'SELL';
  price: number; // 189.25 (float!)
  size: number;
}

export type RawVenueMessage = RawVenueAMessage | RawVenueBMessage;

/* ------------------------------------------------------------------------------------
 * 3. Canonical tick (output of the normalizer, input of the order book + persistence)
 * ---------------------------------------------------------------------------------- */

/**
 * Canonical action semantics on an aggregated L2 book (price-level granularity):
 *   ADD     qty is ADDED to the level at `price` (level created if absent).
 *   MODIFY  level qty is SET to `qty` (absolute). qty 0 removes the level.
 *   CANCEL  `qty` is REMOVED from the level. qty 0 or >= level qty removes the level.
 *   TRADE   `qty` is CONSUMED from the RESTING side. `side` is the resting side
 *           (aggressor BUY => side 'ASK'). The normalizer does the flip, so
 *           downstream code never has to know venue conventions.
 * Levels whose qty reaches 0 are always deleted from the book.
 */
export interface CanonicalTick {
  venue: VenueId;
  symbol: string; // canonical symbol, venue suffix stripped: "AAPL"
  seqId: number; // venue's per-symbol sequence number
  action: TickAction;
  side: Side;
  price: FixedPrice;
  qty: FixedQty;
  exchangeTsUs: number; // venue timestamp, epoch µs
  recvTsMs: number; // edge receive wall clock, epoch ms
}

/**
 * Process-local wrapper used on the hot path. `recvHrNs` is a process.hrtime.bigint()
 * taken at the socket read. It is only valid inside this process; never serialize it.
 */
export interface IngestedTick {
  tick: CanonicalTick;
  recvHrNs: bigint;
}

/* ------------------------------------------------------------------------------------
 * 4. Normalizer results
 * ---------------------------------------------------------------------------------- */

export type DropReason = 'DUPLICATE' | 'STALE' | 'INVALID' | 'UNKNOWN_SYMBOL' | 'BACKPRESSURE';

export interface SequenceGap {
  venue: VenueId;
  symbol: string;
  expectedSeq: number;
  receivedSeq: number;
  missing: number; // receivedSeq - expectedSeq
}

export type NormalizeResult =
  | { status: 'OK'; tick: CanonicalTick; gap: SequenceGap | null }
  | { status: 'DROPPED'; reason: DropReason; detail?: string };

/* ------------------------------------------------------------------------------------
 * 5. Order book outputs (what the Risk Engine consumes)
 * ---------------------------------------------------------------------------------- */

export interface PriceLevel {
  price: FixedPrice;
  qty: FixedQty;
}

export interface OrderBookSnapshot {
  symbol: string;
  /** Increments by 1 on every book mutation. Lets consumers detect staleness/changes. */
  version: number;
  /** Highest bid first. Length <= requested depth. */
  bids: PriceLevel[];
  /** Lowest ask first. Length <= requested depth. */
  asks: PriceLevel[];
  bestBid: PriceLevel | null;
  bestAsk: PriceLevel | null;
  /** (bestBid + bestAsk) / 2, rounded half-up to the fixed-point grid. null if a side is empty. */
  midPrice: FixedPrice | null;
  /** bestAsk - bestBid. Negative or zero => crossed/locked. null if a side is empty. */
  spread: FixedPrice | null;
  /** true if bestBid >= bestAsk. Risk engine should treat as "do not trust". */
  crossed: boolean;
  lastTradePrice: FixedPrice | null;
  /** Edge wall clock of the last mutation, epoch ms. */
  updatedAtMs: number;
}

export type PriceBandInvalidReason = 'UNKNOWN_SYMBOL' | 'EMPTY_SIDE' | 'CROSSED_BOOK';

/**
 * Allowed price corridor around mid for pre-trade checks.
 *   lower = floor(mid * (10_000 - bandBps) / 10_000)
 *   upper = ceil (mid * (10_000 + bandBps) / 10_000)
 * An order priced outside [lower, upper] should be rejected.
 * bandBps is basis points: 100 bps = 1%.
 */
export type PriceBand =
  | {
      valid: true;
      symbol: string;
      bookVersion: number;
      bandBps: number;
      midPrice: FixedPrice;
      lower: FixedPrice;
      upper: FixedPrice;
      bestBid: FixedPrice;
      bestAsk: FixedPrice;
      updatedAtMs: number;
    }
  | {
      valid: false;
      symbol: string;
      reason: PriceBandInvalidReason;
    };

/* ------------------------------------------------------------------------------------
 * 6. Risk Engine wire protocol  (TCP, newline-delimited JSON, one object per line)
 *    Client -> Edge: RiskRequest.   Edge -> Client: RiskResponse | RiskPush.
 *    Match responses to requests by `id` (client-chosen, unique per connection).
 * ---------------------------------------------------------------------------------- */

export type RiskRequest =
  | { id: number; op: 'PING' }
  | { id: number; op: 'SNAPSHOT'; symbol: string; depth?: number } // depth default 5, max 50
  | { id: number; op: 'PRICE_BAND'; symbol: string; bandBps: number }
  | { id: number; op: 'SUBSCRIBE'; symbols: string[]; bandBps: number } // server pushes BAND_UPDATE
  | { id: number; op: 'UNSUBSCRIBE'; symbols: string[] };

export type RiskErrorCode = 'BAD_REQUEST' | 'UNKNOWN_SYMBOL' | 'INTERNAL';

export type RiskResponse =
  | { id: number; ok: true; op: 'PONG'; serverTimeMs: number }
  | { id: number; ok: true; op: 'SNAPSHOT'; serverReadUs: number; snapshot: OrderBookSnapshot }
  | { id: number; ok: true; op: 'PRICE_BAND'; serverReadUs: number; band: PriceBand }
  | { id: number; ok: true; op: 'SUBSCRIBED' | 'UNSUBSCRIBED'; symbols: string[] }
  | { id: number; ok: false; error: RiskErrorCode; message: string };

/** Unsolicited message (no `id`). Pushed after any book change for subscribed symbols. */
export interface RiskPush {
  push: 'BAND_UPDATE';
  band: PriceBand;
}

/* ------------------------------------------------------------------------------------
 * 7. Metrics (edge -> dashboard over WebSocket, ~1 Hz)
 * ---------------------------------------------------------------------------------- */

/** All latency values in MICROSECONDS (fractional, 3 decimals = ns resolution). */
export interface LatencySummary {
  count: number;
  meanUs: number;
  minUs: number;
  p50Us: number;
  p95Us: number;
  p99Us: number;
  maxUs: number;
}

export interface VenueMetrics {
  received: number;
  normalized: number;
  duplicates: number;
  stale: number;
  invalid: number;
  gaps: number;
  missingTotal: number;
}

export interface PersistenceMetrics {
  queued: number; // ticks sent to worker
  flushed: number; // ticks confirmed written
  batches: number;
  lastBatchMs: number;
  lagTicks: number; // queued - flushed
}

export interface Metrics {
  ts: number; // epoch ms
  uptimeS: number;
  /** Messages/sec over the last window (default 1s). */
  throughputMsgPerSec: number;
  totals: {
    received: number;
    normalized: number;
    duplicates: number;
    stale: number;
    invalid: number;
    gaps: number;
    backpressureDrops: number;
    bookUpdates: number;
  };
  perVenue: Record<VenueId, VenueMetrics>;
  /** socket read -> order book updated (rolling window). */
  ingestToCache: LatencySummary;
  /** Risk request parsed -> response object built, server side (rolling window). */
  snapshotRead: LatencySummary;
  persistence: PersistenceMetrics;
}

/* ------------------------------------------------------------------------------------
 * 8. Persistence worker messages (main thread <-> worker_threads worker)
 * ---------------------------------------------------------------------------------- */

export type PersistCommand =
  | { type: 'TICKS'; ticks: CanonicalTick[] }
  | { type: 'SNAPSHOT'; snapshot: OrderBookSnapshot }
  | { type: 'FLUSH' }
  | { type: 'CLOSE' };

export type PersistEvent =
  | { type: 'READY' }
  | { type: 'BATCH_WRITTEN'; ticks: number; durationMs: number }
  | { type: 'ERROR'; message: string };

/* ------------------------------------------------------------------------------------
 * 9. Default ports / limits
 * ---------------------------------------------------------------------------------- */

export const DEFAULTS = {
  feedPort: 9101, // simulator -> edge   (TCP NDJSON)
  riskPort: 9102, // risk engine <-> edge (TCP NDJSON)
  dashboardPort: 8080, // HTTP + WebSocket
  snapshotDepth: 5,
  maxSnapshotDepth: 50,
  priceBandBps: 100, // 1%
} as const;
