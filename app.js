import {
  FLAT_STARTER_PALETTE,
  normalizeHex,
  stepShade,
  buildShadeRamp,
  buildColorScheme,
  getContrastingInk,
} from './color.js';
import {
  snapToGrid,
  getShapeBounds,
  snapMoveRect,
  snapDimensionAndEdge,
} from './snap.js';
import {
  VALID_UNITS,
  formatLength,
  formatDims,
  formatDualDims,
  formatNumber,
  parseLength,
  pickScaleBarLength,
  normalizeAngle,
  snapAngle,
  parseAngle,
  formatAngle,
  rotatePoint,
} from './units.js';

const STORAGE_KEY = 'snapsketch_state_v1';
const HANDLE_SIZE = 8;

const state = {
  canvas: { w: 1200, h: 800, bg: '#FFFFFF' },
  zoom: 1,
  showGrid: true,
  gridSize: 20,
  snapGrid: true,
  snapSmart: true,
  cad: {
    unit: 'mm',
    pxPerMm: 20,
    showDims: true,
    angleSnap: 15,
    nudge: '1px', // arrow-key move step; any length string parseLength accepts
  },
  tool: 'select',
  colorTarget: 'fill', // 'fill' | 'stroke'
  schemeMode: 'complementary',
  defaults: {
    fillEnabled: true,
    fillColor: '#F5C2C2',
    strokeEnabled: true,
    strokeColor: '#D94343',
    strokeWidth: 3,
    strokeDash: false,
    cornerRadius: 0,
  },
  layers: [
    { id: 1, name: 'Layer 1', visible: true, locked: false, opacity: 1 },
  ],
  activeLayerId: 1,
  shapes: [],
  selectedIds: [],
  clipboard: [],
  history: [],
  historyIndex: -1,
  // Transient interaction state
  guides: [],
  sizeMatches: [],
  liveBadge: null,
  marquee: null,
  editingLabelId: null,
};

let nextId = 1;
let nextLayerId = 2;
let nextGroupId = 1;
let interaction = null; // { mode: 'draw'|'move'|'resize'|'marquee'|'endpoint', ... }
let toastTimer = null;

// DOM refs
const $ = id => document.getElementById(id);
const canvas = $('sketch-canvas');
const ctx = canvas.getContext('2d');
const stageWrap = $('stage-wrap');
const canvasShell = $('canvas-shell');
const inlineLabelInput = $('inline-label-input');

// ---------------- Utility ----------------

function cloneShapes(list) {
  return list.map(s => ({ ...s }));
}

/**
 * Arrow-key nudge step in canvas pixels, parsed with the CAD scale factor
 * (e.g. "10px", ".25mm", "0.1in"). Returns null if the string is invalid or not positive.
 */
function getNudgePx(raw = state.cad.nudge) {
  const px = parseLength(raw, state.cad.unit, state.cad.pxPerMm);
  return px !== null && Number.isFinite(px) && px > 0 ? px : null;
}

function getSelectedShapes() {
  return state.shapes.filter(s => state.selectedIds.includes(s.id));
}

function getPrimarySelected() {
  if (state.selectedIds.length === 0) return null;
  return state.shapes.find(s => s.id === state.selectedIds[0]) || null;
}

function getLayerById(id) {
  return state.layers.find(l => l.id === id) || null;
}

function getActiveLayer() {
  return getLayerById(state.activeLayerId) || state.layers[state.layers.length - 1];
}

function ensureLayers() {
  if (!Array.isArray(state.layers) || state.layers.length === 0) {
    state.layers = [{ id: 1, name: 'Layer 1', visible: true, locked: false, opacity: 1 }];
  }
  state.layers = state.layers.map((l, idx) => ({
    id: typeof l.id === 'number' ? l.id : idx + 1,
    name: l.name || `Layer ${idx + 1}`,
    visible: l.visible !== false,
    locked: !!l.locked,
    opacity: typeof l.opacity === 'number' ? Math.max(0.1, Math.min(1, l.opacity)) : 1,
  }));
  const maxLId = state.layers.reduce((m, l) => Math.max(m, l.id), 0);
  if (nextLayerId <= maxLId) nextLayerId = maxLId + 1;
  if (!getLayerById(state.activeLayerId)) {
    state.activeLayerId = state.layers[state.layers.length - 1].id;
  }
  const fallbackId = state.layers[0].id;
  let maxGId = 0;
  for (const s of state.shapes) {
    if (!getLayerById(s.layerId)) s.layerId = fallbackId;
    if (typeof s.groupId === 'number' && s.groupId > maxGId) maxGId = s.groupId;
  }
  if (nextGroupId <= maxGId) nextGroupId = maxGId + 1;
  cleanupGroups();
}

function cleanupGroups() {
  const counts = new Map();
  for (const s of state.shapes) {
    if (s.groupId) counts.set(s.groupId, (counts.get(s.groupId) || 0) + 1);
  }
  for (const s of state.shapes) {
    if (s.groupId && (counts.get(s.groupId) || 0) < 2) {
      delete s.groupId;
    }
  }
}

function getGroupMembers(groupId) {
  if (!groupId) return [];
  return state.shapes.filter(s => s.groupId === groupId);
}

function expandIdsWithGroups(ids) {
  const out = new Set();
  for (const id of ids) {
    const s = state.shapes.find(item => item.id === id);
    if (!s || !isShapeEditable(s)) continue;
    if (s.groupId) {
      for (const m of getGroupMembers(s.groupId)) {
        if (isShapeEditable(m)) out.add(m.id);
      }
    } else {
      out.add(s.id);
    }
  }
  return Array.from(out);
}

function getSelectedSingleGroupId() {
  const selected = getSelectedShapes();
  if (selected.length < 2) return null;
  const gid = selected[0].groupId;
  if (!gid) return null;
  if (!selected.every(s => s.groupId === gid)) return null;
  const allMembers = getGroupMembers(gid);
  return allMembers.length === selected.length ? gid : null;
}

function getShapesGroupBounds(list) {
  const bs = list.map(getShapeBounds);
  const x = Math.min(...bs.map(b => b.x));
  const y = Math.min(...bs.map(b => b.y));
  const right = Math.max(...bs.map(b => b.right));
  const bottom = Math.max(...bs.map(b => b.bottom));
  const w = right - x;
  const h = bottom - y;
  return { x, y, w, h, right, bottom, cx: x + w / 2, cy: y + h / 2 };
}

function isShapeVisible(s) {
  const layer = getLayerById(s.layerId);
  return !!(layer && layer.visible);
}

function isShapeEditable(s) {
  const layer = getLayerById(s.layerId);
  return !!(layer && layer.visible && !layer.locked);
}

function getVisibleShapes(excludeIds = []) {
  const excl = new Set(excludeIds);
  return state.shapes.filter(s => !excl.has(s.id) && isShapeVisible(s));
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2000);
}

function saveToStorage() {
  try {
    const payload = {
      canvas: state.canvas,
      showGrid: state.showGrid,
      gridSize: state.gridSize,
      snapGrid: state.snapGrid,
      snapSmart: state.snapSmart,
      cad: state.cad,
      defaults: state.defaults,
      layers: state.layers,
      activeLayerId: state.activeLayerId,
      nextLayerId,
      nextGroupId,
      shapes: state.shapes,
      nextId,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

function loadFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      ensureLayers();
      return;
    }
    const data = JSON.parse(raw);
    if (data.canvas) state.canvas = { ...state.canvas, ...data.canvas };
    if (typeof data.showGrid === 'boolean') state.showGrid = data.showGrid;
    if (typeof data.gridSize === 'number') state.gridSize = data.gridSize;
    if (typeof data.snapGrid === 'boolean') state.snapGrid = data.snapGrid;
    if (typeof data.snapSmart === 'boolean') state.snapSmart = data.snapSmart;
    if (data.cad) {
      if (VALID_UNITS.includes(data.cad.unit)) state.cad.unit = data.cad.unit;
      if (typeof data.cad.pxPerMm === 'number' && data.cad.pxPerMm > 0) state.cad.pxPerMm = data.cad.pxPerMm;
      if (typeof data.cad.showDims === 'boolean') state.cad.showDims = data.cad.showDims;
      if (typeof data.cad.angleSnap === 'number' && data.cad.angleSnap >= 0) state.cad.angleSnap = data.cad.angleSnap;
      if (typeof data.cad.nudge === 'string' && getNudgePx(data.cad.nudge) !== null) state.cad.nudge = data.cad.nudge;
    }
    if (data.defaults) state.defaults = { ...state.defaults, ...data.defaults };
    if (Array.isArray(data.layers)) state.layers = data.layers;
    if (typeof data.activeLayerId === 'number') state.activeLayerId = data.activeLayerId;
    if (typeof data.nextLayerId === 'number') nextLayerId = data.nextLayerId;
    if (typeof data.nextGroupId === 'number') nextGroupId = data.nextGroupId;
    if (Array.isArray(data.shapes)) state.shapes = data.shapes;
    if (typeof data.nextId === 'number') nextId = data.nextId;
    else nextId = state.shapes.reduce((m, s) => Math.max(m, s.id), 0) + 1;
  } catch {
    // Ignore corrupted storage
  }
  ensureLayers();
}

function pushHistory() {
  const snapshot = JSON.stringify({
    canvas: state.canvas,
    cad: state.cad,
    layers: state.layers,
    activeLayerId: state.activeLayerId,
    shapes: state.shapes,
  });
  if (state.history[state.historyIndex] === snapshot) return;
  state.history = state.history.slice(0, state.historyIndex + 1);
  state.history.push(snapshot);
  if (state.history.length > 80) state.history.shift();
  state.historyIndex = state.history.length - 1;
  updateHistoryButtons();
  saveToStorage();
}

function undo() {
  if (state.historyIndex <= 0) return;
  state.historyIndex--;
  restoreSnapshot(state.history[state.historyIndex]);
}

function redo() {
  if (state.historyIndex >= state.history.length - 1) return;
  state.historyIndex++;
  restoreSnapshot(state.history[state.historyIndex]);
}

function restoreSnapshot(raw) {
  const snap = JSON.parse(raw);
  state.canvas = snap.canvas;
  if (snap.cad) state.cad = { ...state.cad, ...snap.cad };
  if (Array.isArray(snap.layers)) state.layers = snap.layers;
  if (typeof snap.activeLayerId === 'number') state.activeLayerId = snap.activeLayerId;
  state.shapes = snap.shapes;
  ensureLayers();
  state.selectedIds = state.selectedIds.filter(id => {
    const s = state.shapes.find(item => item.id === id);
    return s && isShapeEditable(s);
  });
  syncCanvasSizeUI();
  syncCadUI();
  resizeCanvasElement();
  updateHistoryButtons();
  syncInspector();
  render();
  saveToStorage();
}

function updateHistoryButtons() {
  $('btn-undo').disabled = state.historyIndex <= 0;
  $('btn-redo').disabled = state.historyIndex >= state.history.length - 1;
}

// ---------------- Canvas Sizing & Zoom ----------------

function resizeCanvasElement() {
  const dpr = window.devicePixelRatio || 1;
  const cssW = Math.round(state.canvas.w * state.zoom);
  const cssH = Math.round(state.canvas.h * state.zoom);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  $('btn-zoom-fit').textContent = `${Math.round(state.zoom * 100)}%`;
}

function fitCanvasToView() {
  const pad = 64;
  const availW = Math.max(200, canvasShell.clientWidth - pad);
  const availH = Math.max(200, canvasShell.clientHeight - pad);
  const scale = Math.min(availW / state.canvas.w, availH / state.canvas.h, 1);
  state.zoom = Math.max(0.2, Math.round(scale * 20) / 20);
  resizeCanvasElement();
  render();
}

function setZoom(nextZoom) {
  state.zoom = Math.max(0.2, Math.min(3, Math.round(nextZoom * 20) / 20));
  resizeCanvasElement();
  render();
}

function getCanvasPoint(evt) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: (evt.clientX - rect.left) / state.zoom,
    y: (evt.clientY - rect.top) / state.zoom,
  };
}

// ---------------- Rendering ----------------

function drawRoundedRectPath(c, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r || 0, Math.min(w, h) / 2));
  c.beginPath();
  if (radius === 0) {
    c.rect(x, y, w, h);
    return;
  }
  c.moveTo(x + radius, y);
  c.lineTo(x + w - radius, y);
  c.quadraticCurveTo(x + w, y, x + w, y + radius);
  c.lineTo(x + w, y + h - radius);
  c.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  c.lineTo(x + radius, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - radius);
  c.lineTo(x, y + radius);
  c.quadraticCurveTo(x, y, x + radius, y);
  c.closePath();
}

function drawShape(c, s) {
  c.save();
  c.lineJoin = 'miter';
  c.lineCap = 'square';

  const rot = s.type !== 'line' && s.type !== 'arrow' ? (s.rotation || 0) : 0;
  if (rot) {
    const cx = s.x + s.w / 2;
    const cy = s.y + s.h / 2;
    c.translate(cx, cy);
    c.rotate((rot * Math.PI) / 180);
    c.translate(-cx, -cy);
  }

  if (s.strokeDash) {
    const unit = Math.max(4, (s.strokeWidth || 2) * 2.5);
    c.setLineDash([unit, unit * 0.8]);
  }

  if (s.type === 'rect' || s.type === 'square') {
    drawRoundedRectPath(c, s.x, s.y, s.w, s.h, s.cornerRadius);
    if (s.fillEnabled) {
      c.fillStyle = s.fillColor;
      c.fill();
    }
    if (s.strokeEnabled && s.strokeWidth > 0) {
      c.strokeStyle = s.strokeColor;
      c.lineWidth = s.strokeWidth;
      c.stroke();
    }
  } else if (s.type === 'circle' || s.type === 'ellipse') {
    c.beginPath();
    c.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.max(1, s.w / 2), Math.max(1, s.h / 2), 0, 0, Math.PI * 2);
    if (s.fillEnabled) {
      c.fillStyle = s.fillColor;
      c.fill();
    }
    if (s.strokeEnabled && s.strokeWidth > 0) {
      c.strokeStyle = s.strokeColor;
      c.lineWidth = s.strokeWidth;
      c.stroke();
    }
  } else if (s.type === 'triangle') {
    c.beginPath();
    c.moveTo(s.x + s.w / 2, s.y);
    c.lineTo(s.x + s.w, s.y + s.h);
    c.lineTo(s.x, s.y + s.h);
    c.closePath();
    if (s.fillEnabled) {
      c.fillStyle = s.fillColor;
      c.fill();
    }
    if (s.strokeEnabled && s.strokeWidth > 0) {
      c.strokeStyle = s.strokeColor;
      c.lineWidth = s.strokeWidth;
      c.stroke();
    }
  } else if (s.type === 'line' || s.type === 'arrow') {
    const color = s.strokeEnabled ? s.strokeColor : s.fillColor;
    const lw = Math.max(2, s.strokeWidth || 3);
    c.strokeStyle = color;
    c.fillStyle = color;
    c.lineWidth = lw;
    c.lineCap = 'round';
    c.beginPath();
    c.moveTo(s.x, s.y);
    c.lineTo(s.x2, s.y2);
    c.stroke();

    if (s.type === 'arrow') {
      c.setLineDash([]);
      const angle = Math.atan2(s.y2 - s.y, s.x2 - s.x);
      const headLen = Math.max(10, lw * 4);
      c.beginPath();
      c.moveTo(s.x2, s.y2);
      c.lineTo(
        s.x2 - headLen * Math.cos(angle - Math.PI / 6),
        s.y2 - headLen * Math.sin(angle - Math.PI / 6)
      );
      c.lineTo(
        s.x2 - headLen * Math.cos(angle + Math.PI / 6),
        s.y2 - headLen * Math.sin(angle + Math.PI / 6)
      );
      c.closePath();
      c.fill();
    }
  } else if (s.type === 'text') {
    const fontSize = Math.max(12, Math.round(s.h * 0.65));
    c.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    c.fillStyle = s.strokeEnabled ? s.strokeColor : s.fillColor;
    c.textAlign = 'left';
    c.textBaseline = 'middle';
    c.fillText(s.label || 'Label', s.x, s.y + s.h / 2);
  }

  // Optional centered label inside geometric shapes
  if (s.label && s.type !== 'text') {
    c.setLineDash([]);
    const cx = s.type === 'line' || s.type === 'arrow' ? (s.x + s.x2) / 2 : s.x + s.w / 2;
    const cy = s.type === 'line' || s.type === 'arrow'
      ? (s.y + s.y2) / 2
      : (s.type === 'triangle' ? s.y + s.h * 0.66 : s.y + s.h / 2);
    const ink = s.fillEnabled
      ? getContrastingInk(s.fillColor)
      : (state.canvas.bg === '#1F2428' ? '#FFFFFF' : '#1A1A18');
    c.fillStyle = ink;
    c.font = '600 14px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(s.label, cx, cy);
  }

  c.restore();
}

