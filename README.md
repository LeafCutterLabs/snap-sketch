# SnapSketch

A fast, flat-design web app for sketching layouts with snap-to-grid, smart alignment and shape-size matching, discrete shade stepping, matching color schemes, and one-click PNG copy for instant pasting into chat.

Zero build steps, zero dependencies, zero gradients.

## Features

- **Custom Canvas Sizes** — Presets (`1200×800`, `1280×720`, `1080×1080`, `800×1000`, `1600×900`, `390×844`) plus custom `W × H` dimensions and flat canvas backgrounds (white, warm paper, dark slate, transparent).
- **CAD Scale, Units & Exact Dimensions** — Set your drawing scale (default `20 px = 1 mm`, or any custom `px = 1 mm` factor + quick presets) and switch live between `mm`, `cm`, `in`, and `px`. Drop exact-dimension shapes from the **Place Exact** bar (e.g., `20mm × 10mm` or `400px × 200px`), or type mixed units (and simple math like `20mm + 5mm`) directly into `X` / `Y` / `W` / `H`. Toggle **Dimensions: On/Off** (`D`) to show or hide crisp flat dimension callouts (`Ø` for circles, width/height ticks, length for lines, and angle tags) and a bottom-right scale bar on both canvas and PNG/SVG exports.
- **Arrow-Key Nudge Step** — Set how far the arrow keys move selected shapes in the **Nudge** field using any unit (e.g. `10px`, `.25mm`, `0.1in`; a bare number uses the active unit). `Shift+Arrow` moves 10× the step. The step follows the CAD scale and is remembered between sessions.
- **Rotation & Standard Angle Snapping** — Drag the circular top handle on any selected shape to rotate smoothly with configurable angle snapping (default `15°` hitting `0°`, `15°`, `30°`, `45°`, `60°`, `75°`, `90°`…, or choose `30°`, `45°`, `5°`, or `Free`; hold `Alt` to rotate freely anytime). Type any exact angle (e.g., `22.5°` or `-30`) in the **Rotation** field, step with `↶ −15°` / `↷ +15°`, click quick standard angle pills (`0°`–`90°`), or hold `Shift` while drawing/adjusting lines and arrows to snap their angle too.
- **Group & Ungroup** — Select 2+ shapes (`Shift+click` or drag a marquee box) and click **Group** (`Ctrl+G`) to combine them into a single movable, alignable, and rigidly rotatable unit (with its own dashed group frame and rotate handle). Click **Ungroup** (`Ctrl+Shift+G`) anytime to separate them back into individual objects. Duplicating or copying a group creates an independent copy.
- **Layers (Hide, Overlay & Lock)** — Add solid layers (`+ Layer`) or translucent overlay layers (`+ Overlay`), hide/show any layer with one click, toggle overlay translucency (`40%` ↔ `100%`) or fine-tune opacity (`10–100%`), lock guide layers while still snapping to them, reorder layers (`↑ Up` / `↓ Down`), double-click to rename, and move selected shapes between layers (`Send Sel`). Hidden layers are automatically excluded from PNG/SVG exports.
- **Simple Flat Shapes** — Square (`S`), Rectangle (`R`), Circle (`C`), Oval (`O`), Triangle (`T`), Line (`L`), Arrow (`A`), and Text Label (`X`). Double-click any shape to add an inline label.
- **Smart Snapping & Size Matching** —
  - Toggleable grid & snap-to-grid (`10–40px`).
  - Smart edge & center alignment guides against other shapes and the canvas.
  - **Dimension snapping**: drawing or resizing a shape snaps to match any existing shape's width or height (e.g., draw a circle and snap it to the exact size of an existing square, or drag past it to go bigger).
  - Hold `Alt` anytime to move/resize freely.
- **Flat Color System** —
  - Independent **Fill** and **Stroke** toggles, colors, stroke width, dashed outline, and corner radius.
  - Quick style modes: **Filled**, **Outline**, or **Both** (lighter fill + darker outline).
  - **`+ Light` / `− Dark` Shade Stepper** + clickable 9-step discrete flat shade ramp.
  - **Matching Color Schemes** (Complementary, Analogous, Triadic, Split-Complementary, Monochrome) generated from your active color, plus an automatic **In Use on Canvas** palette.
- **Instant Export** — **Copy PNG** straight to your clipboard (`2x` crisp resolution, grid automatically hidden), **Download PNG**, or **Export SVG**.

## Run Locally

Open `index.html` through any local static server (required for ES modules), for example:

```bash
npx serve .
```

Or publish directly via GitHub Pages from the `main` branch root.
