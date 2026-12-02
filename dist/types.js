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
export const CONTRACT_VERSION = 1;
/* ------------------------------------------------------------------------------------
 * 1. Fixed-point helpers
 * ---------------------------------------------------------------------------------- */
export const SCALE_DIGITS = 4;
export const PRICE_SCALE = 10_000; // 10^SCALE_DIGITS
export const QTY_SCALE = 10_000;
/**
 * Convert a decimal value to fixed-point.
 *  - string input is parsed digit-by-digit (NO float math) and rounded half-up at the
 *    5th decimal. This is the preferred path ("189.2500").
 *  - number input is rounded once at the boundary (venues that emit floats force this).
 * Returns NaN for malformed / unsafe input (never throws: hot-path friendly).
 * Callers must check `Number.isSafeInteger(result)`.
 */
export function decimalToFixed(input, scaleDigits = SCALE_DIGITS) {
    if (typeof input === 'number') {
        if (!Number.isFinite(input))
            return Number.NaN;
        const out = Math.round(input * 10 ** scaleDigits);
        return Number.isSafeInteger(out) ? out + 0 : Number.NaN; // "+ 0" normalizes -0
    }
    const m = DECIMAL_RE.exec(input.trim());
    if (m === null)
        return Number.NaN;
    const negative = m[1] === '-';
    const intPart = m[2];
    const fracRaw = m[3] ?? '';
    const fracKept = fracRaw.slice(0, scaleDigits).padEnd(scaleDigits, '0');
    const roundUp = fracRaw.length > scaleDigits && (fracRaw.charCodeAt(scaleDigits) >= 53 /* '5' */);
    let out = Number(intPart + fracKept) + (roundUp ? 1 : 0);
    if (!Number.isSafeInteger(out))
        return Number.NaN;
    if (negative)
        out = -out;
    return out + 0;
}
const DECIMAL_RE = /^(-?)(\d+)(?:\.(\d+))?$/;
/** Display only. 1_892_500 -> "189.2500". */
export function fixedToDecimalString(fixed, scaleDigits = SCALE_DIGITS) {
    const sign = fixed < 0 ? '-' : '';
    const abs = Math.abs(fixed);
    const scale = 10 ** scaleDigits;
    const whole = Math.floor(abs / scale);
    const frac = String(abs - whole * scale).padStart(scaleDigits, '0');
    return `${sign}${whole}.${frac}`;
}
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
};
//# sourceMappingURL=types.js.map