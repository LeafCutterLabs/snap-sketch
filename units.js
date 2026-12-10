// CAD Units & Scale Conversion Engine
// Canonical scale factor is stored as pxPerMm (pixels per 1 millimeter).
// Default: 20 px = 1 mm  (so 20mm x 10mm = 400px x 200px).

export const VALID_UNITS = ['mm', 'cm', 'in', 'px'];

export const MM_PER_UNIT = {
  mm: 1,
  cm: 10,
  in: 25.4,
};

/**
 * Pixels per 1 unit of `unit` given `pxPerMm`.
 */
export function getPxPerUnit(unit, pxPerMm) {
  const scale = Number(pxPerMm) > 0 ? Number(pxPerMm) : 20;
  if (unit === 'px') return 1;
  return scale * (MM_PER_UNIT[unit] || 1);
}

/**
 * Convert pixels to target unit value.
 */
export function pxToUnit(px, unit, pxPerMm) {
  return px / getPxPerUnit(unit, pxPerMm);
}

/**
 * Convert a numeric value in `unit` to pixels.
 */
export function unitToPx(val, unit, pxPerMm) {
  return val * getPxPerUnit(unit, pxPerMm);
}

/**
 * Format a numeric value cleanly (stripping trailing zeros).
 */
export function formatNumber(val, maxDecimals = 2) {
  if (!Number.isFinite(val)) return '0';
  const rounded = Number(val.toFixed(maxDecimals));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

/**
 * Format a pixel length in the requested display unit.
 */
export function formatLength(px, unit, pxPerMm, includeUnit = true) {
  const val = pxToUnit(px, unit, pxPerMm);
  const decimals = unit === 'px' ? 0 : unit === 'in' ? 3 : 2;
  const num = formatNumber(val, decimals);
  return includeUnit ? `${num} ${unit}` : num;
}

/**
 * Format width x height in the requested unit.
 */
export function formatDims(wPx, hPx, unit, pxPerMm) {
  const wStr = formatLength(wPx, unit, pxPerMm, false);
  const hStr = formatLength(hPx, unit, pxPerMm, false);
  return `${wStr} × ${hStr} ${unit}`;
}

/**
 * Format dual readout showing both CAD physical unit and pixels.
 */
export function formatDualDims(wPx, hPx, unit, pxPerMm) {
  const primary = formatDims(wPx, hPx, unit, pxPerMm);
  const secondaryUnit = unit === 'px' ? 'mm' : 'px';
  const secondary = formatDims(wPx, hPx, secondaryUnit, pxPerMm);
  return `${primary} (${secondary})`;
}

/**
 * Parse a user-entered length string into pixels.
 * Supports explicit unit suffixes regardless of active unit:
 *   "20mm", "400px", "2.5 cm", "1in", "1.5\"", or plain numbers like "20" (uses activeUnit).
 * Also supports simple single-operator math like "20mm + 5mm" or "400px / 2".
 * Returns a number (pixels) or null if invalid.
 */
export function parseLength(raw, activeUnit = 'mm', pxPerMm = 20) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? unitToPx(raw, activeUnit, pxPerMm) : null;
  }
  const str = String(raw).trim().toLowerCase();
  if (!str) return null;

  const parseToken = token => {
    const m = token.trim().match(/^([+-]?\d*\.?\d+)\s*(px|mm|cm|in|")?$/);
    if (!m) return null;
    const num = parseFloat(m[1]);
    if (!Number.isFinite(num)) return null;
    const suffix = m[2] === '"' ? 'in' : m[2];
    const unit = suffix || activeUnit;
    return { val: num, px: unitToPx(num, unit, pxPerMm), hasUnit: !!suffix };
  };

  // Single token fast path
  const single = parseToken(str);
  if (single) return single.px;

  // Simple binary arithmetic: A (+|-|*|/) B
  const expr = str.match(/^(.+?)\s*([+\-*/])\s*(.+)$/);
  if (!expr) return null;
  const left = parseToken(expr[1]);
  const op = expr[2];
  const right = parseToken(expr[3]);
  if (!left || !right) return null;

  if (op === '+') return left.px + right.px;
  if (op === '-') return left.px - right.px;
  if (op === '*') return left.px * right.val;
  if (op === '/') return right.val !== 0 ? left.px / right.val : null;
  return null;
}

/**
 * Pick a clean, human-friendly CAD scale bar length in the active unit
 * that renders around 80-160px wide on the canvas.
 */
export function pickScaleBarLength(unit, pxPerMm) {
  const pxPer = getPxPerUnit(unit, pxPerMm);
  const candidates =
    unit === 'px'
      ? [20, 50, 100, 200, 500]
      : unit === 'in'
        ? [0.1, 0.25, 0.5, 1, 2, 5, 10]
        : [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500];

  let best = candidates[0];
  let bestDiff = Infinity;
  for (const c of candidates) {
    const px = c * pxPer;
    const diff = Math.abs(px - 110);
    if (px >= 36 && px <= 240 && diff < bestDiff) {
      bestDiff = diff;
      best = c;
    }
  }
  return {
    units: best,
    px: best * pxPer,
    label: `${formatNumber(best, 2)} ${unit}`,
  };
}