function drawCheckerboard(c, w, h) {
  const size = 12;
  c.fillStyle = '#FFFFFF';
  c.fillRect(0, 0, w, h);
  c.fillStyle = '#E5E5E0';
  for (let y = 0; y < h; y += size) {
    for (let x = 0; x < w; x += size) {
      if (((x / size) + (y / size)) % 2 === 0) {
        c.fillRect(x, y, size, size);
      }
    }
  }
}

function drawGrid(c, w, h, gs) {
  c.save();
  const isDark = state.canvas.bg === '#1F2428';
  c.strokeStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(26,26,24,0.07)';
  c.lineWidth = 1 / state.zoom;
  c.beginPath();
  for (let x = gs; x < w; x += gs) {
    c.moveTo(x, 0);
    c.lineTo(x, h);
  }
  for (let y = gs; y < h; y += gs) {
    c.moveTo(0, y);
    c.lineTo(w, y);
  }
  c.stroke();

  // Subtle major line every 5 cells
  const major = gs * 5;
  c.strokeStyle = isDark ? 'rgba(255,255,255,0.14)' : 'rgba(26,26,24,0.13)';
  c.beginPath();
  for (let x = major; x < w; x += major) {
    c.moveTo(x, 0);
    c.lineTo(x, h);
  }
  for (let y = major; y < h; y += major) {
    c.moveTo(0, y);
    c.lineTo(w, y);
  }
  c.stroke();
  c.restore();
}

function getResizeHandles(s) {
  if (s.type === 'line' || s.type === 'arrow') {
    return [
      { id: 'p1', x: s.x, y: s.y, cursor: 'move' },
      { id: 'p2', x: s.x2, y: s.y2, cursor: 'move' },
    ];
  }
  const { x, y, w, h } = s;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rot = s.rotation || 0;
  const stem = 24 / state.zoom;
  const local = [
    { id: 'nw', x, y, cursor: 'nwse-resize' },
    { id: 'n', x: x + w / 2, y, cursor: 'ns-resize' },
    { id: 'ne', x: x + w, y, cursor: 'nesw-resize' },
    { id: 'e', x: x + w, y: y + h / 2, cursor: 'ew-resize' },
    { id: 'se', x: x + w, y: y + h, cursor: 'nwse-resize' },
    { id: 's', x: x + w / 2, y: y + h, cursor: 'ns-resize' },
    { id: 'sw', x, y: y + h, cursor: 'nesw-resize' },
    { id: 'w', x, y: y + h / 2, cursor: 'ew-resize' },
    { id: 'rot', x: x + w / 2, y: y - stem, cursor: 'grab' },
  ];
  if (!rot) return local;
  return local.map(pt => {
    const rp = rotatePoint(pt.x, pt.y, cx, cy, rot);
    return { ...pt, x: rp.x, y: rp.y };
  });
}

