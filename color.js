// Flat Color Utilities: Hex <-> HSL, discrete shade stepping, and color harmonies

export const FLAT_STARTER_PALETTE = [
  '#D94343', // Red
  '#E67E22', // Orange
  '#E8B931', // Yellow
  '#37A862', // Green
  '#259B9A', // Teal
  '#2E6CE6', // Blue
  '#6C5CE7', // Indigo
  '#C74B8C', // Magenta
  '#232629', // Charcoal
  '#6E7681', // Slate
  '#B8BEC6', // Mist
  '#FFFFFF', // White
];

export function normalizeHex(hex) {
  if (!hex || typeof hex !== 'string') return '#2E6CE6';
  let h = hex.trim().replace(/^#/, '');
  if (h.length === 3) {
    h = h.split('').map(c => c + c).join('');
  }
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return null;
  return '#' + h.toUpperCase();
}

export function hexToHsl(hex) {
  const norm = normalizeHex(hex) || '#2E6CE6';
  const r = parseInt(norm.slice(1, 3), 16) / 255;
  const g = parseInt(norm.slice(3, 5), 16) / 255;
  const b = parseInt(norm.slice(5, 7), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      case b:
        h = (r - g) / d + 4;
        break;
    }
    h *= 60;
  }

  return { h: Math.round(h), s: Math.round(s * 100), l: Math.round(l * 100) };
}

export function hslToHex(h, s, l) {
  const hh = ((h % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(100, s)) / 100;
  const ll = Math.max(0, Math.min(100, l)) / 100;

  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r = 0, g = 0, b = 0;

  if (hh < 60) [r, g, b] = [c, x, 0];
  else if (hh < 120) [r, g, b] = [x, c, 0];
  else if (hh < 180) [r, g, b] = [0, c, x];
  else if (hh < 240) [r, g, b] = [0, x, c];
  else if (hh < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  const toHex = v => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return ('#' + toHex(r) + toHex(g) + toHex(b)).toUpperCase();
}

/**
 * Step a color lighter (+steps) or darker (-steps) in crisp discrete lightness increments.
 */
export function stepShade(hex, steps = 1) {
  const { h, s, l } = hexToHsl(hex);
  const delta = steps * 10;
  const nextL = Math.max(8, Math.min(95, l + delta));
  // Slight saturation easing near extremes so flat tints stay clean and readable
  const nextS = s > 0 ? Math.max(12, Math.min(92, nextL > 82 ? s * 0.85 : s)) : 0;
  return hslToHex(h, nextS, nextL);
}

/**
 * Generate a 9-step discrete flat shade ramp for the active color's hue & saturation.
 */
export function buildShadeRamp(hex) {
  const { h, s } = hexToHsl(hex);
  const levels = [92, 82, 72, 62, 52, 42, 32, 22, 14];
  return levels.map(l => hslToHex(h, s, l));
}

/**
 * Generate matching flat color schemes from a base color.
 */
export function buildColorScheme(hex, mode = 'complementary') {
  const { h, s, l } = hexToHsl(hex);
  const baseS = s < 12 ? 55 : s;
  const baseL = Math.max(28, Math.min(68, l));

  switch (mode) {
    case 'complementary':
      return [
        hslToHex(h, baseS, Math.min(86, baseL + 28)),
        hslToHex(h, baseS, baseL),
        hslToHex(h, baseS, Math.max(20, baseL - 18)),
        hslToHex(h + 180, baseS, baseL),
        hslToHex(h + 180, baseS, Math.min(86, baseL + 28)),
      ];
    case 'analogous':
      return [
        hslToHex(h - 40, baseS, baseL),
        hslToHex(h - 20, baseS, baseL),
        hslToHex(h, baseS, baseL),
        hslToHex(h + 20, baseS, baseL),
        hslToHex(h + 40, baseS, baseL),
      ];
    case 'triadic':
      return [
        hslToHex(h, baseS, baseL),
        hslToHex(h + 120, baseS, baseL),
        hslToHex(h + 240, baseS, baseL),
        hslToHex(h + 120, baseS, Math.min(88, baseL + 26)),
        hslToHex(h + 240, baseS, Math.min(88, baseL + 26)),
      ];
    case 'split':
      return [
        hslToHex(h, baseS, baseL),
        hslToHex(h + 150, baseS, baseL),
        hslToHex(h + 210, baseS, baseL),
        hslToHex(h + 150, baseS, Math.min(88, baseL + 26)),
        hslToHex(h + 210, baseS, Math.min(88, baseL + 26)),
      ];
    case 'monochrome':
      return [
        hslToHex(h, s, 88),
        hslToHex(h, s, 72),
        hslToHex(h, s, 54),
        hslToHex(h, s, 38),
        hslToHex(h, s, 22),
      ];
    default:
      return [hex];
  }
}

export function getContrastingInk(hex) {
  const norm = normalizeHex(hex);
  if (!norm) return '#1A1A18';
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 148 ? '#1A1A18' : '#FFFFFF';
}
