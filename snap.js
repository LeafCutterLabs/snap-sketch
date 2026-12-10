// Smart Snapping Engine: Grid snap, edge/center alignment guides, AND shape size matching!

const SMART_THRESHOLD = 7;

export function snapToGrid(value, gridSize) {
  return Math.round(value / gridSize) * gridSize;
}

export function getShapeBounds(s) {
  if (s.type === 'line' || s.type === 'arrow') {
    const x1 = Math.min(s.x, s.x2);
    const y1 = Math.min(s.y, s.y2);
    const x2 = Math.max(s.x, s.x2);
    const y2 = Math.max(s.y, s.y2);
    return {
      x: x1,
      y: y1,
      w: Math.max(1, x2 - x1),
      h: Math.max(1, y2 - y1),
      objW: Math.max(1, x2 - x1),
      objH: Math.max(1, y2 - y1),
      cx: (x1 + x2) / 2,
      cy: (y1 + y2) / 2,
      right: x2,
      bottom: y2,
    };
  }
  const cx = s.x + s.w / 2;
  const cy = s.y + s.h / 2;
  const rot = s.rotation || 0;
  if (!rot) {
    return {
      x: s.x,
      y: s.y,
      w: s.w,
      h: s.h,
      objW: s.w,
      objH: s.h,
      cx,
      cy,
      right: s.x + s.w,
      bottom: s.y + s.h,
    };
  }
  const rad = (rot * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const bw = s.w * cos + s.h * sin;
  const bh = s.w * sin + s.h * cos;
  return {
    x: cx - bw / 2,
    y: cy - bh / 2,
    w: bw,
    h: bh,
    objW: s.w,
    objH: s.h,
    cx,
    cy,
    right: cx + bw / 2,
    bottom: cy + bh / 2,
  };
}

/**
 * Snap a moving bounding box against other shapes, canvas edges/center, and grid.
 */
export function snapMoveRect(rect, otherShapes, canvasSize, opts) {
  const guides = [];
  let { x, y } = rect;
  const { w, h } = rect;

  if (opts.bypass) {
    return { x, y, guides, label: '' };
  }

  let snappedX = false;
  let snappedY = false;

  if (opts.smartSnap) {
    const xTargets = [0, canvasSize.w / 2, canvasSize.w];
    const yTargets = [0, canvasSize.h / 2, canvasSize.h];

    for (const s of otherShapes) {
      const b = getShapeBounds(s);
      xTargets.push(b.x, b.cx, b.right);
      yTargets.push(b.y, b.cy, b.bottom);
    }

    const myXPoints = [
      { val: x, offset: 0 },
      { val: x + w / 2, offset: -w / 2 },
      { val: x + w, offset: -w },
    ];
    let bestDx = SMART_THRESHOLD + 1;
    let bestXLine = null;
    let bestXVal = x;

    for (const mp of myXPoints) {
      for (const tx of xTargets) {
        const d = Math.abs(mp.val - tx);
        if (d < bestDx) {
          bestDx = d;
          bestXLine = tx;
          bestXVal = tx + mp.offset;
        }
      }
    }
    if (bestXLine !== null) {
      x = bestXVal;
      snappedX = true;
      guides.push({ type: 'v', pos: bestXLine });
    }

    const myYPoints = [
      { val: y, offset: 0 },
      { val: y + h / 2, offset: -h / 2 },
      { val: y + h, offset: -h },
    ];
    let bestDy = SMART_THRESHOLD + 1;
    let bestYLine = null;
    let bestYVal = y;

    for (const mp of myYPoints) {
      for (const ty of yTargets) {
        const d = Math.abs(mp.val - ty);
        if (d < bestDy) {
          bestDy = d;
          bestYLine = ty;
          bestYVal = ty + mp.offset;
        }
      }
    }
    if (bestYLine !== null) {
      y = bestYVal;
      snappedY = true;
      guides.push({ type: 'h', pos: bestYLine });
    }
  }

  if (opts.gridSnap) {
    if (!snappedX) x = snapToGrid(x, opts.gridSize);
    if (!snappedY) y = snapToGrid(y, opts.gridSize);
  }

  const label = guides.length > 0 ? 'Aligned' : (opts.gridSnap ? `Grid ${opts.gridSize}px` : '');
  return { x: Math.round(x), y: Math.round(y), guides, label };
}

/**
 * Snap dimensions & edges while drawing or resizing a shape.
 * Supports matching width/height of ANY existing shape on the canvas
 * (e.g., draw a circle and snap it to the exact size of an existing square, or drag past it!).
 */
export function snapDimensionAndEdge({
  x,
  y,
  w,
  h,
  anchorX, // 'left' | 'right'
  anchorY, // 'top' | 'bottom'
  lockSquare,
  otherShapes,
  canvasSize,
  opts,
}) {
  const guides = [];
  const sizeMatches = [];
  let label = '';

  if (opts.bypass) {
    return { x, y, w, h, guides, sizeMatches, label };
  }

  let matchedW = false;
  let matchedH = false;

  if (opts.smartSnap && otherShapes.length > 0) {
    // 1. Check dimension matching against existing shapes!
    let bestDw = SMART_THRESHOLD + 1;
    let bestMatchW = null;
    let bestDh = SMART_THRESHOLD + 1;
    let bestMatchH = null;

    for (const s of otherShapes) {
      const b = getShapeBounds(s);
      const refW = b.objW ?? b.w;
      const refH = b.objH ?? b.h;
      if (refW >= 8) {
        const dw = Math.abs(w - refW);
        if (dw < bestDw) {
          bestDw = dw;
          bestMatchW = { val: refW, ref: b };
        }
      }
      if (refH >= 8) {
        const dh = Math.abs(h - refH);
        if (dh < bestDh) {
          bestDh = dh;
          bestMatchH = { val: refH, ref: b };
        }
      }
      // For locked 1:1 shapes (square/circle), also allow matching width to another shape's height or vice versa
      if (lockSquare && refH >= 8) {
        const dwFromH = Math.abs(w - refH);
        if (dwFromH < bestDw) {
          bestDw = dwFromH;
          bestMatchW = { val: refH, ref: b };
        }
      }
    }

    if (lockSquare) {
      // Pick strongest single size match for 1:1 shape
      const candidate =
        bestMatchW && (!bestMatchH || bestDw <= bestDh)
          ? bestMatchW
          : bestMatchH;
      if (candidate) {
        const targetSize = candidate.val;
        if (anchorX === 'right') x = x + w - targetSize;
        if (anchorY === 'bottom') y = y + h - targetSize;
        w = targetSize;
        h = targetSize;
        matchedW = true;
        matchedH = true;
        sizeMatches.push({ axis: 'both', ref: candidate.ref, value: Math.round(targetSize) });
        label = `Matched size ${Math.round(targetSize)}×${Math.round(targetSize)}`;
      }
    } else {
      if (bestMatchW) {
        if (anchorX === 'right') x = x + w - bestMatchW.val;
        w = bestMatchW.val;
        matchedW = true;
        sizeMatches.push({ axis: 'w', ref: bestMatchW.ref, value: Math.round(bestMatchW.val) });
      }
      if (bestMatchH) {
        if (anchorY === 'bottom') y = y + h - bestMatchH.val;
        h = bestMatchH.val;
        matchedH = true;
        sizeMatches.push({ axis: 'h', ref: bestMatchH.ref, value: Math.round(bestMatchH.val) });
      }
      if (matchedW && matchedH) label = `Matched ${Math.round(w)}×${Math.round(h)}`;
      else if (matchedW) label = `Matched width ${Math.round(w)}px`;
      else if (matchedH) label = `Matched height ${Math.round(h)}px`;
    }

    // 2. Also snap the moving edges against other shapes' edges & canvas bounds (if not already size-matched)
    const xTargets = [0, canvasSize.w / 2, canvasSize.w];
    const yTargets = [0, canvasSize.h / 2, canvasSize.h];
    for (const s of otherShapes) {
      const b = getShapeBounds(s);
      xTargets.push(b.x, b.cx, b.right);
      yTargets.push(b.y, b.cy, b.bottom);
    }

    if (!matchedW) {
      const edgeX = anchorX === 'left' ? x + w : x;
      let bestDx = SMART_THRESHOLD + 1;
      let hitX = null;
      for (const tx of xTargets) {
        const d = Math.abs(edgeX - tx);
        if (d < bestDx) {
          bestDx = d;
          hitX = tx;
        }
      }
      if (hitX !== null) {
        if (anchorX === 'left') {
          w = Math.max(4, hitX - x);
        } else {
          const right = x + w;
          x = Math.min(right - 4, hitX);
          w = right - x;
        }
        if (lockSquare) {
          if (anchorY === 'bottom') y = y + h - w;
          h = w;
          matchedH = true;
        }
        matchedW = true;
        guides.push({ type: 'v', pos: hitX });
      }
    }

    if (!matchedH) {
      const edgeY = anchorY === 'top' ? y + h : y;
      let bestDy = SMART_THRESHOLD + 1;
      let hitY = null;
      for (const ty of yTargets) {
        const d = Math.abs(edgeY - ty);
        if (d < bestDy) {
          bestDy = d;
          hitY = ty;
        }
      }
      if (hitY !== null) {
        if (anchorY === 'top') {
          h = Math.max(4, hitY - y);
        } else {
          const bottom = y + h;
          y = Math.min(bottom - 4, hitY);
          h = bottom - y;
        }
        if (lockSquare) {
          if (anchorX === 'right') x = x + w - h;
          w = h;
          matchedW = true;
        }
        matchedH = true;
        guides.push({ type: 'h', pos: hitY });
      }
    }
  }

  // 3. Fallback to Grid Snap on edges not snapped by Smart Snap
  if (opts.gridSnap) {
    const gs = opts.gridSize;
    if (lockSquare) {
      if (!matchedW && !matchedH) {
        const size = Math.max(gs, snapToGrid(Math.max(w, h), gs));
        if (anchorX === 'right') x = x + w - size;
        if (anchorY === 'bottom') y = y + h - size;
        w = size;
        h = size;
      }
    } else {
      if (!matchedW) {
        if (anchorX === 'left') {
          const snappedRight = snapToGrid(x + w, gs);
          w = Math.max(gs, snappedRight - x);
        } else {
          const right = x + w;
          const snappedLeft = Math.min(right - gs, snapToGrid(x, gs));
          x = snappedLeft;
          w = right - x;
        }
      }
      if (!matchedH) {
        if (anchorY === 'top') {
          const snappedBottom = snapToGrid(y + h, gs);
          h = Math.max(gs, snappedBottom - y);
        } else {
          const bottom = y + h;
          const snappedTop = Math.min(bottom - gs, snapToGrid(y, gs));
          y = snappedTop;
          h = bottom - y;
        }
      }
    }
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    w: Math.max(4, Math.round(w)),
    h: Math.max(4, Math.round(h)),
    guides,
    sizeMatches,
    label,
  };
}