function drawSelectionOverlay(c) {
  const selected = getSelectedShapes();
  if (selected.length === 0) return;

  c.save();
  const inv = 1 / state.zoom;
  c.strokeStyle = '#1F5EFF';
  c.lineWidth = 1.5 * inv;

  const singleGroupId = getSelectedSingleGroupId();

  for (const s of selected) {
    c.strokeStyle = singleGroupId ? 'rgba(31, 94, 255, 0.45)' : '#1F5EFF';
    c.lineWidth = (singleGroupId ? 1 : 1.5) * inv;
    if (s.type === 'line' || s.type === 'arrow') {
      c.setLineDash([4 * inv, 4 * inv]);
      c.beginPath();
      c.moveTo(s.x, s.y);
      c.lineTo(s.x2, s.y2);
      c.stroke();
      c.setLineDash([]);
    } else {
      c.save();
      const cx = s.x + s.w / 2;
      const cy = s.y + s.h / 2;
      if (s.rotation) {
        c.translate(cx, cy);
        c.rotate((s.rotation * Math.PI) / 180);
        c.translate(-cx, -cy);
      }
      c.strokeRect(s.x, s.y, s.w, s.h);
      c.restore();
    }
  }

  // Draw crisp outer group frame + group rotate handle when a single group is selected
  if (singleGroupId) {
    const gb = getShapesGroupBounds(selected);
    const stem = 24 * inv;
    const rx = gb.cx;
    const ry = gb.y - stem;

    c.strokeStyle = '#1F5EFF';
    c.lineWidth = 1.5 * inv;
    c.setLineDash([5 * inv, 4 * inv]);
    c.strokeRect(gb.x, gb.y, gb.w, gb.h);
    c.setLineDash([]);

    // Stem to group rotate handle
    c.beginPath();
    c.moveTo(gb.cx, gb.y);
    c.lineTo(rx, ry);
    c.stroke();

    if (interaction?.mode === 'rotate-group') {
      c.save();
      c.strokeStyle = '#009E73';
      c.lineWidth = 1 * inv;
      c.setLineDash([4 * inv, 3 * inv]);
      c.beginPath();
      c.moveTo(gb.cx, gb.cy);
      c.lineTo(rx, ry);
      c.stroke();
      c.setLineDash([]);
      c.beginPath();
      c.moveTo(gb.cx - 5 * inv, gb.cy);
      c.lineTo(gb.cx + 5 * inv, gb.cy);
      c.moveTo(gb.cx, gb.cy - 5 * inv);
      c.lineTo(gb.cx, gb.cy + 5 * inv);
      c.stroke();
      c.restore();
    }

    // Group rotate handle circle
    const r = 5.5 * inv;
    c.fillStyle = '#FFFFFF';
    c.strokeStyle = '#1F5EFF';
    c.lineWidth = 1.75 * inv;
    c.beginPath();
    c.arc(rx, ry, r, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    c.fillStyle = '#1F5EFF';
    c.beginPath();
    c.arc(rx, ry, 2 * inv, 0, Math.PI * 2);
    c.fill();
  }

  // Draw handles when single shape selected
  if (selected.length === 1) {
    const s = selected[0];
    const handles = getResizeHandles(s);
    const hs = HANDLE_SIZE * inv;

    // Draw rotation stem + pivot crosshair when rotating
    const nHandle = handles.find(h => h.id === 'n');
    const rotHandle = handles.find(h => h.id === 'rot');
    if (nHandle && rotHandle) {
      c.strokeStyle = '#1F5EFF';
      c.lineWidth = 1.5 * inv;
      c.beginPath();
      c.moveTo(nHandle.x, nHandle.y);
      c.lineTo(rotHandle.x, rotHandle.y);
      c.stroke();

      if (interaction?.mode === 'rotate') {
        const cx = s.x + s.w / 2;
        const cy = s.y + s.h / 2;
        c.save();
        c.strokeStyle = '#009E73';
        c.lineWidth = 1 * inv;
        c.setLineDash([4 * inv, 3 * inv]);
        c.beginPath();
        c.moveTo(cx, cy);
        c.lineTo(rotHandle.x, rotHandle.y);
        c.stroke();
        c.setLineDash([]);
        // Pivot crosshair
        c.beginPath();
        c.moveTo(cx - 5 * inv, cy);
        c.lineTo(cx + 5 * inv, cy);
        c.moveTo(cx, cy - 5 * inv);
        c.lineTo(cx, cy + 5 * inv);
        c.stroke();
        c.restore();
      }
    }

    for (const h of handles) {
      if (h.id === 'rot') {
        const r = 5.5 * inv;
        c.fillStyle = '#FFFFFF';
        c.strokeStyle = '#1F5EFF';
        c.lineWidth = 1.75 * inv;
        c.beginPath();
        c.arc(h.x, h.y, r, 0, Math.PI * 2);
        c.fill();
        c.stroke();
        c.fillStyle = '#1F5EFF';
        c.beginPath();
        c.arc(h.x, h.y, 2 * inv, 0, Math.PI * 2);
        c.fill();
      } else {
        c.fillStyle = '#FFFFFF';
        c.strokeStyle = '#1F5EFF';
        c.lineWidth = 1.5 * inv;
        c.fillRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
        c.strokeRect(h.x - hs / 2, h.y - hs / 2, hs, hs);
      }
    }
  }
  c.restore();
}

function drawGuidesAndMatches(c) {
  const inv = 1 / state.zoom;
  c.save();

  // Alignment guide lines
  if (state.guides.length > 0) {
    c.strokeStyle = '#E03E7A';
    c.lineWidth = 1 * inv;
    c.setLineDash([5 * inv, 4 * inv]);
    for (const g of state.guides) {
      c.beginPath();
      if (g.type === 'v') {
        c.moveTo(g.pos, 0);
        c.lineTo(g.pos, state.canvas.h);
      } else {
        c.moveTo(0, g.pos);
        c.lineTo(state.canvas.w, g.pos);
      }
      c.stroke();
    }
    c.setLineDash([]);
  }

  // Size-match highlights on referenced shapes!
  if (state.sizeMatches.length > 0) {
    c.strokeStyle = '#009E73';
    c.fillStyle = '#009E73';
    c.lineWidth = 2 * inv;
    for (const m of state.sizeMatches) {
      const r = m.ref;
      if (m.axis === 'both' || m.axis === 'w') {
        const yBar = r.y - 8 * inv;
        c.beginPath();
        c.moveTo(r.x, yBar);
        c.lineTo(r.right, yBar);
        c.moveTo(r.x, yBar - 4 * inv);
        c.lineTo(r.x, yBar + 4 * inv);
        c.moveTo(r.right, yBar - 4 * inv);
        c.lineTo(r.right, yBar + 4 * inv);
        c.stroke();
      }
      if (m.axis === 'both' || m.axis === 'h') {
        const xBar = r.x - 8 * inv;
        c.beginPath();
        c.moveTo(xBar, r.y);
        c.lineTo(xBar, r.bottom);
        c.moveTo(xBar - 4 * inv, r.y);
        c.lineTo(xBar + 4 * inv, r.y);
        c.moveTo(xBar - 4 * inv, r.bottom);
        c.lineTo(xBar + 4 * inv, r.bottom);
        c.stroke();
      }
      // Small flat pill showing matched dimension
      const txt = `= ${formatLength(m.value, state.cad.unit, state.cad.pxPerMm)}`;
      c.font = `700 ${11 * inv}px ui-monospace, monospace`;
      const tw = c.measureText(txt).width + 10 * inv;
      const th = 18 * inv;
      const bx = r.cx - tw / 2;
      const by = r.y - 28 * inv;
      c.fillRect(bx, by, tw, th);
      c.fillStyle = '#FFFFFF';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(txt, bx + tw / 2, by + th / 2);
      c.fillStyle = '#009E73';
    }
  }

  // Live dimension pill while drawing or resizing
  if (state.liveBadge) {
    const { x, y, text, matched } = state.liveBadge;
    c.font = `700 ${11 * inv}px ui-monospace, monospace`;
    const tw = c.measureText(text).width + 12 * inv;
    const th = 20 * inv;
    const bx = Math.min(state.canvas.w - tw - 4 * inv, Math.max(4 * inv, x));
    const by = Math.max(4 * inv, y);
    c.fillStyle = matched ? '#009E73' : '#1A1A18';
    c.fillRect(bx, by, tw, th);
    c.fillStyle = '#FFFFFF';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(text, bx + tw / 2, by + th / 2);
  }

  // Marquee selection rectangle
  if (state.marquee) {
    const m = state.marquee;
    c.fillStyle = 'rgba(31, 94, 255, 0.10)';
    c.strokeStyle = '#1F5EFF';
    c.lineWidth = 1 * inv;
    c.fillRect(m.x, m.y, m.w, m.h);
    c.strokeRect(m.x, m.y, m.w, m.h);
  }

  c.restore();
}

function physUnitFor(unit) {
  return unit === 'px' ? 'mm' : unit;
}

function drawCadCalloutPill(c, cx, cy, text, isDark) {
  c.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  const tw = c.measureText(text).width + 8;
  const th = 16;
  c.fillStyle = isDark ? '#1F2428' : '#FFFFFF';
  c.fillRect(cx - tw / 2, cy - th / 2, tw, th);
  c.strokeStyle = isDark ? '#666B70' : '#B8B8B0';
  c.lineWidth = 1;
  c.strokeRect(cx - tw / 2, cy - th / 2, tw, th);
  c.fillStyle = isDark ? '#EAEAE6' : '#232320';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(text, cx, cy);
}

function drawCadDimensions(c) {
  if (!state.cad.showDims) return;
  const { unit, pxPerMm } = state.cad;
  const isDark = state.canvas.bg === '#1F2428';
  const lineCol = isDark ? '#A0A6AE' : '#4C4C46';

  c.save();
  for (const layer of state.layers) {
    if (!layer.visible) continue;
    for (const s of state.shapes) {
      if (s.layerId !== layer.id || s.type === 'text') continue;
      c.save();
      c.globalAlpha = Math.max(0.55, layer.opacity);
      c.strokeStyle = lineCol;
      c.lineWidth = 1;
      c.setLineDash([]);

      if (s.type === 'line' || s.type === 'arrow') {
        const len = Math.hypot(s.x2 - s.x, s.y2 - s.y);
        if (len >= 8) {
          const mx = (s.x + s.x2) / 2;
          const my = (s.y + s.y2) / 2 - 14;
          const deg = normalizeAngle((Math.atan2(s.y2 - s.y, s.x2 - s.x) * 180) / Math.PI);
          const lbl = deg !== 0 && deg !== 180
            ? `${formatLength(len, unit, pxPerMm)} · ${formatAngle(deg)}`
            : formatLength(len, unit, pxPerMm);
          drawCadCalloutPill(c, mx, my, lbl, isDark);
        }
        c.restore();
        continue;
      }

      if (s.w < 8 && s.h < 8) {
        c.restore();
        continue;
      }

      const cx = s.x + s.w / 2;
      const cy = s.y + s.h / 2;
      const rot = s.rotation || 0;
      const offset = 12;
      const tick = 4;
      const isEqualCircle = s.type === 'circle' && Math.abs(s.w - s.h) < 1;

      c.save();
      if (rot) {
        c.translate(cx, cy);
        c.rotate((rot * Math.PI) / 180);
        c.translate(-cx, -cy);
      }

      // Top horizontal width (or diameter for circle)
      const yLine = rot || s.y - offset >= 12 ? s.y - offset : s.y + s.h + offset;
      c.beginPath();
      c.moveTo(s.x, yLine);
      c.lineTo(s.x + s.w, yLine);
      c.moveTo(s.x, yLine - tick);
      c.lineTo(s.x, yLine + tick);
      c.moveTo(s.x + s.w, yLine - tick);
      c.lineTo(s.x + s.w, yLine + tick);
      c.stroke();

      const wLabel = isEqualCircle
        ? `Ø ${formatLength(s.w, unit, pxPerMm)}`
        : formatLength(s.w, unit, pxPerMm);
      drawCadCalloutPill(c, cx, yLine, wLabel, isDark);

      // Right vertical height (skip for equal-diameter circles)
      if (!isEqualCircle) {
        const xLine = rot || s.x + s.w + offset <= state.canvas.w - 32 ? s.x + s.w + offset : s.x - offset;
        c.beginPath();
        c.moveTo(xLine, s.y);
        c.lineTo(xLine, s.y + s.h);
        c.moveTo(xLine - tick, s.y);
        c.lineTo(xLine + tick, s.y);
        c.moveTo(xLine - tick, s.y + s.h);
        c.lineTo(xLine + tick, s.y + s.h);
        c.stroke();

        const hLabel = formatLength(s.h, unit, pxPerMm);
        drawCadCalloutPill(c, xLine, cy, hLabel, isDark);
      }
      c.restore();

      // Upright angle badge when rotated
      if (rot) {
        const b = getShapeBounds(s);
        drawCadCalloutPill(c, b.cx, Math.min(state.canvas.h - 14, b.bottom + 14), `∠ ${formatAngle(rot)}`, isDark);
      }

      c.restore();
    }
  }

  // Flat CAD Scale Bar in bottom-right corner
  const bar = pickScaleBarLength(unit, pxPerMm);
  const pad = 14;
  const x2 = state.canvas.w - pad;
  const x1 = Math.max(pad, x2 - bar.px);
  const y = state.canvas.h - pad;
  const scaleText = `${bar.label}  (${state.cad.pxPerMm} px = 1 mm)`;

  c.font = '700 10px ui-monospace, SFMono-Regular, Menlo, monospace';
  const boxW = Math.max(x2 - x1 + 16, c.measureText(scaleText).width + 16);
  const boxH = 30;
  const bx = state.canvas.w - pad - boxW + 8;
  const by = state.canvas.h - pad - boxH + 6;

  c.fillStyle = isDark ? 'rgba(31,36,40,0.92)' : 'rgba(255,255,255,0.94)';
  c.fillRect(bx, by, boxW, boxH);
  c.strokeStyle = isDark ? '#585E66' : '#C8C8C0';
  c.lineWidth = 1;
  c.strokeRect(bx, by, boxW, boxH);

  c.strokeStyle = isDark ? '#EAEAE6' : '#1A1A18';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(x1, y);
  c.lineTo(x2, y);
  c.moveTo(x1, y - 5);
  c.lineTo(x1, y + 1);
  c.moveTo(x2, y - 5);
  c.lineTo(x2, y + 1);
  c.stroke();

  c.fillStyle = isDark ? '#EAEAE6' : '#1A1A18';
  c.textAlign = 'right';
  c.textBaseline = 'bottom';
  c.fillText(scaleText, x2, y - 6);
  c.restore();
}

function render() {
  const dpr = window.devicePixelRatio || 1;
  ctx.save();
  ctx.setTransform(dpr * state.zoom, 0, 0, dpr * state.zoom, 0, 0);

  if (state.canvas.bg === 'transparent') {
    drawCheckerboard(ctx, state.canvas.w, state.canvas.h);
  } else {
    ctx.fillStyle = state.canvas.bg;
    ctx.fillRect(0, 0, state.canvas.w, state.canvas.h);
  }

  if (state.showGrid) {
    drawGrid(ctx, state.canvas.w, state.canvas.h, state.gridSize);
  }

  for (const layer of state.layers) {
    if (!layer.visible) continue;
    ctx.save();
    ctx.globalAlpha = layer.opacity;
    for (const s of state.shapes) {
      if (s.layerId === layer.id) drawShape(ctx, s);
    }
    ctx.restore();
  }

  drawCadDimensions(ctx);
  drawSelectionOverlay(ctx);
  drawGuidesAndMatches(ctx);
  ctx.restore();
}

// ---------------- Hit Testing ----------------

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestShape(s, px, py) {
  const tol = Math.max(6, (s.strokeWidth || 2) / 2 + 4);
  if (s.type === 'line' || s.type === 'arrow') {
    return distToSegment(px, py, s.x, s.y, s.x2, s.y2) <= tol;
  }
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const pt = s.rotation ? rotatePoint(px, py, cx, cy, -s.rotation) : { x: px, y: py };

  if (s.type === 'circle' || s.type === 'ellipse') {
    const rx = Math.max(1, s.w / 2);
    const ry = Math.max(1, s.h / 2);
    const norm = ((pt.x - cx) ** 2) / ((rx + tol) ** 2) + ((pt.y - cy) ** 2) / ((ry + tol) ** 2);
    return norm <= 1;
  }
  return pt.x >= s.x - 3 && pt.x <= s.x + s.w + 3 && pt.y >= s.y - 3 && pt.y <= s.y + s.h + 3;
}

function findTopShapeAt(px, py) {
  for (let li = state.layers.length - 1; li >= 0; li--) {
    const layer = state.layers[li];
    if (!layer.visible || layer.locked) continue;
    for (let i = state.shapes.length - 1; i >= 0; i--) {
      const s = state.shapes[i];
      if (s.layerId === layer.id && hitTestShape(s, px, py)) return s;
    }
  }
  return null;
}

function hitTestHandle(px, py) {
  const tol = (HANDLE_SIZE + 4) / state.zoom;
  if (state.selectedIds.length === 1) {
    const s = getPrimarySelected();
    if (!s) return null;
    for (const h of getResizeHandles(s)) {
      if (Math.abs(px - h.x) <= tol && Math.abs(py - h.y) <= tol) {
        return h;
      }
    }
    return null;
  }
  if (getSelectedSingleGroupId() !== null) {
    const gb = getShapesGroupBounds(getSelectedShapes());
    const rx = gb.cx;
    const ry = gb.y - 24 / state.zoom;
    if (Math.abs(px - rx) <= tol && Math.abs(py - ry) <= tol) {
      return { id: 'rot-group', x: rx, y: ry, cursor: 'grab' };
    }
  }
  return null;
}

// ---------------- Pointer Interactions ----------------

function getSnapOpts(evt) {
  return {
    gridSnap: state.snapGrid,
    smartSnap: state.snapSmart,
    gridSize: state.gridSize,
    bypass: !!evt.altKey,
  };
}

function snapPoint(pt, otherShapes, opts) {
  if (opts.bypass) return { x: Math.round(pt.x), y: Math.round(pt.y), guides: [] };
  const guides = [];
  let { x, y } = pt;
  let sx = false;
  let sy = false;

  if (opts.smartSnap) {
    const xTargets = [0, state.canvas.w / 2, state.canvas.w];
    const yTargets = [0, state.canvas.h / 2, state.canvas.h];
    for (const s of otherShapes) {
      const b = getShapeBounds(s);
      xTargets.push(b.x, b.cx, b.right);
      yTargets.push(b.y, b.cy, b.bottom);
    }
    let bestDx = 8;
    for (const tx of xTargets) {
      const d = Math.abs(x - tx);
      if (d < bestDx) { bestDx = d; x = tx; sx = true; }
    }
    if (sx) guides.push({ type: 'v', pos: x });

    let bestDy = 8;
    for (const ty of yTargets) {
      const d = Math.abs(y - ty);
      if (d < bestDy) { bestDy = d; y = ty; sy = true; }
    }
    if (sy) guides.push({ type: 'h', pos: y });
  }

  if (opts.gridSnap) {
    if (!sx) x = snapToGrid(x, opts.gridSize);
    if (!sy) y = snapToGrid(y, opts.gridSize);
  }
  return { x: Math.round(x), y: Math.round(y), guides };
}

function onPointerDown(evt) {
  if (evt.button !== 0) return;
  commitInlineLabel();

  const pt = getCanvasPoint(evt);
  const opts = getSnapOpts(evt);

  if (state.tool === 'select') {
    const handle = hitTestHandle(pt.x, pt.y);
    if (handle) {
      if (handle.id === 'rot-group') {
        const selected = getSelectedShapes();
        const gb = getShapesGroupBounds(selected);
        const origShapes = new Map();
        for (const s of selected) {
          origShapes.set(s.id, { x: s.x, y: s.y, x2: s.x2, y2: s.y2, rotation: s.rotation || 0 });
        }
        interaction = {
          mode: 'rotate-group',
          cx: gb.cx,
          cy: gb.cy,
          startMouseAngle: (Math.atan2(pt.y - gb.cy, pt.x - gb.cx) * 180) / Math.PI,
          origShapes,
        };
        canvas.style.cursor = 'grabbing';
        return;
      }
      const target = getPrimarySelected();
      if (handle.id === 'rot') {
        interaction = {
          mode: 'rotate',
          shapeId: target.id,
          cx: target.x + target.w / 2,
          cy: target.y + target.h / 2,
          origRotation: target.rotation || 0,
        };
        canvas.style.cursor = 'grabbing';
        return;
      }
      if (target.type === 'line' || target.type === 'arrow') {
        interaction = {
          mode: 'endpoint',
          shapeId: target.id,
          pointId: handle.id,
        };
      } else {
        interaction = {
          mode: 'resize',
          shapeId: target.id,
          handleId: handle.id,
          orig: { x: target.x, y: target.y, w: target.w, h: target.h, rotation: target.rotation || 0 },
        };
      }
      return;
    }

    const hit = findTopShapeAt(pt.x, pt.y);
    if (hit) {
      const hitUnitIds = hit.groupId
        ? getGroupMembers(hit.groupId).filter(isShapeEditable).map(s => s.id)
        : [hit.id];

      if (evt.shiftKey) {
        const allAlreadySelected = hitUnitIds.every(id => state.selectedIds.includes(id));
        if (allAlreadySelected) {
          state.selectedIds = state.selectedIds.filter(id => !hitUnitIds.includes(id));
        } else {
          state.selectedIds = Array.from(new Set([...state.selectedIds, ...hitUnitIds]));
        }
      } else if (!hitUnitIds.every(id => state.selectedIds.includes(id))) {
        state.selectedIds = hitUnitIds;
      }

      const selected = getSelectedShapes();
      const origPositions = new Map();
      for (const s of selected) {
        origPositions.set(s.id, { x: s.x, y: s.y, x2: s.x2, y2: s.y2 });
      }
      // Compute group bounding box
      const boundsList = selected.map(getShapeBounds);
      const minX = Math.min(...boundsList.map(b => b.x));
      const minY = Math.min(...boundsList.map(b => b.y));
      const maxX = Math.max(...boundsList.map(b => b.right));
      const maxY = Math.max(...boundsList.map(b => b.bottom));

      interaction = {
        mode: 'move',
        startPt: pt,
        origPositions,
        groupRect: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
        moved: false,
      };
      syncInspector();
      render();
      return;
    }

    // Empty canvas -> start marquee selection
    if (!evt.shiftKey) state.selectedIds = [];
    interaction = {
      mode: 'marquee',
      startPt: pt,
    };
    state.marquee = { x: pt.x, y: pt.y, w: 0, h: 0 };
    syncInspector();
    render();
    return;
  }

  // Guard against drawing on a hidden or locked active layer
  const activeLayer = getActiveLayer();
  if (!activeLayer || !activeLayer.visible || activeLayer.locked) {
    const reason = !activeLayer?.visible ? 'hidden' : 'locked';
    showToast(`"${activeLayer?.name || 'Layer'}" is ${reason} — unhide/unlock or switch layer`);
    return;
  }

  // Text tool: instant placement + inline label editor
  if (state.tool === 'text') {
    const sp = snapPoint(pt, getVisibleShapes(), opts);
    const shape = {
      id: nextId++,
      layerId: activeLayer.id,
      type: 'text',
      x: sp.x,
      y: sp.y - 14,
      w: 120,
      h: 28,
      label: 'Label',
      fillEnabled: false,
      fillColor: state.defaults.fillColor,
      strokeEnabled: true,
      strokeColor: state.defaults.strokeColor,
      strokeWidth: 2,
      strokeDash: false,
      cornerRadius: 0,
    };
    state.shapes.push(shape);
    state.selectedIds = [shape.id];
    setTool('select');
    pushHistory();
    syncInspector();
    render();
    openInlineLabel(shape);
    return;
  }

  // Drawing a new shape
  const sp = snapPoint(pt, getVisibleShapes(), opts);
  const newShape = {
    id: nextId++,
    layerId: activeLayer.id,
    type: state.tool,
    x: sp.x,
    y: sp.y,
    w: 0,
    h: 0,
    x2: sp.x,
    y2: sp.y,
    label: '',
    ...state.defaults,
  };
  state.shapes.push(newShape);
  state.selectedIds = [newShape.id];
  interaction = {
    mode: 'draw',
    shapeId: newShape.id,
    startX: sp.x,
    startY: sp.y,
    dragged: false,
  };
  render();
}

function onPointerMove(evt) {
  const pt = getCanvasPoint(evt);
  const { unit, pxPerMm } = state.cad;
  if (unit === 'px') {
    $('status-coords').textContent = `${Math.round(pt.x)}, ${Math.round(pt.y)} px (${formatLength(pt.x, 'mm', pxPerMm, false)}, ${formatLength(pt.y, 'mm', pxPerMm, false)} mm)`;
  } else {
    $('status-coords').textContent = `${formatLength(pt.x, unit, pxPerMm, false)}, ${formatLength(pt.y, unit, pxPerMm, false)} ${unit} (${Math.round(pt.x)}, ${Math.round(pt.y)} px)`;
  }

  if (!interaction) {
    if (state.tool === 'select') {
      const h = hitTestHandle(pt.x, pt.y);
      if (h) canvas.style.cursor = h.cursor;
      else if (findTopShapeAt(pt.x, pt.y)) canvas.style.cursor = 'move';
      else canvas.style.cursor = 'default';
    }
    return;
  }

  const opts = getSnapOpts(evt);

  if (interaction.mode === 'marquee') {
    const x = Math.min(interaction.startPt.x, pt.x);
    const y = Math.min(interaction.startPt.y, pt.y);
    const w = Math.abs(pt.x - interaction.startPt.x);
    const h = Math.abs(pt.y - interaction.startPt.y);
    state.marquee = { x, y, w, h };
    render();
    return;
  }

  if (interaction.mode === 'move') {
    const dx = pt.x - interaction.startPt.x;
    const dy = pt.y - interaction.startPt.y;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) interaction.moved = true;

    const others = getVisibleShapes(state.selectedIds);
    const proposed = {
      x: interaction.groupRect.x + dx,
      y: interaction.groupRect.y + dy,
      w: interaction.groupRect.w,
      h: interaction.groupRect.h,
    };
    const snapped = snapMoveRect(proposed, others, state.canvas, opts);
    const finalDx = snapped.x - interaction.groupRect.x;
    const finalDy = snapped.y - interaction.groupRect.y;

    for (const s of getSelectedShapes()) {
      const orig = interaction.origPositions.get(s.id);
      s.x = Math.round(orig.x + finalDx);
      s.y = Math.round(orig.y + finalDy);
      if (s.type === 'line' || s.type === 'arrow') {
        s.x2 = Math.round(orig.x2 + finalDx);
        s.y2 = Math.round(orig.y2 + finalDy);
      }
    }

    state.guides = snapped.guides;
    state.sizeMatches = [];
    $('status-snap-info').textContent = snapped.label;
    syncGeometryInputs();
    render();
    return;
  }

  if (interaction.mode === 'rotate-group') {
    const currMouseAngle = (Math.atan2(pt.y - interaction.cy, pt.x - interaction.cx) * 180) / Math.PI;
    const rawDelta = currMouseAngle - interaction.startMouseAngle;
    const step = state.cad.angleSnap;
    const res = snapAngle(rawDelta, step, evt.altKey);
    const selected = getSelectedShapes();
    for (const s of selected) {
      const orig = interaction.origShapes.get(s.id);
      if (!orig) continue;
      s.x = orig.x;
      s.y = orig.y;
      s.x2 = orig.x2;
      s.y2 = orig.y2;
      s.rotation = orig.rotation;
    }
    rotateShapesRigid(selected, interaction.cx, interaction.cy, res.angle);
    state.guides = [];
    state.sizeMatches = [];
    state.liveBadge = {
      x: pt.x + 14,
      y: pt.y - 22,
      text: `Group ${formatAngle(res.angle)}`,
      matched: res.snapped,
    };
    $('status-snap-info').textContent = res.snapped
      ? `Group rotated ${formatAngle(res.angle)} (${step}° step)`
      : `Group rotated ${formatAngle(res.angle)}`;
    syncGeometryInputs();
    render();
    return;
  }

  if (interaction.mode === 'rotate') {
    const s = state.shapes.find(item => item.id === interaction.shapeId);
    if (!s) return;
    const rawDeg = (Math.atan2(pt.y - interaction.cy, pt.x - interaction.cx) * 180) / Math.PI + 90;
    const step = state.cad.angleSnap;
    const res = snapAngle(rawDeg, step, evt.altKey);
    s.rotation = res.angle;
    state.guides = [];
    state.sizeMatches = [];
    state.liveBadge = {
      x: pt.x + 14,
      y: pt.y - 22,
      text: formatAngle(s.rotation),
      matched: res.snapped,
    };
    $('status-snap-info').textContent = res.snapped
      ? `Angle snap ${formatAngle(s.rotation)} (${step}° step)`
      : `Free angle ${formatAngle(s.rotation)}`;
    syncGeometryInputs();
    render();
    return;
  }

  if (interaction.mode === 'endpoint') {
    const s = state.shapes.find(item => item.id === interaction.shapeId);
    if (!s) return;
    const others = getVisibleShapes([s.id]);
    const anchorX = interaction.pointId === 'p1' ? s.x2 : s.x;
    const anchorY = interaction.pointId === 'p1' ? s.y2 : s.y;
    let ex = pt.x;
    let ey = pt.y;
    let angleSnapped = false;
    if (evt.shiftKey && !evt.altKey) {
      const step = state.cad.angleSnap > 0 ? state.cad.angleSnap : 15;
      const rawDeg = (Math.atan2(ey - anchorY, ex - anchorX) * 180) / Math.PI;
      const sn = snapAngle(rawDeg, step, false);
      const rad = (sn.angle * Math.PI) / 180;
      const len = Math.hypot(ex - anchorX, ey - anchorY);
      ex = anchorX + Math.cos(rad) * len;
      ey = anchorY + Math.sin(rad) * len;
      angleSnapped = true;
    }
    const sp = angleSnapped ? { x: Math.round(ex), y: Math.round(ey), guides: [] } : snapPoint({ x: ex, y: ey }, others, opts);
    if (interaction.pointId === 'p1') {
      s.x = sp.x;
      s.y = sp.y;
    } else {
      s.x2 = sp.x;
      s.y2 = sp.y;
    }
    state.guides = sp.guides;
    const len = Math.round(Math.hypot(s.x2 - s.x, s.y2 - s.y));
    const deg = getShapeAngle(s);
    state.liveBadge = {
      x: sp.x + 10,
      y: sp.y - 24,
      text: `${formatLength(len, state.cad.unit, state.cad.pxPerMm)} · ${formatAngle(deg)}`,
      matched: angleSnapped,
    };
    syncGeometryInputs();
    render();
    return;
  }

  if (interaction.mode === 'draw') {
    const s = state.shapes.find(item => item.id === interaction.shapeId);
    if (!s) return;
    const others = getVisibleShapes([s.id]);

    if (Math.hypot(pt.x - interaction.startX, pt.y - interaction.startY) > 3) {
      interaction.dragged = true;
    }

    if (s.type === 'line' || s.type === 'arrow') {
      let ex = pt.x;
      let ey = pt.y;
      let angleSnapped = false;
      if (evt.shiftKey && !evt.altKey) {
        const step = state.cad.angleSnap > 0 ? state.cad.angleSnap : 15;
        const rawDeg = (Math.atan2(ey - interaction.startY, ex - interaction.startX) * 180) / Math.PI;
        const sn = snapAngle(rawDeg, step, false);
        const rad = (sn.angle * Math.PI) / 180;
        const len = Math.hypot(ex - interaction.startX, ey - interaction.startY);
        ex = interaction.startX + Math.cos(rad) * len;
        ey = interaction.startY + Math.sin(rad) * len;
        angleSnapped = true;
      }
      const sp = angleSnapped ? { x: Math.round(ex), y: Math.round(ey), guides: [] } : snapPoint({ x: ex, y: ey }, others, opts);
      s.x2 = sp.x;
      s.y2 = sp.y;
      state.guides = sp.guides;
      state.sizeMatches = [];
      const len = Math.round(Math.hypot(s.x2 - s.x, s.y2 - s.y));
      const deg = getShapeAngle(s);
      state.liveBadge = {
        x: s.x2 + 10,
        y: s.y2 - 24,
        text: `${formatLength(len, state.cad.unit, state.cad.pxPerMm)} · ${formatAngle(deg)}`,
        matched: angleSnapped,
      };
      render();
      return;
    }

    const isSquareTool = s.type === 'square' || s.type === 'circle';
    const lockSquare = isSquareTool ? !evt.shiftKey : evt.shiftKey;

    let rawDx = pt.x - interaction.startX;
    let rawDy = pt.y - interaction.startY;
    if (lockSquare) {
      const side = Math.max(Math.abs(rawDx), Math.abs(rawDy));
      rawDx = (rawDx < 0 ? -1 : 1) * side;
      rawDy = (rawDy < 0 ? -1 : 1) * side;
    }

    const anchorX = rawDx >= 0 ? 'left' : 'right';
    const anchorY = rawDy >= 0 ? 'top' : 'bottom';
    const x = anchorX === 'left' ? interaction.startX : interaction.startX + rawDx;
    const y = anchorY === 'top' ? interaction.startY : interaction.startY + rawDy;
    const w = Math.max(4, Math.abs(rawDx));
    const h = Math.max(4, Math.abs(rawDy));

    const res = snapDimensionAndEdge({
      x,
      y,
      w,
      h,
      anchorX,
      anchorY,
      lockSquare,
      otherShapes: others,
      canvasSize: state.canvas,
      opts,
    });

    s.x = res.x;
    s.y = res.y;
    s.w = res.w;
    s.h = res.h;
    state.guides = res.guides;
    state.sizeMatches = res.sizeMatches;
    state.liveBadge = {
      x: s.x + s.w + 8,
      y: s.y + s.h + 6,
      text: formatDualDims(s.w, s.h, state.cad.unit, state.cad.pxPerMm),
      matched: res.sizeMatches.length > 0,
    };
    $('status-snap-info').textContent = res.label;
    syncGeometryInputs();
    render();
    return;
  }

  if (interaction.mode === 'resize') {
    const s = state.shapes.find(item => item.id === interaction.shapeId);
    if (!s) return;
    const others = getVisibleShapes([s.id]);
    const { orig, handleId } = interaction;
    const isSquareTool = s.type === 'square' || s.type === 'circle';
    const isCorner = ['nw', 'ne', 'sw', 'se'].includes(handleId);
    const lockSquare = isCorner && (isSquareTool ? !evt.shiftKey : evt.shiftKey);

    // Rotated resize: work in local unrotated coordinates and keep the opposite anchor pinned in world space
    if (orig.rotation) {
      const origCx = orig.x + orig.w / 2;
      const origCy = orig.y + orig.h / 2;
      const localPt = rotatePoint(pt.x, pt.y, origCx, origCy, -orig.rotation);
      let lx = orig.x;
      let ly = orig.y;
      let lw = orig.w;
      let lh = orig.h;

      if (handleId.includes('e')) lw = Math.max(8, localPt.x - orig.x);
      if (handleId.includes('w')) {
        const right = orig.x + orig.w;
        lx = Math.min(right - 8, localPt.x);
        lw = right - lx;
      }
      if (handleId.includes('s')) lh = Math.max(8, localPt.y - orig.y);
      if (handleId.includes('n')) {
        const bottom = orig.y + orig.h;
        ly = Math.min(bottom - 8, localPt.y);
        lh = bottom - ly;
      }
      if (lockSquare) {
        const side = Math.max(lw, lh);
        if (handleId.includes('w')) lx = orig.x + orig.w - side;
        if (handleId.includes('n')) ly = orig.y + orig.h - side;
        lw = side;
        lh = side;
      }
      if (opts.gridSnap && !opts.bypass) {
        const gs = opts.gridSize;
        if (handleId.includes('e') || handleId.includes('w')) {
          const snappedW = Math.max(gs, snapToGrid(lw, gs));
          if (handleId.includes('w')) lx = orig.x + orig.w - snappedW;
          lw = snappedW;
        }
        if (handleId.includes('n') || handleId.includes('s')) {
          const snappedH = Math.max(gs, snapToGrid(lh, gs));
          if (handleId.includes('n')) ly = orig.y + orig.h - snappedH;
          lh = snappedH;
        }
        if (lockSquare) {
          const side = Math.max(lw, lh);
          if (handleId.includes('w')) lx = orig.x + orig.w - side;
          if (handleId.includes('n')) ly = orig.y + orig.h - side;
          lw = side;
          lh = side;
        }
      }

      const newLocalCx = lx + lw / 2;
      const newLocalCy = ly + lh / 2;
      const newWorldCenter = rotatePoint(newLocalCx, newLocalCy, origCx, origCy, orig.rotation);
      s.w = Math.max(4, Math.round(lw));
      s.h = Math.max(4, Math.round(lh));
      s.x = Math.round(newWorldCenter.x - s.w / 2);
      s.y = Math.round(newWorldCenter.y - s.h / 2);
      state.guides = [];
      state.sizeMatches = [];
      state.liveBadge = {
        x: pt.x + 12,
        y: pt.y + 10,
        text: `${formatDualDims(s.w, s.h, state.cad.unit, state.cad.pxPerMm)} · ${formatAngle(s.rotation)}`,
        matched: false,
      };
      syncGeometryInputs();
      render();
      return;
    }

    let x = orig.x;
    let y = orig.y;
    let w = orig.w;
    let h = orig.h;
    let anchorX = 'left';
    let anchorY = 'top';

    if (handleId.includes('e')) {
      w = Math.max(8, pt.x - orig.x);
      anchorX = 'left';
    }
    if (handleId.includes('w')) {
      const right = orig.x + orig.w;
      x = Math.min(right - 8, pt.x);
      w = right - x;
      anchorX = 'right';
    }
    if (handleId.includes('s')) {
      h = Math.max(8, pt.y - orig.y);
      anchorY = 'top';
    }
    if (handleId.includes('n')) {
      const bottom = orig.y + orig.h;
      y = Math.min(bottom - 8, pt.y);
      h = bottom - y;
      anchorY = 'bottom';
    }

    if (lockSquare) {
      const side = Math.max(w, h);
      if (anchorX === 'right') x = orig.x + orig.w - side;
      if (anchorY === 'bottom') y = orig.y + orig.h - side;
      w = side;
      h = side;
    }

    const res = snapDimensionAndEdge({
      x,
      y,
      w,
      h,
      anchorX,
      anchorY,
      lockSquare,
      otherShapes: others,
      canvasSize: state.canvas,
      opts,
    });

    // Keep untouched axis pinned for edge-only handles
    if (handleId === 'e' || handleId === 'w') {
      res.y = orig.y;
      res.h = orig.h;
    }
    if (handleId === 'n' || handleId === 's') {
      res.x = orig.x;
      res.w = orig.w;
    }

    s.x = res.x;
    s.y = res.y;
    s.w = res.w;
    s.h = res.h;
    state.guides = res.guides;
    state.sizeMatches = res.sizeMatches;
    state.liveBadge = {
      x: s.x + s.w + 8,
      y: s.y + s.h + 6,
      text: formatDualDims(s.w, s.h, state.cad.unit, state.cad.pxPerMm),
      matched: res.sizeMatches.length > 0,
    };
    $('status-snap-info').textContent = res.label;
    syncGeometryInputs();
    render();
  }
}

function onPointerUp(evt) {
  if (!interaction) return;

  if (interaction.mode === 'marquee' && state.marquee) {
    const m = state.marquee;
    if (m.w > 4 || m.h > 4) {
      // Only grab shapes fully enclosed by the selection box
      const isEnclosed = s => {
        const b = getShapeBounds(s);
        return b.x >= m.x && b.right <= m.x + m.w && b.y >= m.y && b.bottom <= m.y + m.h;
      };
      const hitIds = state.shapes
        .filter(s => {
          if (!isShapeEditable(s) || !isEnclosed(s)) return false;
          // A group is only grabbed when every one of its members is fully enclosed
          if (s.groupId) {
            return getGroupMembers(s.groupId).filter(isShapeEditable).every(isEnclosed);
          }
          return true;
        })
        .map(s => s.id);
      const nextIds = expandIdsWithGroups(hitIds);
      state.selectedIds = evt?.shiftKey
        ? Array.from(new Set([...state.selectedIds, ...nextIds]))
        : nextIds;
    }
    state.marquee = null;
  } else if (interaction.mode === 'draw') {
    const s = state.shapes.find(item => item.id === interaction.shapeId);
    if (s) {
      if (!interaction.dragged) {
        // Quick click-to-drop! Match last visible shape's size if available, else 120x120
        const visiblePrev = getVisibleShapes([s.id]);
        const prev = visiblePrev.length > 0 ? visiblePrev[visiblePrev.length - 1] : null;
        const prevB = prev && prev.type !== 'line' && prev.type !== 'arrow' && prev.type !== 'text'
          ? getShapeBounds(prev)
          : null;
        if (s.type === 'line' || s.type === 'arrow') {
          s.x2 = s.x + 120;
          s.y2 = s.y;
        } else if (s.type === 'square' || s.type === 'circle') {
          const side = prevB ? Math.round(prevB.w) : 120;
          s.w = side;
          s.h = side;
        } else {
          s.w = prevB ? Math.round(prevB.w) : 160;
          s.h = prevB ? Math.round(prevB.h) : 100;
        }
      }
      pushHistory();
    }
  } else if (interaction.mode === 'move') {
    if (interaction.moved) pushHistory();
  } else if (interaction.mode === 'resize' || interaction.mode === 'endpoint' || interaction.mode === 'rotate' || interaction.mode === 'rotate-group') {
    pushHistory();
  }

  interaction = null;
  state.guides = [];
  state.sizeMatches = [];
  state.liveBadge = null;
  $('status-snap-info').textContent = '';
  syncInspector();
  render();
}

function onDoubleClick(evt) {
  const pt = getCanvasPoint(evt);
  const hit = findTopShapeAt(pt.x, pt.y);
  if (!hit || hit.type === 'line' || hit.type === 'arrow') return;
  state.selectedIds = [hit.id];
  syncInspector();
  render();
  openInlineLabel(hit);
}

// ---------------- Inline Label Editing ----------------

function openInlineLabel(shape) {
  state.editingLabelId = shape.id;
  const rect = canvas.getBoundingClientRect();
  const shellRect = canvasShell.getBoundingClientRect();
  const b = getShapeBounds(shape);
  const left = rect.left - shellRect.left + canvasShell.scrollLeft + b.cx * state.zoom - 60;
  const top = rect.top - shellRect.top + canvasShell.scrollTop + b.cy * state.zoom - 14;

  inlineLabelInput.value = shape.label || '';
  inlineLabelInput.style.left = `${Math.max(8, left)}px`;
  inlineLabelInput.style.top = `${Math.max(8, top)}px`;
  inlineLabelInput.classList.remove('hidden');
  inlineLabelInput.focus();
  inlineLabelInput.select();
}

function commitInlineLabel() {
  if (state.editingLabelId === null) return;
  const s = state.shapes.find(item => item.id === state.editingLabelId);
  if (s) {
    const val = inlineLabelInput.value.trim();
    if (s.type === 'text' && !val) {
      state.shapes = state.shapes.filter(item => item.id !== s.id);
      state.selectedIds = [];
    } else {
      s.label = val;
    }
    pushHistory();
  }
  state.editingLabelId = null;
  inlineLabelInput.classList.add('hidden');
  syncInspector();
  render();
}

// ---------------- Appearance & Color Engine ----------------

function getActiveStyleSource() {
  return getPrimarySelected() || state.defaults;
}

function getActiveTargetColor() {
  const src = getActiveStyleSource();
  return state.colorTarget === 'fill' ? src.fillColor : src.strokeColor;
}

function applyStyleUpdate(patch, recordHistory = true) {
  Object.assign(state.defaults, patch);
  const selected = getSelectedShapes();
  if (selected.length > 0) {
    for (const s of selected) {
      Object.assign(s, patch);
    }
    if (recordHistory) pushHistory();
  } else {
    saveToStorage();
  }
  syncInspector();
  render();
}

function setActiveColor(hex) {
  const norm = normalizeHex(hex);
  if (!norm) return;
  if (state.colorTarget === 'fill') {
    applyStyleUpdate({ fillColor: norm, fillEnabled: true });
  } else {
    applyStyleUpdate({ strokeColor: norm, strokeEnabled: true });
  }
}

function stepActiveColor(delta) {
  const next = stepShade(getActiveTargetColor(), delta);
  setActiveColor(next);
}

function collectCanvasColors() {
  const seen = new Set();
  for (const s of state.shapes) {
    if (s.fillEnabled && s.fillColor) seen.add(s.fillColor.toUpperCase());
    if (s.strokeEnabled && s.strokeColor) seen.add(s.strokeColor.toUpperCase());
  }
  return Array.from(seen);
}

function renderSwatchList(container, colors, activeHex, onClick) {
  container.innerHTML = '';
  for (const hex of colors) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'swatch' + (hex.toUpperCase() === activeHex.toUpperCase() ? ' active' : '');
    btn.style.backgroundColor = hex;
    btn.title = hex;
    btn.addEventListener('click', () => onClick(hex));
    container.appendChild(btn);
  }
}

function syncInspector() {
  syncLayersUI();

  const src = getActiveStyleSource();
  const activeHex = getActiveTargetColor();

  // Fill / Stroke tab previews & toggles
  $('swatch-fill-preview').style.backgroundColor = src.fillEnabled ? src.fillColor : 'transparent';
  $('swatch-stroke-preview').style.borderColor = src.strokeEnabled ? src.strokeColor : '#D6D6D0';
  $('toggle-fill').checked = !!src.fillEnabled;
  $('toggle-stroke').checked = !!src.strokeEnabled;

  $('tab-fill').classList.toggle('active', state.colorTarget === 'fill');
  $('tab-stroke').classList.toggle('active', state.colorTarget === 'stroke');

  // Quick style pills
  $('btn-style-filled').classList.toggle('active', src.fillEnabled && !src.strokeEnabled);
  $('btn-style-outlined').classList.toggle('active', !src.fillEnabled && src.strokeEnabled);
  $('btn-style-both').classList.toggle('active', src.fillEnabled && src.strokeEnabled);

  // Picker + Hex
  $('color-picker').value = activeHex;
  $('color-hex').value = activeHex;

  // 9-step shade ramp
  renderSwatchList($('shade-ramp'), buildShadeRamp(activeHex), activeHex, setActiveColor);

  // Matching color scheme
  renderSwatchList(
    $('scheme-swatches'),
    buildColorScheme(activeHex, state.schemeMode),
    activeHex,
    setActiveColor
  );

  // Canvas colors in use
  const used = collectCanvasColors();
  const canvasColorsEl = $('canvas-colors');
  if (used.length === 0) {
    canvasColorsEl.innerHTML = '<span class="empty-hint">Draw a shape to collect colors</span>';
  } else {
    renderSwatchList(canvasColorsEl, used, activeHex, setActiveColor);
  }

  // Starter palette
  renderSwatchList($('starter-palette'), FLAT_STARTER_PALETTE, activeHex, setActiveColor);

  // Stroke width & dash
  const sw = src.strokeWidth || 3;
  $('stroke-width').value = sw;
  $('stroke-width-val').textContent = `${sw}px`;
  $('btn-stroke-dash').classList.toggle('active', !!src.strokeDash);
  document.querySelectorAll('[data-sw]').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.sw) === sw);
  });

  // Corner radius
  const cr = src.cornerRadius || 0;
  $('corner-radius').value = cr;
  $('corner-radius-val').textContent = `${cr}px`;
  document.querySelectorAll('[data-cr]').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.cr) === cr);
  });

  syncGeometryInputs();
}

function getShapeAngle(s) {
  if (s.type === 'line' || s.type === 'arrow') {
    return normalizeAngle((Math.atan2(s.y2 - s.y, s.x2 - s.x) * 180) / Math.PI);
  }
  return normalizeAngle(s.rotation || 0);
}

function setShapeAngle(s, deg) {
  const norm = normalizeAngle(deg);
  if (s.type === 'line' || s.type === 'arrow') {
    const len = Math.max(4, Math.hypot(s.x2 - s.x, s.y2 - s.y));
    const rad = (norm * Math.PI) / 180;
    s.x2 = Math.round(s.x + Math.cos(rad) * len);
    s.y2 = Math.round(s.y + Math.sin(rad) * len);
  } else {
    s.rotation = norm;
  }
}

function applyAngleToSelected(deg) {
  const selected = getSelectedShapes();
  if (selected.length === 0) return;
  for (const s of selected) {
    setShapeAngle(s, deg);
  }
  pushHistory();
  syncGeometryInputs();
  render();
}

function rotateShapesRigid(shapesList, cx, cy, deltaDeg) {
  if (!deltaDeg) return;
  for (const s of shapesList) {
    if (s.type === 'line' || s.type === 'arrow') {
      const p1 = rotatePoint(s.x, s.y, cx, cy, deltaDeg);
      const p2 = rotatePoint(s.x2, s.y2, cx, cy, deltaDeg);
      s.x = Math.round(p1.x);
      s.y = Math.round(p1.y);
      s.x2 = Math.round(p2.x);
      s.y2 = Math.round(p2.y);
    } else {
      const scx = s.x + s.w / 2;
      const scy = s.y + s.h / 2;
      const nc = rotatePoint(scx, scy, cx, cy, deltaDeg);
      s.x = Math.round(nc.x - s.w / 2);
      s.y = Math.round(nc.y - s.h / 2);
      s.rotation = normalizeAngle((s.rotation || 0) + deltaDeg);
    }
  }
}

function stepSelectedAngle(deltaDeg) {
  const selected = getSelectedShapes();
  if (selected.length === 0) return;
  if (getSelectedSingleGroupId() !== null) {
    const gb = getShapesGroupBounds(selected);
    rotateShapesRigid(selected, gb.cx, gb.cy, deltaDeg);
  } else {
    for (const s of selected) {
      setShapeAngle(s, getShapeAngle(s) + deltaDeg);
    }
  }
  pushHistory();
  syncGeometryInputs();
  render();
}

function syncGeometryInputs() {
  const selected = getSelectedShapes();
  const single = selected.length === 1 ? selected[0] : null;
  const singleGroupId = getSelectedSingleGroupId();
  const hasGrouped = selected.some(s => !!s.groupId);
  const inputs = [$('prop-x'), $('prop-y'), $('prop-w'), $('prop-h'), $('prop-label')];
  const rotInputs = [$('prop-rot'), $('btn-rot-ccw'), $('btn-rot-cw'), ...document.querySelectorAll('[data-angle]')];
  const { unit, pxPerMm } = state.cad;

  $('btn-group').disabled = selected.length < 2 || singleGroupId !== null;
  $('btn-ungroup').disabled = !hasGrouped;

  const badgeEl = $('sel-type-badge');
  badgeEl.classList.toggle('is-group', singleGroupId !== null);

  if (!single) {
    const activeLayer = getActiveLayer();
    const layerTag = activeLayer ? `${activeLayer.name}${activeLayer.opacity < 1 ? ` (${Math.round(activeLayer.opacity * 100)}%)` : ''}` : '';
    badgeEl.textContent = singleGroupId !== null
      ? `Group (${selected.length})`
      : (selected.length > 1 ? `${selected.length} selected` : 'None');
    inputs.forEach(inp => { inp.value = ''; inp.disabled = true; });
    const hasAny = selected.length > 0;
    $('prop-rot').value = '';
    rotInputs.forEach(el => { el.disabled = !hasAny; });
    document.querySelectorAll('[data-angle]').forEach(btn => btn.classList.remove('active'));
    if (singleGroupId !== null) {
      const gb = getShapesGroupBounds(selected);
      $('prop-dual-readout').textContent = `Group · ${formatDualDims(gb.w, gb.h, unit, pxPerMm)}`;
      $('status-selection').textContent = `Group (${selected.length} shapes) · ${formatDualDims(gb.w, gb.h, unit, pxPerMm)}`;
    } else {
      $('prop-dual-readout').textContent = `Scale: ${pxPerMm} px = 1 mm · Type 20mm or 400px`;
      $('status-selection').textContent = selected.length > 1
        ? `${selected.length} shapes selected`
        : `${layerTag} — click & drag to draw, double-click any shape to label`;
    }
    return;
  }

  const isLine = single.type === 'line' || single.type === 'arrow';
  const b = getShapeBounds(single);
  const sLayer = getLayerById(single.layerId);
  const objX = isLine ? b.x : single.x;
  const objY = isLine ? b.y : single.y;
  const objW = isLine ? b.w : single.w;
  const objH = isLine ? b.h : single.h;
  const angle = getShapeAngle(single);

  $('sel-type-badge').textContent = single.type;
  $('prop-x').value = formatLength(objX, unit, pxPerMm);
  $('prop-y').value = formatLength(objY, unit, pxPerMm);
  $('prop-w').value = formatLength(objW, unit, pxPerMm);
  $('prop-h').value = formatLength(objH, unit, pxPerMm);
  $('prop-label').value = single.label || '';
  inputs.forEach(inp => { inp.disabled = false; });

  $('prop-rot').value = formatAngle(angle);
  rotInputs.forEach(el => { el.disabled = false; });
  document.querySelectorAll('[data-angle]').forEach(btn => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.angle) - angle) < 0.05);
  });

  if (isLine) {
    const len = Math.hypot(single.x2 - single.x, single.y2 - single.y);
    const secUnit = unit === 'px' ? 'mm' : 'px';
    $('prop-dual-readout').textContent = `Length ${formatLength(len, unit, pxPerMm)} · ${formatLength(len, secUnit, pxPerMm)} · ∠ ${formatAngle(angle)}`;
  } else if (single.type === 'circle' && Math.abs(objW - objH) < 1) {
    const secUnit = unit === 'px' ? 'mm' : 'px';
    $('prop-dual-readout').textContent = `Ø ${formatLength(objW, unit, pxPerMm)} (r ${formatLength(objW / 2, unit, pxPerMm)}) · ${formatLength(objW, secUnit, pxPerMm)}`;
  } else {
    const rotSuffix = angle ? ` · ∠ ${formatAngle(angle)}` : '';
    $('prop-dual-readout').textContent = `${formatDualDims(objW, objH, unit, pxPerMm)}${rotSuffix}`;
  }

  $('status-selection').textContent = `${sLayer ? sLayer.name + ' · ' : ''}${single.type} · ${formatDualDims(objW, objH, unit, pxPerMm)}${angle ? ` · ${formatAngle(angle)}` : ''}`;
}

function syncCadUI() {
  const { unit, pxPerMm, showDims } = state.cad;
  document.querySelectorAll('#unit-switcher .seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.unit === unit);
  });
  $('cad-px-per-mm').value = String(pxPerMm);

  const presetEl = $('cad-scale-preset');
  const match = Array.from(presetEl.options).find(o => o.value !== 'custom' && Math.abs(Number(o.value) - pxPerMm) < 0.01);
  presetEl.value = match ? match.value : 'custom';

  const dimsBtn = $('btn-cad-dims');
  dimsBtn.classList.toggle('active', showDims);
  dimsBtn.setAttribute('aria-pressed', String(showDims));
  dimsBtn.textContent = showDims ? 'Dimensions: On' : 'Dimensions: Off';

  const nudgeEl = $('cad-nudge');
  if (document.activeElement !== nudgeEl) nudgeEl.value = state.cad.nudge;
  const nudgePx = getNudgePx();
  nudgeEl.title = nudgePx === null
    ? 'Arrow-key move step'
    : `Arrow-key move step = ${formatNumber(nudgePx, 3)} px (${formatLength(nudgePx, physUnitFor(unit), pxPerMm)}). Shift+Arrow moves 10x.`;
  const physUnit = physUnitFor(unit);
  $('cad-canvas-readout').textContent = `${formatDims(state.canvas.w, state.canvas.h, physUnit, pxPerMm)}`;

  // Show unit equivalents in grid spacing dropdown
  const gridSelect = $('grid-size');
  for (const opt of gridSelect.options) {
    const px = Number(opt.value);
    opt.textContent = unit === 'px'
      ? `${px}px`
      : `${px}px (${formatLength(px, unit, pxPerMm)})`;
  }

  // Sync Place Exact height input state for Square/Circle
  const pType = $('place-type').value;
  const isLocked = pType === 'square' || pType === 'circle';
  $('place-h').disabled = isLocked;
  if (isLocked) $('place-h').value = $('place-w').value;

  // Sync Angle Snap selector & step button labels
  const step = state.cad.angleSnap ?? 15;
  $('angle-snap-step').value = String(step);
  const stepLabel = step > 0 ? step : 15;
  $('btn-rot-ccw').textContent = `↶ −${stepLabel}°`;
  $('btn-rot-cw').textContent = `↷ +${stepLabel}°`;
}

function placeExactShape() {
  const activeLayer = getActiveLayer();
  if (!activeLayer || !activeLayer.visible || activeLayer.locked) {
    const reason = !activeLayer?.visible ? 'hidden' : 'locked';
    showToast(`"${activeLayer?.name || 'Layer'}" is ${reason} — unhide/unlock or switch layer`);
    return;
  }

  const type = $('place-type').value;
  const { unit, pxPerMm } = state.cad;
  const rawW = parseLength($('place-w').value, unit, pxPerMm);
  const isLocked = type === 'square' || type === 'circle';
  const rawH = isLocked ? rawW : parseLength($('place-h').value, unit, pxPerMm);

  if (!rawW || rawW < 1) {
    showToast('Enter a valid width like 20mm or 400px');
    return;
  }
  if (type !== 'line' && (!rawH || rawH < 1)) {
    showToast('Enter a valid height like 10mm or 200px');
    return;
  }

  const w = Math.max(2, Math.round(rawW));
  const h = type === 'line' ? Math.round(rawH || 0) : Math.max(2, Math.round(rawH));

  // Center on canvas, cascading slightly if another shape sits at the same origin
  let x = Math.round((state.canvas.w - w) / 2);
  let y = Math.round((state.canvas.h - h) / 2);
  if (state.snapGrid) {
    x = snapToGrid(x, state.gridSize);
    y = snapToGrid(y, state.gridSize);
  }
  let bump = 0;
  while (state.shapes.some(s => Math.abs(s.x - x) < 4 && Math.abs(s.y - y) < 4) && bump < 12) {
    x += state.gridSize;
    y += state.gridSize;
    bump++;
  }

  const shape = {
    id: nextId++,
    layerId: activeLayer.id,
    type,
    x,
    y,
    w,
    h: type === 'line' ? 0 : h,
    x2: x + w,
    y2: y + (type === 'line' ? h : 0),
    label: '',
    ...state.defaults,
  };

  state.shapes.push(shape);
  state.selectedIds = [shape.id];
  setTool('select');
  pushHistory();
  syncInspector();
  render();

  const summary = type === 'line'
    ? formatLength(Math.hypot(w, h), unit, pxPerMm)
    : formatDualDims(w, h, unit, pxPerMm);
  showToast(`Placed ${type} · ${summary}`);
}

function syncCanvasSizeUI() {
  $('canvas-width').value = state.canvas.w;
  $('canvas-height').value = state.canvas.h;
  const key = `${state.canvas.w}x${state.canvas.h}`;
  const presetEl = $('canvas-preset');
  const hasPreset = Array.from(presetEl.options).some(o => o.value === key);
  presetEl.value = hasPreset ? key : 'custom';

  document.querySelectorAll('.mini-swatch[data-bg]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.bg === state.canvas.bg);
  });
  $('btn-show-grid').classList.toggle('active', state.showGrid);
  $('grid-size').value = String(state.gridSize);
  $('btn-snap-grid').classList.toggle('active', state.snapGrid);
  $('btn-snap-smart').classList.toggle('active', state.snapSmart);
}

// ---------------- Layers Management ----------------

const EYE_ON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="14" height="14"><path d="M3 3l18 18M10.6 6.2A10 10 0 0112 6c6.5 0 10 6 10 6a16 16 0 01-3.2 3.8M6.6 6.6C3.7 8.4 2 12 2 12s3.5 6 10 6c1.5 0 2.9-.3 4.1-.8" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
const OVERLAY_SVG = '<svg viewBox="0 0 24 24" width="14" height="14"><rect x="3" y="3" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"/><rect x="9" y="9" width="12" height="12" fill="currentColor" fill-opacity="0.35" stroke="currentColor" stroke-width="2"/></svg>';
const LOCK_ON_SVG = '<svg viewBox="0 0 24 24" width="13" height="13"><rect x="5" y="11" width="14" height="10" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 018 0v4" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
const LOCK_OFF_SVG = '<svg viewBox="0 0 24 24" width="13" height="13"><rect x="5" y="11" width="14" height="10" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 11V7a4 4 0 017.5-1.8" fill="none" stroke="currentColor" stroke-width="2"/></svg>';

function syncLayersUI() {
  ensureLayers();
  const listEl = $('layers-list');
  listEl.innerHTML = '';

  // Display top-to-bottom (top overlay layer at top of list)
  for (let i = state.layers.length - 1; i >= 0; i--) {
    const layer = state.layers[i];
    const isActive = layer.id === state.activeLayerId;
    const count = state.shapes.filter(s => s.layerId === layer.id).length;
    const pct = Math.round(layer.opacity * 100);
    const isOverlay = pct < 100;

    const row = document.createElement('div');
    row.className = 'layer-row' + (isActive ? ' active' : '') + (!layer.visible ? ' is-hidden' : '');
    row.setAttribute('role', 'listitem');
    row.addEventListener('click', () => {
      state.activeLayerId = layer.id;
      saveToStorage();
      syncInspector();
    });

    // Hide / Show button
    const eyeBtn = document.createElement('button');
    eyeBtn.type = 'button';
    eyeBtn.className = 'layer-icon-btn' + (!layer.visible ? ' is-off' : '');
    eyeBtn.innerHTML = layer.visible ? EYE_ON_SVG : EYE_OFF_SVG;
    eyeBtn.title = layer.visible ? 'Hide layer' : 'Show layer';
    eyeBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleLayerVisibility(layer.id);
    });

    // Quick Overlay / Solid toggle (40% <-> 100%)
    const ovBtn = document.createElement('button');
    ovBtn.type = 'button';
    ovBtn.className = 'layer-icon-btn' + (isOverlay ? ' is-overlay' : '');
    ovBtn.innerHTML = OVERLAY_SVG;
    ovBtn.title = isOverlay ? `Overlay (${pct}%) — click for 100% solid` : 'Toggle translucent overlay (40%)';
    ovBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleLayerOverlay(layer.id);
    });

    // Lock / Unlock toggle
    const lockBtn = document.createElement('button');
    lockBtn.type = 'button';
    lockBtn.className = 'layer-icon-btn' + (layer.locked ? ' is-locked' : '');
    lockBtn.innerHTML = layer.locked ? LOCK_ON_SVG : LOCK_OFF_SVG;
    lockBtn.title = layer.locked ? 'Unlock layer' : 'Lock layer (keep snapping while preventing edits)';
    lockBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleLayerLock(layer.id);
    });

    // Layer Name (double-click to rename)
    const nameEl = document.createElement('span');
    nameEl.className = 'layer-name';
    nameEl.textContent = layer.name;
    nameEl.title = `${layer.name} — double-click to rename`;
    nameEl.addEventListener('dblclick', e => {
      e.stopPropagation();
      startLayerRename(row, nameEl, layer);
    });

    // Meta readout (opacity % if overlay, plus shape count)
    const metaEl = document.createElement('span');
    metaEl.className = 'layer-meta';
    metaEl.textContent = isOverlay ? `${pct}% · ${count}` : `${count}`;

    row.append(eyeBtn, ovBtn, lockBtn, nameEl, metaEl);
    listEl.appendChild(row);
  }

  // Active layer opacity controls
  const active = getActiveLayer();
  const activePct = Math.round((active?.opacity ?? 1) * 100);
  $('layer-opacity').value = String(activePct);
  $('layer-opacity-val').textContent = `${activePct}%`;
  document.querySelectorAll('[data-lo]').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.lo) === activePct);
  });

  const idx = state.layers.findIndex(l => l.id === state.activeLayerId);
  $('btn-layer-up').disabled = idx >= state.layers.length - 1;
  $('btn-layer-down').disabled = idx <= 0;
  $('btn-layer-delete').disabled = state.layers.length <= 1;
  $('btn-move-to-layer').disabled = state.selectedIds.length === 0;
}

function startLayerRename(row, nameEl, layer) {
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.className = 'layer-rename-input';
  inp.value = layer.name;
  row.replaceChild(inp, nameEl);
  inp.focus();
  inp.select();

  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    const next = inp.value.trim();
    if (next && next !== layer.name) {
      layer.name = next;
      pushHistory();
    }
    syncInspector();
  };
  inp.addEventListener('blur', finish);
  inp.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      if (e.key === 'Escape') inp.value = layer.name;
      finish();
    }
  });
}

function addLayer(isOverlay = false) {
  const id = nextLayerId++;
  const prefix = isOverlay ? 'Overlay' : 'Layer';
  const existingCount = state.layers.filter(l => l.name.startsWith(prefix)).length;
  const name = isOverlay && existingCount === 0 ? 'Overlay' : `${prefix} ${existingCount + 1}`;
  const layer = {
    id,
    name,
    visible: true,
    locked: false,
    opacity: isOverlay ? 0.4 : 1,
  };
  state.layers.push(layer);
  state.activeLayerId = id;
  pushHistory();
  syncInspector();
  render();
  showToast(`Added ${name}${isOverlay ? ' (40% overlay)' : ''}`);
}

function toggleLayerVisibility(layerId) {
  const layer = getLayerById(layerId);
  if (!layer) return;
  layer.visible = !layer.visible;
  if (!layer.visible) {
    state.selectedIds = state.selectedIds.filter(id => {
      const s = state.shapes.find(item => item.id === id);
      return s && s.layerId !== layerId;
    });
  }
  pushHistory();
  syncInspector();
  render();
}

function toggleLayerOverlay(layerId) {
  const layer = getLayerById(layerId);
  if (!layer) return;
  layer.opacity = layer.opacity > 0.6 ? 0.4 : 1;
  pushHistory();
  syncInspector();
  render();
}

function toggleLayerLock(layerId) {
  const layer = getLayerById(layerId);
  if (!layer) return;
  layer.locked = !layer.locked;
  if (layer.locked) {
    state.selectedIds = state.selectedIds.filter(id => {
      const s = state.shapes.find(item => item.id === id);
      return s && s.layerId !== layerId;
    });
  }
  pushHistory();
  syncInspector();
  render();
}

function setActiveLayerOpacity(pct, recordHistory = true) {
  const layer = getActiveLayer();
  if (!layer) return;
  layer.opacity = Math.max(0.1, Math.min(1, pct / 100));
  if (recordHistory) pushHistory();
  else saveToStorage();
  syncLayersUI();
  render();
}

function moveActiveLayer(delta) {
  const idx = state.layers.findIndex(l => l.id === state.activeLayerId);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= state.layers.length) return;
  const [moved] = state.layers.splice(idx, 1);
  state.layers.splice(target, 0, moved);
  pushHistory();
  syncInspector();
  render();
}

function deleteActiveLayer() {
  if (state.layers.length <= 1) {
    showToast('Cannot delete the only layer');
    return;
  }
  const idx = state.layers.findIndex(l => l.id === state.activeLayerId);
  if (idx < 0) return;
  const [removed] = state.layers.splice(idx, 1);
  state.shapes = state.shapes.filter(s => s.layerId !== removed.id);
  state.selectedIds = state.selectedIds.filter(id => state.shapes.some(s => s.id === id));
  const nextActive = state.layers[Math.min(idx, state.layers.length - 1)];
  state.activeLayerId = nextActive.id;
  pushHistory();
  syncInspector();
  render();
  showToast(`Deleted "${removed.name}"`);
}

function moveSelectionToActiveLayer() {
  const selected = getSelectedShapes();
  if (selected.length === 0) return;
  const target = getActiveLayer();
  if (!target) return;
  for (const s of selected) {
    s.layerId = target.id;
  }
  if (!target.visible || target.locked) {
    state.selectedIds = [];
  }
  pushHistory();
  syncInspector();
  render();
  showToast(`Moved ${selected.length} shape(s) to "${target.name}"`);
}

// ---------------- Layout Actions ----------------

function setTool(tool) {
  state.tool = tool;
  document.querySelectorAll('.tool-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tool === tool);
  });
  canvas.classList.toggle('mode-select', tool === 'select');
  canvas.style.cursor = tool === 'select' ? 'default' : 'crosshair';
}

function groupSelected() {
  const selected = getSelectedShapes();
  if (selected.length < 2) {
    showToast('Select 2+ shapes (Shift+click or drag box) to group');
    return;
  }
  if (getSelectedSingleGroupId() !== null) {
    showToast('Already grouped');
    return;
  }
  const gid = nextGroupId++;
  const targetLayerId = selected[0].layerId;
  for (const s of selected) {
    s.groupId = gid;
    s.layerId = targetLayerId;
  }
  pushHistory();
  syncInspector();
  render();
  showToast(`Grouped ${selected.length} shapes`);
}

function ungroupSelected() {
  const selected = getSelectedShapes();
  const gids = new Set(selected.map(s => s.groupId).filter(Boolean));
  if (gids.size === 0) {
    showToast('No grouped shapes selected');
    return;
  }
  let count = 0;
  for (const s of state.shapes) {
    if (s.groupId && gids.has(s.groupId)) {
      delete s.groupId;
      count++;
    }
  }
  pushHistory();
  syncInspector();
  render();
  showToast(`Ungrouped ${count} shapes`);
}

function cloneWithRemappedGroups(shapesList, offset, overrideLayerId = null) {
  const groupMap = new Map();
  const clones = [];
  for (const s of shapesList) {
    let nextGid = undefined;
    if (s.groupId) {
      if (!groupMap.has(s.groupId)) groupMap.set(s.groupId, nextGroupId++);
      nextGid = groupMap.get(s.groupId);
    }
    const copy = {
      ...s,
      id: nextId++,
      x: s.x + offset,
      y: s.y + offset,
    };
    if (overrideLayerId !== null) copy.layerId = overrideLayerId;
    if (nextGid !== undefined) copy.groupId = nextGid;
    else delete copy.groupId;
    if (copy.type === 'line' || copy.type === 'arrow') {
      copy.x2 += offset;
      copy.y2 += offset;
    }
    clones.push(copy);
  }
  return clones;
}

function alignSelected(mode) {
  const selected = getSelectedShapes();
  if (selected.length === 0) return;

  // Partition into rigid units (each group moves together; each ungrouped shape is its own unit)
  const units = [];
  const groupedSeen = new Set();
  for (const s of selected) {
    if (s.groupId) {
      if (groupedSeen.has(s.groupId)) continue;
      groupedSeen.add(s.groupId);
      const members = selected.filter(item => item.groupId === s.groupId);
      units.push({ members, bounds: getShapesGroupBounds(members) });
    } else {
      units.push({ members: [s], bounds: getShapeBounds(s) });
    }
  }

  let ref;
  if (units.length === 1) {
    ref = { x: 0, y: 0, w: state.canvas.w, h: state.canvas.h, right: state.canvas.w, bottom: state.canvas.h, cx: state.canvas.w / 2, cy: state.canvas.h / 2 };
  } else {
    ref = getShapesGroupBounds(selected);
  }

  for (const u of units) {
    const b = u.bounds;
    let dx = 0;
    let dy = 0;
    if (mode === 'left') dx = ref.x - b.x;
    else if (mode === 'center-x') dx = ref.cx - b.cx;
    else if (mode === 'right') dx = ref.right - b.right;
    else if (mode === 'top') dy = ref.y - b.y;
    else if (mode === 'center-y') dy = ref.cy - b.cy;
    else if (mode === 'bottom') dy = ref.bottom - b.bottom;

    for (const s of u.members) {
      s.x = Math.round(s.x + dx);
      s.y = Math.round(s.y + dy);
      if (s.type === 'line' || s.type === 'arrow') {
        s.x2 = Math.round(s.x2 + dx);
        s.y2 = Math.round(s.y2 + dy);
      }
    }
  }
  pushHistory();
  syncGeometryInputs();
  render();
}

function matchSelectedSizes() {
  const selected = getSelectedShapes();
  if (selected.length < 2) {
    showToast('Select 2+ shapes (Shift+click) to match sizes');
    return;
  }
  const ref = getShapeBounds(selected[0]);
  for (let i = 1; i < selected.length; i++) {
    const s = selected[i];
    if (s.type === 'line' || s.type === 'arrow') continue;
    s.w = Math.round(ref.w);
    s.h = Math.round(ref.h);
  }
  pushHistory();
  syncGeometryInputs();
  render();
  showToast(`Matched sizes to ${Math.round(ref.w)} × ${Math.round(ref.h)}`);
}

function duplicateSelected() {
  const selected = getSelectedShapes();
  if (selected.length === 0) return;
  const clones = cloneWithRemappedGroups(selected, state.gridSize);
  for (const copy of clones) state.shapes.push(copy);
  state.selectedIds = clones.map(c => c.id);
  pushHistory();
  syncInspector();
  render();
}

function deleteSelected() {
  if (state.selectedIds.length === 0) return;
  state.shapes = state.shapes.filter(s => !state.selectedIds.includes(s.id));
  state.selectedIds = [];
  cleanupGroups();
  pushHistory();
  syncInspector();
  render();
}

function reorderSelected(toFront) {
  if (state.selectedIds.length === 0) return;
  const picked = state.shapes.filter(s => state.selectedIds.includes(s.id));
  const rest = state.shapes.filter(s => !state.selectedIds.includes(s.id));
  state.shapes = toFront ? [...rest, ...picked] : [...picked, ...rest];
  pushHistory();
  render();
}

// ---------------- Export (PNG Copy, PNG Download, SVG) ----------------

function renderCleanExportCanvas(scale = 2) {
  const out = document.createElement('canvas');
  out.width = state.canvas.w * scale;
  out.height = state.canvas.h * scale;
  const octx = out.getContext('2d');
  octx.scale(scale, scale);

  if (state.canvas.bg !== 'transparent') {
    octx.fillStyle = state.canvas.bg;
    octx.fillRect(0, 0, state.canvas.w, state.canvas.h);
  }
  for (const layer of state.layers) {
    if (!layer.visible) continue;
    octx.save();
    octx.globalAlpha = layer.opacity;
    for (const s of state.shapes) {
      if (s.layerId === layer.id) drawShape(octx, s);
    }
    octx.restore();
  }
  drawCadDimensions(octx);
  return out;
}

async function copyPngToClipboard() {
  const out = renderCleanExportCanvas(2);
  try {
    const blob = await new Promise(resolve => out.toBlob(resolve, 'image/png'));
    if (navigator.clipboard && window.ClipboardItem) {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      showToast('PNG copied to clipboard — paste anywhere!');
      return;
    }
    throw new Error('Clipboard image API unavailable');
  } catch {
    downloadPng();
    showToast('Clipboard blocked in this context — downloaded PNG instead');
  }
}

function downloadPng() {
  const out = renderCleanExportCanvas(2);
  const a = document.createElement('a');
  a.download = `snapsketch-${state.canvas.w}x${state.canvas.h}.png`;
  a.href = out.toDataURL('image/png');
  a.click();
  showToast('Downloaded PNG');
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function downloadSvg() {
  const { w, h, bg } = state.canvas;
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
  ];
  if (bg !== 'transparent') {
    parts.push(`  <rect width="${w}" height="${h}" fill="${bg}" />`);
  }
  for (const layer of state.layers) {
    if (!layer.visible) continue;
    parts.push(`  <g data-layer="${escapeXml(layer.name)}" opacity="${layer.opacity}">`);
    for (const s of state.shapes) {
      if (s.layerId !== layer.id) continue;
      const fill = s.fillEnabled ? s.fillColor : 'none';
      const stroke = s.strokeEnabled ? s.strokeColor : 'none';
      const sw = s.strokeEnabled ? s.strokeWidth : 0;
      const dash = s.strokeDash ? ` stroke-dasharray="${Math.max(4, sw * 2.5)} ${Math.max(3, sw * 2)}"` : '';
      const rot = s.type !== 'line' && s.type !== 'arrow' ? (s.rotation || 0) : 0;
      const cx = s.x + (s.w || 0) / 2;
      const cy = s.y + (s.h || 0) / 2;
      const rotAttr = rot ? ` transform="rotate(${rot} ${cx} ${cy})"` : '';

      if (s.type === 'rect' || s.type === 'square') {
        parts.push(`    <rect x="${s.x}" y="${s.y}" width="${s.w}" height="${s.h}" rx="${s.cornerRadius || 0}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash}${rotAttr} />`);
      } else if (s.type === 'circle' || s.type === 'ellipse') {
        parts.push(`    <ellipse cx="${cx}" cy="${cy}" rx="${s.w / 2}" ry="${s.h / 2}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash}${rotAttr} />`);
      } else if (s.type === 'triangle') {
        const pts = `${s.x + s.w / 2},${s.y} ${s.x + s.w},${s.y + s.h} ${s.x},${s.y + s.h}`;
        parts.push(`    <polygon points="${pts}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}"${dash}${rotAttr} />`);
      } else if (s.type === 'line' || s.type === 'arrow') {
        const col = s.strokeEnabled ? s.strokeColor : s.fillColor;
        const lw = Math.max(2, s.strokeWidth || 3);
        parts.push(`    <line x1="${s.x}" y1="${s.y}" x2="${s.x2}" y2="${s.y2}" stroke="${col}" stroke-width="${lw}" stroke-linecap="round"${dash} />`);
        if (s.type === 'arrow') {
          const angle = Math.atan2(s.y2 - s.y, s.x2 - s.x);
          const headLen = Math.max(10, lw * 4);
          const p2x = (s.x2 - headLen * Math.cos(angle - Math.PI / 6)).toFixed(1);
          const p2y = (s.y2 - headLen * Math.sin(angle - Math.PI / 6)).toFixed(1);
          const p3x = (s.x2 - headLen * Math.cos(angle + Math.PI / 6)).toFixed(1);
          const p3y = (s.y2 - headLen * Math.sin(angle + Math.PI / 6)).toFixed(1);
          parts.push(`    <polygon points="${s.x2},${s.y2} ${p2x},${p2y} ${p3x},${p3y}" fill="${col}" />`);
        }
      } else if (s.type === 'text') {
        const fontSize = Math.max(12, Math.round(s.h * 0.65));
        const col = s.strokeEnabled ? s.strokeColor : s.fillColor;
        parts.push(`    <text x="${s.x}" y="${s.y + s.h / 2}" fill="${col}" font-family="sans-serif" font-weight="700" font-size="${fontSize}" dominant-baseline="middle"${rotAttr}>${escapeXml(s.label || 'Label')}</text>`);
      }

      if (s.label && s.type !== 'text') {
        const ink = s.fillEnabled ? getContrastingInk(s.fillColor) : (bg === '#1F2428' ? '#FFFFFF' : '#1A1A18');
        const labelX = s.type === 'line' || s.type === 'arrow' ? (s.x + s.x2) / 2 : cx;
        const labelY = s.type === 'line' || s.type === 'arrow'
          ? (s.y + s.y2) / 2
          : (s.type === 'triangle' ? s.y + s.h * 0.66 : cy);
        parts.push(`    <text x="${labelX}" y="${labelY}" fill="${ink}" font-family="sans-serif" font-weight="600" font-size="14" text-anchor="middle" dominant-baseline="middle"${rotAttr}>${escapeXml(s.label)}</text>`);
      }
    }
    parts.push('  </g>');
  }

  if (state.cad.showDims) {
    const { unit, pxPerMm } = state.cad;
    const isDark = bg === '#1F2428';
    const lineCol = isDark ? '#A0A6AE' : '#4C4C46';
    const pillBg = isDark ? '#1F2428' : '#FFFFFF';
    const pillText = isDark ? '#EAEAE6' : '#232320';
    parts.push('  <g data-cad="dimensions">');
    for (const layer of state.layers) {
      if (!layer.visible) continue;
      for (const s of state.shapes) {
        if (s.layerId !== layer.id || s.type === 'text') continue;
        if (s.type === 'line' || s.type === 'arrow') {
          const len = Math.hypot(s.x2 - s.x, s.y2 - s.y);
          if (len >= 8) {
            const mx = ((s.x + s.x2) / 2).toFixed(1);
            const my = ((s.y + s.y2) / 2 - 14).toFixed(1);
            const deg = getShapeAngle(s);
            const lbl = deg !== 0 && deg !== 180
              ? `${formatLength(len, unit, pxPerMm)} · ${formatAngle(deg)}`
              : formatLength(len, unit, pxPerMm);
            parts.push(`    <text x="${mx}" y="${my}" fill="${pillText}" font-family="monospace" font-weight="700" font-size="10" text-anchor="middle">${escapeXml(lbl)}</text>`);
          }
          continue;
        }
        const cx = s.x + s.w / 2;
        const cy = s.y + s.h / 2;
        const rot = s.rotation || 0;
        const rotOpen = rot ? `    <g transform="rotate(${rot} ${cx} ${cy})">` : '';
        const rotClose = rot ? '    </g>' : '';
        const offset = 12;
        const yLine = rot || s.y - offset >= 12 ? s.y - offset : s.y + s.h + offset;
        const isEqualCircle = s.type === 'circle' && Math.abs(s.w - s.h) < 1;
        const wLabel = isEqualCircle ? `Ø ${formatLength(s.w, unit, pxPerMm)}` : formatLength(s.w, unit, pxPerMm);
        if (rotOpen) parts.push(rotOpen);
        parts.push(`    <line x1="${s.x}" y1="${yLine}" x2="${s.x + s.w}" y2="${yLine}" stroke="${lineCol}" stroke-width="1" />`);
        parts.push(`    <rect x="${cx - 28}" y="${yLine - 8}" width="56" height="16" fill="${pillBg}" stroke="${lineCol}" stroke-width="0.75" />`);
        parts.push(`    <text x="${cx}" y="${yLine}" fill="${pillText}" font-family="monospace" font-weight="700" font-size="10" text-anchor="middle" dominant-baseline="middle">${escapeXml(wLabel)}</text>`);
        if (!isEqualCircle) {
          const xLine = rot || s.x + s.w + offset <= w - 32 ? s.x + s.w + offset : s.x - offset;
          const hLabel = formatLength(s.h, unit, pxPerMm);
          parts.push(`    <line x1="${xLine}" y1="${s.y}" x2="${xLine}" y2="${s.y + s.h}" stroke="${lineCol}" stroke-width="1" />`);
          parts.push(`    <rect x="${xLine - 28}" y="${cy - 8}" width="56" height="16" fill="${pillBg}" stroke="${lineCol}" stroke-width="0.75" />`);
          parts.push(`    <text x="${xLine}" y="${cy}" fill="${pillText}" font-family="monospace" font-weight="700" font-size="10" text-anchor="middle" dominant-baseline="middle">${escapeXml(hLabel)}</text>`);
        }
        if (rotClose) parts.push(rotClose);
        if (rot) {
          const b = getShapeBounds(s);
          const ay = Math.min(h - 14, b.bottom + 14);
          parts.push(`    <rect x="${b.cx - 24}" y="${ay - 8}" width="48" height="16" fill="${pillBg}" stroke="${lineCol}" stroke-width="0.75" />`);
          parts.push(`    <text x="${b.cx}" y="${ay}" fill="${pillText}" font-family="monospace" font-weight="700" font-size="10" text-anchor="middle" dominant-baseline="middle">${escapeXml(`∠ ${formatAngle(rot)}`)}</text>`);
        }
      }
    }
    const bar = pickScaleBarLength(unit, pxPerMm);
    const pad = 14;
    const x2 = w - pad;
    const x1 = Math.max(pad, x2 - bar.px);
    const y = h - pad;
    parts.push(`    <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${pillText}" stroke-width="2" />`);
    parts.push(`    <text x="${x2}" y="${y - 6}" fill="${pillText}" font-family="monospace" font-weight="700" font-size="10" text-anchor="end">${escapeXml(`${bar.label} (${pxPerMm} px = 1 mm)`)}</text>`);
    parts.push('  </g>');
  }

  parts.push('</svg>');

  const blob = new Blob([parts.join('\n')], { type: 'image/svg+xml' });
  const a = document.createElement('a');
  a.download = `snapsketch-${w}x${h}.svg`;
  a.href = URL.createObjectURL(blob);
  a.click();
  URL.revokeObjectURL(a.href);
  showToast('Downloaded SVG');
}

// ---------------- Event Wiring ----------------

function bindEvents() {
  // Canvas pointer events
  canvas.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('dblclick', onDoubleClick);

  // Inline label editing
  inlineLabelInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      commitInlineLabel();
    }
  });
  inlineLabelInput.addEventListener('blur', commitInlineLabel);

  // Tool rail
  document.querySelectorAll('.tool-btn').forEach(btn => {
    btn.addEventListener('click', () => setTool(btn.dataset.tool));
  });

  // Canvas presets & size
  $('canvas-preset').addEventListener('change', e => {
    if (e.target.value === 'custom') return;
    const [w, h] = e.target.value.split('x').map(Number);
    state.canvas.w = w;
    state.canvas.h = h;
    syncCanvasSizeUI();
    syncCadUI();
    fitCanvasToView();
    pushHistory();
  });

  const applyCustomSize = () => {
    const w = Math.max(100, Math.min(4000, Number($('canvas-width').value) || 1200));
    const h = Math.max(100, Math.min(4000, Number($('canvas-height').value) || 800));
    state.canvas.w = w;
    state.canvas.h = h;
    syncCanvasSizeUI();
    syncCadUI();
    fitCanvasToView();
    pushHistory();
  };
  $('canvas-width').addEventListener('change', applyCustomSize);
  $('canvas-height').addEventListener('change', applyCustomSize);

  // CAD Units, Scale Factor & Place Exact controls
  document.querySelectorAll('#unit-switcher .seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.cad.unit = btn.dataset.unit;
      saveToStorage();
      syncCadUI();
      syncGeometryInputs();
      render();
    });
  });

  const applyScaleValue = val => {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) {
      syncCadUI();
      return;
    }
    state.cad.pxPerMm = Math.max(0.1, Math.min(500, num));
    pushHistory();
    syncCadUI();
    syncGeometryInputs();
    render();
    showToast(`Scale set to ${state.cad.pxPerMm} px = 1 mm`);
  };

  $('cad-px-per-mm').addEventListener('change', e => applyScaleValue(e.target.value));
  $('cad-scale-preset').addEventListener('change', e => {
    if (e.target.value === 'custom') return;
    applyScaleValue(e.target.value);
  });
  $('btn-cad-dims').addEventListener('click', () => {
    state.cad.showDims = !state.cad.showDims;
    saveToStorage();
    syncCadUI();
    render();
  });

  const nudgeInput = $('cad-nudge');
  const applyNudge = () => {
    const raw = nudgeInput.value.trim();
    if (getNudgePx(raw) === null) {
      nudgeInput.value = state.cad.nudge;
      showToast('Nudge step must be a positive length, e.g. 10px or .25mm');
      return;
    }
    // A bare number uses the active unit; pin it so later unit switches don't change the step
    state.cad.nudge = /^[+]?\d*\.?\d+$/.test(raw) ? `${raw}${state.cad.unit}` : raw;
    saveToStorage();
    syncCadUI();
    showToast(`Arrow keys move ${state.cad.nudge} (Shift = 10x)`);
  };
  nudgeInput.addEventListener('change', applyNudge);
  nudgeInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      if (e.key === 'Escape') nudgeInput.value = state.cad.nudge;
      nudgeInput.blur(); // hand arrow keys back to the canvas
    }
  });

  $('place-type').addEventListener('change', () => {
    const t = $('place-type').value;
    if (t === 'line') $('place-h').value = '0';
    else if ($('place-h').value === '0') $('place-h').value = '10mm';
    syncCadUI();
  });
  $('place-w').addEventListener('input', () => {
    const t = $('place-type').value;
    if (t === 'square' || t === 'circle') $('place-h').value = $('place-w').value;
  });
  [$('place-w'), $('place-h')].forEach(inp => {
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        placeExactShape();
      }
    });
  });
  $('btn-place-exact').addEventListener('click', placeExactShape);

  document.querySelectorAll('.mini-swatch[data-bg]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.canvas.bg = btn.dataset.bg;
      syncCanvasSizeUI();
      pushHistory();
      render();
    });
  });

  // Grid & Snap buttons
  $('btn-show-grid').addEventListener('click', () => {
    state.showGrid = !state.showGrid;
    syncCanvasSizeUI();
    saveToStorage();
    render();
  });
  $('grid-size').addEventListener('change', e => {
    state.gridSize = Number(e.target.value);
    saveToStorage();
    render();
  });
  $('btn-snap-grid').addEventListener('click', () => {
    state.snapGrid = !state.snapGrid;
    syncCanvasSizeUI();
    saveToStorage();
  });
  $('btn-snap-smart').addEventListener('click', () => {
    state.snapSmart = !state.snapSmart;
    syncCanvasSizeUI();
    saveToStorage();
  });

  // Undo / Redo / Zoom
  $('btn-undo').addEventListener('click', undo);
  $('btn-redo').addEventListener('click', redo);
  $('btn-zoom-in').addEventListener('click', () => setZoom(state.zoom + 0.15));
  $('btn-zoom-out').addEventListener('click', () => setZoom(state.zoom - 0.15));
  $('btn-zoom-fit').addEventListener('click', fitCanvasToView);

  stageWrap.addEventListener('wheel', e => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      setZoom(state.zoom + (e.deltaY < 0 ? 0.1 : -0.1));
    }
  }, { passive: false });

  // Export & Clear
  $('btn-copy-png').addEventListener('click', copyPngToClipboard);
  $('btn-download-png').addEventListener('click', downloadPng);
  $('btn-export-svg').addEventListener('click', downloadSvg);
  $('btn-clear').addEventListener('click', () => {
    if (state.shapes.length === 0) return;
    state.shapes = [];
    state.selectedIds = [];
    pushHistory();
    syncInspector();
    render();
    showToast('Canvas cleared');
  });

  // Layers controls
  $('btn-add-layer').addEventListener('click', () => addLayer(false));
  $('btn-add-overlay').addEventListener('click', () => addLayer(true));
  $('layer-opacity').addEventListener('input', e => {
    setActiveLayerOpacity(Number(e.target.value), false);
  });
  $('layer-opacity').addEventListener('change', () => pushHistory());
  document.querySelectorAll('[data-lo]').forEach(btn => {
    btn.addEventListener('click', () => setActiveLayerOpacity(Number(btn.dataset.lo), true));
  });
  $('btn-layer-up').addEventListener('click', () => moveActiveLayer(1));
  $('btn-layer-down').addEventListener('click', () => moveActiveLayer(-1));
  $('btn-move-to-layer').addEventListener('click', moveSelectionToActiveLayer);
  $('btn-layer-delete').addEventListener('click', deleteActiveLayer);

  // Quick Style Mode pills
  $('btn-style-filled').addEventListener('click', () => {
    applyStyleUpdate({ fillEnabled: true, strokeEnabled: false });
  });
  $('btn-style-outlined').addEventListener('click', () => {
    applyStyleUpdate({ fillEnabled: false, strokeEnabled: true });
  });
  $('btn-style-both').addEventListener('click', () => {
    const src = getActiveStyleSource();
    const baseStroke = src.strokeColor || '#D94343';
    applyStyleUpdate({
      strokeEnabled: true,
      fillEnabled: true,
      fillColor: stepShade(baseStroke, 2),
    });
  });

  // Target tabs (Fill / Stroke)
  $('tab-fill').addEventListener('click', () => {
    state.colorTarget = 'fill';
    syncInspector();
  });
  $('tab-stroke').addEventListener('click', () => {
    state.colorTarget = 'stroke';
    syncInspector();
  });
  $('toggle-fill').addEventListener('change', e => {
    applyStyleUpdate({ fillEnabled: e.target.checked });
  });
  $('toggle-stroke').addEventListener('change', e => {
    applyStyleUpdate({ strokeEnabled: e.target.checked });
  });

  // Color picker, hex input, shade stepper
  $('color-picker').addEventListener('input', e => setActiveColor(e.target.value));
  $('color-hex').addEventListener('change', e => {
    const norm = normalizeHex(e.target.value);
    if (norm) setActiveColor(norm);
    else syncInspector();
  });
  $('btn-step-lighter').addEventListener('click', () => stepActiveColor(1));
  $('btn-step-darker').addEventListener('click', () => stepActiveColor(-1));
  $('btn-sync-tint').addEventListener('click', () => {
    const src = getActiveStyleSource();
    applyStyleUpdate({
      fillEnabled: true,
      fillColor: stepShade(src.strokeColor, 2),
    });
    showToast('Fill set 2 steps lighter than stroke');
  });

  // Stroke width & dash
  $('stroke-width').addEventListener('input', e => {
    applyStyleUpdate({ strokeWidth: Number(e.target.value), strokeEnabled: true }, false);
  });
  $('stroke-width').addEventListener('change', () => pushHistory());
  document.querySelectorAll('[data-sw]').forEach(btn => {
    btn.addEventListener('click', () => {
      applyStyleUpdate({ strokeWidth: Number(btn.dataset.sw), strokeEnabled: true });
    });
  });
  $('btn-stroke-dash').addEventListener('click', () => {
    const src = getActiveStyleSource();
    applyStyleUpdate({ strokeDash: !src.strokeDash });
  });

  // Corner radius
  $('corner-radius').addEventListener('input', e => {
    applyStyleUpdate({ cornerRadius: Number(e.target.value) }, false);
  });
  $('corner-radius').addEventListener('change', () => pushHistory());
  document.querySelectorAll('[data-cr]').forEach(btn => {
    btn.addEventListener('click', () => {
      applyStyleUpdate({ cornerRadius: Number(btn.dataset.cr) });
    });
  });

  // Color scheme mode
  $('scheme-mode').addEventListener('change', e => {
    state.schemeMode = e.target.value;
    syncInspector();
  });

  // Geometry inputs (accepts mm, cm, in, px, or bare numbers in active unit!)
  const updateSingleGeom = () => {
    const s = getPrimarySelected();
    if (!s || state.selectedIds.length !== 1) return;
    const { unit, pxPerMm } = state.cad;
    const isLine = s.type === 'line' || s.type === 'arrow';
    const b = getShapeBounds(s);
    const curX = isLine ? b.x : s.x;
    const curY = isLine ? b.y : s.y;
    const curW = isLine ? b.w : s.w;
    const curH = isLine ? b.h : s.h;
    const parsedX = parseLength($('prop-x').value, unit, pxPerMm);
    const parsedY = parseLength($('prop-y').value, unit, pxPerMm);
    const parsedW = parseLength($('prop-w').value, unit, pxPerMm);
    const parsedH = parseLength($('prop-h').value, unit, pxPerMm);

    const x = parsedX !== null ? Math.round(parsedX) : Math.round(curX);
    const y = parsedY !== null ? Math.round(parsedY) : Math.round(curY);
    const w = parsedW !== null ? Math.max(2, Math.round(parsedW)) : Math.round(curW);
    const h = parsedH !== null ? Math.max(2, Math.round(parsedH)) : Math.round(curH);

    if (isLine) {
      const dx = x - b.x;
      const dy = y - b.y;
      s.x += dx; s.x2 += dx;
      s.y += dy; s.y2 += dy;
      if (parsedW !== null || parsedH !== null) {
        const signX = s.x2 >= s.x ? 1 : -1;
        const signY = s.y2 >= s.y ? 1 : -1;
        if (parsedW !== null) s.x2 = s.x + signX * Math.round(Math.abs(parsedW));
        if (parsedH !== null) s.y2 = s.y + signY * Math.round(Math.abs(parsedH));
      }
    } else {
      s.x = x; s.y = y; s.w = w; s.h = h;
    }
    pushHistory();
    syncGeometryInputs();
    render();
  };
  ['prop-x', 'prop-y', 'prop-w', 'prop-h'].forEach(id => {
    $(id).addEventListener('change', updateSingleGeom);
    $(id).addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        updateSingleGeom();
        $(id).blur();
      }
    });
  });

  // Rotation & Angle Snap controls
  $('angle-snap-step').addEventListener('change', e => {
    state.cad.angleSnap = Number(e.target.value);
    saveToStorage();
    syncCadUI();
  });
  const applyRotInput = () => {
    const parsed = parseAngle($('prop-rot').value);
    if (parsed !== null) applyAngleToSelected(parsed);
    else syncGeometryInputs();
  };
  $('prop-rot').addEventListener('change', applyRotInput);
  $('prop-rot').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      applyRotInput();
      $('prop-rot').blur();
    }
  });
  $('btn-rot-ccw').addEventListener('click', () => {
    const step = state.cad.angleSnap > 0 ? state.cad.angleSnap : 15;
    stepSelectedAngle(-step);
  });
  $('btn-rot-cw').addEventListener('click', () => {
    const step = state.cad.angleSnap > 0 ? state.cad.angleSnap : 15;
    stepSelectedAngle(step);
  });
  document.querySelectorAll('[data-angle]').forEach(btn => {
    btn.addEventListener('click', () => applyAngleToSelected(Number(btn.dataset.angle)));
  });
  $('prop-label').addEventListener('input', e => {
    const s = getPrimarySelected();
    if (!s) return;
    s.label = e.target.value;
    render();
  });
  $('prop-label').addEventListener('change', () => pushHistory());

  // Alignment & Arrange
  document.querySelectorAll('[data-align]').forEach(btn => {
    btn.addEventListener('click', () => alignSelected(btn.dataset.align));
  });
  $('btn-group').addEventListener('click', groupSelected);
  $('btn-ungroup').addEventListener('click', ungroupSelected);
  $('btn-match-size').addEventListener('click', matchSelectedSizes);
  $('btn-duplicate').addEventListener('click', duplicateSelected);
  $('btn-bring-front').addEventListener('click', () => reorderSelected(true));
  $('btn-send-back').addEventListener('click', () => reorderSelected(false));
  $('btn-delete').addEventListener('click', deleteSelected);

  // Keyboard shortcuts
  window.addEventListener('keydown', e => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();

    if (mod && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if (mod && key === 'd') {
      e.preventDefault();
      duplicateSelected();
      return;
    }
    if (mod && key === 'g') {
      e.preventDefault();
      if (e.shiftKey) ungroupSelected();
      else groupSelected();
      return;
    }
    if (mod && key === 'a') {
      e.preventDefault();
      state.selectedIds = state.shapes.filter(isShapeEditable).map(s => s.id);
      syncInspector();
      render();
      return;
    }
    if (mod && key === 'c') {
      if (state.selectedIds.length > 0) {
        state.clipboard = cloneShapes(getSelectedShapes());
        showToast(`Copied ${state.clipboard.length} shape(s)`);
      }
      return;
    }
    if (mod && key === 'v') {
      if (state.clipboard.length > 0) {
        const activeLayer = getActiveLayer();
        if (!activeLayer || !activeLayer.visible || activeLayer.locked) {
          showToast(`"${activeLayer?.name || 'Layer'}" is hidden or locked`);
          return;
        }
        const clones = cloneWithRemappedGroups(state.clipboard, state.gridSize, activeLayer.id);
        for (const copy of clones) state.shapes.push(copy);
        state.selectedIds = clones.map(c => c.id);
        pushHistory();
        syncInspector();
        render();
      }
      return;
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      deleteSelected();
      return;
    }
    if (e.key === 'Escape') {
      state.selectedIds = [];
      setTool('select');
      syncInspector();
      render();
      return;
    }

    // Arrow key nudging
    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key) && state.selectedIds.length > 0) {
      e.preventDefault();
      // User-defined step (e.g. 10px, .25mm); Shift moves 10x the step
      const step = (getNudgePx() ?? 1) * (e.shiftKey ? 10 : 1);
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      // Keep sub-pixel precision for physical steps, trimming float drift
      const r = v => Math.round(v * 10000) / 10000;
      for (const s of getSelectedShapes()) {
        s.x = r(s.x + dx);
        s.y = r(s.y + dy);
        if (s.type === 'line' || s.type === 'arrow') {
          s.x2 = r(s.x2 + dx);
          s.y2 = r(s.y2 + dy);
        }
      }
      pushHistory();
      syncGeometryInputs();
      render();
      return;
    }

    // Single-key tool shortcuts
    const toolMap = {
      v: 'select',
      s: 'square',
      r: 'rect',
      c: 'circle',
      o: 'ellipse',
      t: 'triangle',
      l: 'line',
      a: 'arrow',
      x: 'text',
    };
    if (!mod && toolMap[key]) {
      setTool(toolMap[key]);
      return;
    }
    if (!mod && key === 'g') {
      state.showGrid = !state.showGrid;
      syncCanvasSizeUI();
      render();
      return;
    }
    if (!mod && key === 'd') {
      state.cad.showDims = !state.cad.showDims;
      saveToStorage();
      syncCadUI();
      render();
    }
  });

  window.addEventListener('resize', () => {
    resizeCanvasElement();
    render();
  });
}

// ---------------- Boot ----------------

function init() {
  loadFromStorage();
  bindEvents();
  syncCanvasSizeUI();
  syncCadUI();
  setTool('select');
  syncInspector();
  fitCanvasToView();
  pushHistory();
}

init();
