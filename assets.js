/*
 * PyWebLib Asset studio: draw a small sprite out of shapes and publish it to the
 * `assets` table. A game then uses it with game.sprite(id, asset=True). The SVG
 * is composed here from a fixed set of shapes (rect / circle / ellipse / line /
 * triangle), so there is no author-supplied markup to sanitise.
 */
(function () {
  "use strict";

  const PWL = window.PWL || {};
  const sb = PWL.supabase;

  const studio = document.getElementById("asset-studio");
  const notice = document.getElementById("asset-notice");
  if (!studio) return;
  if (!PWL.configured || !sb) {
    if (notice) notice.hidden = false;
    studio.style.opacity = "0.5";
  }

  const stage = document.getElementById("asset-stage");
  const colorInput = document.getElementById("asset-color");
  const lineWidthInput = document.getElementById("asset-line-width");
  const swatchWrap = document.getElementById("asset-swatches");
  const recentWrap = document.getElementById("asset-recent");
  const recentRow = document.getElementById("asset-recent-row");
  const nameInput = document.getElementById("asset-name");
  const publishBtn = document.getElementById("asset-publish");
  const msg = document.getElementById("asset-msg");
  const mineEl = document.getElementById("asset-mine");
  const allEl = document.getElementById("asset-all");
  const previews = ["asset-prev-a", "asset-prev-b", "asset-prev-c"].map(function (id) { return document.getElementById(id); });

  // Community assets are fetched once and paged in the browser: flipping a page
  // only hides and shows tiles that are already built, so nothing is re-queried
  // and no sprite is re-rendered (no flicker, no reload).
  // Matches the assets.svg CHECK in supabase-schema.sql. An asset is limited by
  // how much SVG TEXT it is, never by how many shapes. Roomy enough for a
  // detailed imported drawing; the ceiling exists because every asset is fetched
  // and cached per viewer, so a huge one costs everybody who plays with it.
  const MAX_ASSET_CHARS = 40000;
  // A little under the cap, so the wrapper markup we add can never tip a
  // just-fits import over the database's limit.
  const MAX_IMPORT_CHARS = MAX_ASSET_CHARS - 500;

  // Community assets are paged on the server, so every asset ever published can
  // be reached, not just the newest few. A search narrows it by name, #number
  // or maker.
  const ASSETS_PER_PAGE = 20;
  let assetPage = 0;
  let assetTotal = 0;
  let assetPager = null;
  let assetSearch = "";
  let assetSort = "top";  // "top" = most upvoted first, "new" = newest first
  let assetLoadId = 0;    // only the newest request may draw, so typing fast can't show stale results
  let votesOn = null;     // null until we know; false when the asset-votes migration hasn't run
  let votedAssets = new Set();   // ids the signed-in person has upvoted

  function assetPageCount() { return Math.max(1, Math.ceil(assetTotal / ASSETS_PER_PAGE)); }

  function showAssetPage(n) {
    assetPage = Math.max(0, Math.min(assetPageCount() - 1, n));
    loadCommunityAssets();
  }

  function renderAssetPager() {
    if (!allEl) return;
    if (!assetPager) {
      assetPager = document.createElement("nav");
      assetPager.className = "cc-pager";
      assetPager.setAttribute("aria-label", "Community asset pages");
      allEl.parentNode.insertBefore(assetPager, allEl.nextSibling);
    }
    if (assetTotal <= ASSETS_PER_PAGE) {   // one page: no pager at all
      assetPager.hidden = true;
      assetPager.innerHTML = "";
      return;
    }
    const pages = assetPageCount();
    assetPager.hidden = false;
    assetPager.innerHTML =
      '<button type="button" class="cc-page-btn" data-page="prev"' + (assetPage === 0 ? " disabled" : "") + ">Previous</button>" +
      '<span class="cc-page-info">Page ' + (assetPage + 1) + " of " + pages +
        " &middot; " + assetTotal + " assets</span>" +
      '<button type="button" class="cc-page-btn" data-page="next"' + (assetPage >= pages - 1 ? " disabled" : "") + ">Next</button>";
    assetPager.querySelector('[data-page="prev"]').addEventListener("click", function () { showAssetPage(assetPage - 1); });
    assetPager.querySelector('[data-page="next"]').addEventListener("click", function () { showAssetPage(assetPage + 1); });
  }

  // Characters that would break a PostgREST or() filter are dropped.
  function cleanAssetSearch(t) {
    return String(t).replace(/[,()"\\*%]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  }

  async function loadCommunityAssets() {
    if (!allEl || !sb) return;
    const myLoad = ++assetLoadId;
    const from = assetPage * ASSETS_PER_PAGE;
    // Every card says who made it (and links to them), so the maker always
    // comes along. vote_count and remix_of only exist once
    // supabase-migration-asset-votes.sql has run: until then, ask without them.
    const COLS = "id,name,svg,author_id,profiles!author_id(display_name)";
    const build = function (withVotes) {
      let q = sb.from("assets")
        .select(COLS + (withVotes ? ",vote_count,remix_of" : ""), { count: "exact" });
      // Most upvoted first needs vote_count; without it, newest is the only order.
      if (withVotes && assetSort === "top") q = q.order("vote_count", { ascending: false });
      return q.order("created_at", { ascending: false })
        .range(from, from + ASSETS_PER_PAGE - 1);
    };
    let assetOr = null;
    const withOr = function (q) { return assetOr ? q.or(assetOr) : q; };
    if (assetSearch) {
      // "#185" or "185" finds that asset; any word matches names and makers.
      const num = /^#?(\d{1,9})$/.exec(assetSearch);
      const ors = ["name.ilike.*" + assetSearch + "*"];
      if (num) ors.push("id.eq." + num[1]);
      const people = await sb.from("profiles").select("id").ilike("display_name", "%" + assetSearch + "%").limit(50);
      if (myLoad !== assetLoadId) return;
      const ids = (people.data || []).map(function (p) { return p.id; });
      if (ids.length) ors.push("author_id.in.(" + ids.join(",") + ")");
      assetOr = ors.join(",");
    }
    // Decided per request: start-up fires several loads at once, and a sibling
    // finding out first must not stop this one retrying its own failure.
    let asked = votesOn !== false;
    let r = await withOr(build(asked));
    if (r.error && asked && /vote_count|remix_of/i.test(r.error.message || "")) {
      votesOn = false; asked = false;
      r = await withOr(build(false));
    }
    if (myLoad !== assetLoadId) return;
    if (!r.error && r.data && r.data.length && asked) {
      votesOn = true;
      await markVoted(r.data);
      if (myLoad !== assetLoadId) return;
    }
    allEl.innerHTML = "";
    assetTotal = (!r.error && r.count) || 0;
    if (r.error || !r.data || !r.data.length) {
      allEl.innerHTML = '<p class="community-empty">' + (assetSearch
        ? "No assets match “" + esc(assetSearch) + "”. Try a shorter word, or an asset number."
        : "No community assets yet. Be the first!") + "</p>";
    } else {
      r.data.forEach(function (a) { allEl.appendChild(card(a, false)); });
    }
    renderAssetPager();
    if (!assetSearch) setLibCount("asset-all-count", assetTotal);
  }

  // The search box above the community grid. Typing waits a moment before it
  // asks the server, and Enter searches straight away.
  (function wireAssetSearch() {
    const form = document.getElementById("asset-search");
    if (!form) return;
    const input = form.querySelector("input");
    let timer = null;
    function go() {
      clearTimeout(timer);
      const next = cleanAssetSearch(input.value);
      if (next === assetSearch) return;
      assetSearch = next;
      assetPage = 0;
      loadCommunityAssets();
    }
    input.addEventListener("input", function () { clearTimeout(timer); timer = setTimeout(go, 350); });
    form.addEventListener("submit", function (e) { e.preventDefault(); go(); });
    // Most upvoted or newest first. Changing it starts again from page 1.
    const sort = form.querySelector("select");
    if (sort) {
      sort.value = assetSort;
      sort.addEventListener("change", function () {
        assetSort = sort.value === "new" ? "new" : "top";
        assetPage = 0;
        loadCommunityAssets();
      });
    }
  })();

  const PALETTE = ["#4f46e5", "#ef4444", "#f59e0b", "#ffd43b", "#22c55e", "#14b8a6",
                   "#3b82f6", "#a855f7", "#ec4899", "#78350f", "#ffffff", "#111827"];

  // ---- editor state ----
  let shapes = [];        // array of shape objects, drawn in order (last on top)
  let selected = -1;      // the PRIMARY selection: the resize handles and the line
                          // slider follow this one. -1 when nothing is selected.
  let picked = [];        // EVERY selected index. These move, recolour and delete
                          // together; `selected` is always the last of them.
  let tool = "select";
  let color = "#4f46e5";
  let lineWidth = 4;      // thickness for the line tool + the selected line
  let showFrame = true;   // draw the box the artwork actually fills
  const history = [];     // JSON snapshots for undo
  let editingId = null;   // the asset id we're updating, or null for a new one
  let remixOf = null;     // the asset this drawing was copied from, saved with a new publish
  let pathPts = [];        // vertices of the path currently being drawn
  let importedSvg = null;  // an uploaded SVG, published as-is (not shape-based)
  let recent = [];
  try { recent = JSON.parse(localStorage.getItem("pwl-asset-recent") || "[]"); } catch (e) {}

  // ---- pixel mode state ----
  // Pixel art is a grid of cells, not a list of shapes: painting a sprite one
  // square at a time as separate rectangles was the tedious part. Only one of
  // `shapes` / `px` holds the drawing at a time, decided by `mode`.
  const PIXEL_SIZES = [8, 16, 32];
  let mode = "shapes";    // "shapes" or "pixels"
  let ptool = "pencil";   // pencil | eraser | fill | eyedrop | pan
  let px = { n: 16, cells: blankCells(16) };   // cells[y * n + x] = "#rrggbb" or ""
  let pstroke = null;     // { val, last, changed, histLen } while painting a stroke
  let hoverCell = null;   // the cell under the pointer, outlined so you can aim
  function blankCells(n) { return new Array(n * n).fill(""); }
  try {
    if (localStorage.getItem("pwl-asset-mode") === "pixels") {
      mode = "pixels";
      // The pixel draft survives a reload: a grid is cheap to keep and a
      // half-painted sprite is exactly the work nobody wants to lose.
      const d = JSON.parse(localStorage.getItem("pwl-asset-pixels") || "null");
      if (d && PIXEL_SIZES.indexOf(d.n) >= 0 && Array.isArray(d.c) && d.c.length === d.n * d.n &&
          d.c.every(function (v) { return v === "" || /^#[0-9a-f]{6}$/i.test(v); })) {
        px = { n: d.n, cells: d.c };
      }
    }
  } catch (e) {}

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function rnd(n) { return Math.round(n * 10) / 10; }
  function clamp(n) { return Math.max(0, Math.min(64, n)); }
  // A snapshot records which MODE it was taken in as well as the drawing, so
  // Undo straight after a mode switch puts you back where you were, in the
  // mode you were in. Shapes stay a bare array (the original format); pixels
  // and an as-is import are tagged objects.
  function snapshot() {
    history.push(mode === "pixels" ? JSON.stringify({ px: px.n, c: px.cells })
      : (importedSvg && !shapes.length) ? JSON.stringify({ imp: importedSvg })
      : JSON.stringify(shapes));
    if (history.length > 60) history.shift();
  }

  // ---- selection -------------------------------------------------------------
  // One place to change what's selected, so `selected` (the primary) can never
  // drift out of step with `picked` (the whole group).
  function setSel(list) {
    picked = [];
    (list || []).forEach(function (i) {
      if (i >= 0 && i < shapes.length && picked.indexOf(i) < 0) picked.push(i);
    });
    selected = picked.length ? picked[picked.length - 1] : -1;
  }
  function toggleSel(i) {
    const at = picked.indexOf(i);
    if (at >= 0) picked.splice(at, 1); else picked.push(i);
    selected = picked.length ? picked[picked.length - 1] : -1;
  }
  function selectAll() { setSel(shapes.map(function (_, i) { return i; })); }

  // ---- zoom / pan ------------------------------------------------------------
  // A view onto the 0..64 drawing: the art never changes, only the slice of it we
  // show. Everything that reads pointer coordinates goes through toStage, so the
  // rest of the editor doesn't need to know the canvas is zoomed.
  const view = { x: 0, y: 0, size: 64 };
  const ZOOM_MIN = 8;     // most zoomed in: an 8-unit window (8x)
  function zoomPct() { return Math.round(64 / view.size * 100); }
  function clampView() {
    view.size = Math.max(ZOOM_MIN, Math.min(64, view.size));
    view.x = Math.max(0, Math.min(64 - view.size, view.x));
    view.y = Math.max(0, Math.min(64 - view.size, view.y));
  }
  function applyView() {
    clampView();
    stage.setAttribute("viewBox", rnd(view.x) + " " + rnd(view.y) + " " + rnd(view.size) + " " + rnd(view.size));
    const lbl = document.getElementById("asset-zoom-label");
    if (lbl) lbl.textContent = zoomPct() + "%";
    const zin = document.getElementById("asset-zoom-in"), zout = document.getElementById("asset-zoom-out");
    if (zin) zin.disabled = view.size <= ZOOM_MIN;
    if (zout) zout.disabled = view.size >= 64;
  }
  // Zoom about a point, so what you were looking at stays put. Defaults to the
  // middle of the current view (what the +/- buttons want).
  function zoomBy(factor, fx, fy) {
    if (fx == null) { fx = view.x + view.size / 2; fy = view.y + view.size / 2; }
    const before = view.size;
    view.size = Math.max(ZOOM_MIN, Math.min(64, view.size / factor));
    const k = view.size / before;
    view.x = fx - (fx - view.x) * k;
    view.y = fy - (fy - view.y) * k;
    applyView();
    render();   // handles are drawn at a constant screen size, so redraw them
  }
  function resetView() { view.x = 0; view.y = 0; view.size = 64; applyView(); render(); }
  // How many art units a screen pixel covers, so handles keep one screen size.
  function viewScale() { return view.size / 64; }

  // ---- shape -> SVG ----
  function shapeSvg(s) {
    if (s.type === "rect")
      return '<rect x="' + rnd(s.x) + '" y="' + rnd(s.y) + '" width="' + rnd(s.w) + '" height="' + rnd(s.h) + '" rx="' + rnd(s.rx || 0) + '" fill="' + s.fill + '"/>';
    if (s.type === "circle")
      return '<circle cx="' + rnd(s.cx) + '" cy="' + rnd(s.cy) + '" r="' + rnd(s.r) + '" fill="' + s.fill + '"/>';
    if (s.type === "ellipse")
      return '<ellipse cx="' + rnd(s.cx) + '" cy="' + rnd(s.cy) + '" rx="' + rnd(s.rx) + '" ry="' + rnd(s.ry) + '" fill="' + s.fill + '"/>';
    if (s.type === "line")
      return '<line x1="' + rnd(s.x1) + '" y1="' + rnd(s.y1) + '" x2="' + rnd(s.x2) + '" y2="' + rnd(s.y2) + '" stroke="' + s.fill + '" stroke-width="' + rnd(s.width || 4) + '" stroke-linecap="round"/>';
    if (s.type === "triangle")
      return '<polygon points="' + rnd(s.x + s.w / 2) + ',' + rnd(s.y) + ' ' + rnd(s.x) + ',' + rnd(s.y + s.h) + ' ' + rnd(s.x + s.w) + ',' + rnd(s.y + s.h) + '" fill="' + s.fill + '"/>';
    if (s.type === "path") {
      // Two kinds of path share one shape, so freehand inherits the bounding
      // box, dragging, stretching and mirroring the polygon tool already has.
      //   s.smooth  curves through the points (the Draw tool)
      //   s.closed  false leaves it open and strokes it instead of filling
      const open = s.closed === false;
      const d = s.smooth ? curveThrough(s.points, !open) : s.points
        .map(function (pt, i) { return (i ? "L" : "M") + rnd(pt[0]) + " " + rnd(pt[1]); }).join(" ");
      const tail = open
        ? '" fill="none" stroke="' + s.fill + '" stroke-width="' + rnd(s.width || 3) +
          '" stroke-linecap="round" stroke-linejoin="round"/>'
        : ' Z" fill="' + s.fill + '"/>';
      return '<path d="' + d + tail;
    }
    if (s.type === "raw")
      // A piece of an imported SVG kept verbatim (curves, strokes, clips and all),
      // positioned/stretched by a matrix wrapper so we never touch its geometry.
      return '<g transform="matrix(' + s.m.map(function (v) { return Math.round(v * 100000) / 100000; }).join(" ") + ')">' + s.markup + '</g>';
    return "";
  }
  // ---- Freehand: raw pointer track -> a few points -> real curves ----------
  // Thinning first, then curving. Ramer-Douglas-Peucker drops any point that
  // already sits on the line between its neighbours, which is most of them: a
  // pointer reports far more positions than a shape needs, and every one kept
  // is jitter faithfully preserved and bytes in the published SVG.
  function simplify(pts, tol) {
    if (pts.length < 3) return pts.slice();
    const keep = new Array(pts.length).fill(false);
    keep[0] = keep[pts.length - 1] = true;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const seg = stack.pop(), a = seg[0], b = seg[1];
      const ax = pts[a][0], ay = pts[a][1];
      const dx = pts[b][0] - ax, dy = pts[b][1] - ay;
      const len = Math.hypot(dx, dy);
      let worst = -1, worstD = tol;
      for (let i = a + 1; i < b; i++) {
        // Perpendicular distance to the chord, or to the endpoint if the chord
        // has no length (a stroke that came back on itself).
        const px = pts[i][0] - ax, py = pts[i][1] - ay;
        const d = len ? Math.abs(px * dy - py * dx) / len : Math.hypot(px, py);
        if (d > worstD) { worstD = d; worst = i; }
      }
      if (worst >= 0) { keep[worst] = true; stack.push([a, worst], [worst, b]); }
    }
    return pts.filter(function (_, i) { return keep[i]; });
  }

  // Catmull-Rom through the kept points, written out as the cubic Beziers SVG
  // actually speaks. For a segment p1->p2 the control points are a sixth of the
  // way along each neighbour's span, which is the standard uniform conversion
  // and passes exactly through every point rather than near them.
  function curveThrough(pts, closed) {
    if (pts.length < 3) {
      return pts.map(function (p, i) { return (i ? "L" : "M") + rnd(p[0]) + " " + rnd(p[1]); }).join(" ");
    }
    const n = pts.length;
    const at = function (i) {
      if (closed) return pts[(i + n) % n];
      return pts[Math.max(0, Math.min(n - 1, i))];
    };
    let d = "M" + rnd(pts[0][0]) + " " + rnd(pts[0][1]);
    const last = closed ? n : n - 1;
    for (let i = 0; i < last; i++) {
      const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
      d += " C" + rnd(p1[0] + (p2[0] - p0[0]) / 6) + " " + rnd(p1[1] + (p2[1] - p0[1]) / 6) +
           " " + rnd(p2[0] - (p3[0] - p1[0]) / 6) + " " + rnd(p2[1] - (p3[1] - p1[1]) / 6) +
           " " + rnd(p2[0]) + " " + rnd(p2[1]);
    }
    return d;
  }

  function toSvg(list) {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' + (list || shapes).map(shapeSvg).join("") + "</svg>";
  }
  function dataUri(svg) { return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg); }

  function bbox(s) {
    if (s.type === "rect" || s.type === "triangle") return { x: s.x, y: s.y, w: s.w, h: s.h };
    if (s.type === "circle") return { x: s.cx - s.r, y: s.cy - s.r, w: s.r * 2, h: s.r * 2 };
    if (s.type === "ellipse") return { x: s.cx - s.rx, y: s.cy - s.ry, w: s.rx * 2, h: s.ry * 2 };
    if (s.type === "line") return { x: Math.min(s.x1, s.x2) - 3, y: Math.min(s.y1, s.y2) - 3, w: Math.abs(s.x2 - s.x1) + 6, h: Math.abs(s.y2 - s.y1) + 6 };
    if (s.type === "path") {
      const xs = s.points.map(function (p) { return p[0]; }), ys = s.points.map(function (p) { return p[1]; });
      const x = Math.min.apply(null, xs), y = Math.min.apply(null, ys);
      // An open path is STROKED, so half the pen hangs outside the points on
      // every side. Without that the selection box cuts through the drawing.
      const pad = s.closed === false ? (s.width || 3) / 2 : 0;
      return { x: x - pad, y: y - pad,
               w: Math.max.apply(null, xs) - x + pad * 2,
               h: Math.max.apply(null, ys) - y + pad * 2 };
    }
    if (s.type === "raw") {
      // Axis-aligned bounds of the base box pushed through the piece's matrix.
      const m = s.m, xs = [], ys = [];
      [[s.bx, s.by], [s.bx + s.bw, s.by], [s.bx, s.by + s.bh], [s.bx + s.bw, s.by + s.bh]].forEach(function (p) {
        xs.push(m[0] * p[0] + m[2] * p[1] + m[4]); ys.push(m[1] * p[0] + m[3] * p[1] + m[5]);
      });
      const x = Math.min.apply(null, xs), y = Math.min.apply(null, ys);
      return { x: x, y: y, w: Math.max.apply(null, xs) - x, h: Math.max.apply(null, ys) - y };
    }
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  function hit(s, px, py) {
    const b = bbox(s);
    return px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
  }
  function moveShape(s, dx, dy) {
    if (s.type === "rect" || s.type === "triangle") { s.x += dx; s.y += dy; }
    else if (s.type === "circle" || s.type === "ellipse") { s.cx += dx; s.cy += dy; }
    else if (s.type === "line") { s.x1 += dx; s.y1 += dy; s.x2 += dx; s.y2 += dy; }
    else if (s.type === "path") { s.points = s.points.map(function (p) { return [p[0] + dx, p[1] + dy]; }); }
    else if (s.type === "raw") { s.m[4] += dx; s.m[5] += dy; }
  }
  // Remap a shape from one bounding box to another (used by the resize handles),
  // so you can stretch anything in any direction, great for remixing.
  function scaleShape(s, ox, oy, ow, oh, nx, ny, nw, nh) {
    const fx = ow ? nw / ow : 1, fy = oh ? nh / oh : 1;
    const mx = function (x) { return nx + (x - ox) * fx; };
    const my = function (y) { return ny + (y - oy) * fy; };
    if (s.type === "rect" || s.type === "triangle") { s.x = mx(s.x); s.y = my(s.y); s.w *= fx; s.h *= fy; }
    else if (s.type === "ellipse") { s.cx = mx(s.cx); s.cy = my(s.cy); s.rx *= fx; s.ry *= fy; }
    else if (s.type === "circle") { s.cx = mx(s.cx); s.cy = my(s.cy); s.r *= (fx + fy) / 2; }
    else if (s.type === "line") { s.x1 = mx(s.x1); s.y1 = my(s.y1); s.x2 = mx(s.x2); s.y2 = my(s.y2); }
    else if (s.type === "path") { s.points = s.points.map(function (p) { return [mx(p[0]), my(p[1])]; }); }
    else if (s.type === "raw") {
      // Compose the bbox remap (a plain scale+translate in canvas space) onto the
      // piece's matrix, so its curves stretch as one without editing the path data.
      const A = { a: fx, b: 0, c: 0, d: fy, e: nx - ox * fx, f: ny - oy * fy };
      const o = { a: s.m[0], b: s.m[1], c: s.m[2], d: s.m[3], e: s.m[4], f: s.m[5] };
      const r = matMul(A, o);
      s.m = [r.a, r.b, r.c, r.d, r.e, r.f];
    }
  }
  const HANDLES = [[0,0],[0.5,0],[1,0],[0,0.5],[1,0.5],[0,1],[0.5,1],[1,1]];
  // The 8 resize handles sit on a frame that hugs the shape from just OUTSIDE it
  // and never shrinks below H_MIN across. So on a tiny shape they frame it instead
  // of piling on top and burying it (the old bug: fixed-size handles on a shrunk
  // shape covered it completely, and their hit-zones swallowed the shape body so
  // you couldn't even grab it to move).
  const H_GAP = 2;    // push handles this far outside the shape box
  const H_MIN = 13;   // smallest frame span, so 8 handles can't crowd a small shape
  function handleFrame(b) {
    return {
      cx: b.x + b.w / 2, cy: b.y + b.h / 2,
      halfW: Math.max(b.w / 2 + H_GAP, H_MIN / 2),
      halfH: Math.max(b.h / 2 + H_GAP, H_MIN / 2)
    };
  }
  // Drawn/hit centre of every handle (clamped onto the canvas), plus the offset
  // from the real box edge it controls, so a drag maps back to that edge cleanly.
  function handleList(b) {
    const f = handleFrame(b);
    return HANDLES.map(function (h) {
      const x = clamp(f.cx + (h[0] - 0.5) * 2 * f.halfW);
      const y = clamp(f.cy + (h[1] - 0.5) * 2 * f.halfH);
      return { hx: h[0], hy: h[1], x: x, y: y, offX: x - (b.x + h[0] * b.w), offY: y - (b.y + h[1] * b.h) };
    });
  }
  function handleAt(px, py) {
    // Handles belong to a single shape: with a group selected you move it, not
    // stretch it.
    if (selected < 0 || picked.length !== 1 || tool !== "select") return null;
    const b = bbox(shapes[selected]);
    const list = handleList(b);
    const tol = 2.6 * viewScale();   // constant grab area on screen at any zoom
    for (let i = 0; i < list.length; i++) {
      const hp = list[i];
      if (Math.abs(px - hp.x) <= tol && Math.abs(py - hp.y) <= tol)
        return { hx: hp.hx, hy: hp.hy, ox: b.x, oy: b.y, ow: b.w, oh: b.h, offX: hp.offX, offY: hp.offY };
    }
    return null;
  }

  // ---- render the canvas + previews ----
  function currentSvg() { return mode === "pixels" ? pixelSvg(px) : (importedSvg || toSvg()); }
  // Is there anything to publish, download or clear, whichever mode we're in?
  function hasArt() {
    return mode === "pixels" ? px.cells.some(Boolean) : !!(shapes.length || importedSvg);
  }
  function render() {
    // Keep the slider in step with the selected line (and adopt its width for new lines).
    if (lineWidthInput && selected >= 0 && shapes[selected] && shapes[selected].type === "line") {
      lineWidth = shapes[selected].width; lineWidthInput.value = lineWidth;
    }
    if (mode === "pixels") {
      stage.innerHTML = pixelStage();
      scheduleDraft();
    } else if (importedSvg) {
      stage.innerHTML = '<image href="' + esc(dataUri(importedSvg)) + '" x="0" y="0" width="64" height="64" preserveAspectRatio="xMidYMid meet"/>';
    } else {
      let svg = shapes.map(shapeSvg).join("");
      // Outline everything in the selection, so a group reads as a group.
      picked.forEach(function (i) {
        if (!shapes[i]) return;
        const b = bbox(shapes[i]);
        svg += '<rect x="' + rnd(b.x) + '" y="' + rnd(b.y) + '" width="' + rnd(b.w) + '" height="' + rnd(b.h) +
               '" fill="none" stroke="#4f46e5" stroke-width="0.8" stroke-dasharray="2 1.5" vector-effect="non-scaling-stroke"/>';
      });
      // Resize handles only make sense for one shape at a time.
      if (picked.length === 1 && shapes[selected] && tool === "select") {
        const hw = 3 * viewScale();   // constant size on screen, whatever the zoom
        svg += handleList(bbox(shapes[selected])).map(function (hp) {
          return '<rect x="' + rnd(hp.x - hw / 2) + '" y="' + rnd(hp.y - hw / 2) + '" width="' + rnd(hw) + '" height="' + rnd(hw) +
                 '" fill="#ffffff" stroke="#4f46e5" stroke-width="0.6" vector-effect="non-scaling-stroke"/>';
        }).join("");
      }
      // The frame: the box your artwork actually fills inside the canvas. A game
      // draws the whole 64x64, but the collision box hugs THIS, so for a long
      // thin sprite (a rocket, a hammer) it shows you the shape that matters.
      if (showFrame && shapes.length) {
        const fb = groupBox(shapes);
        if (fb.w > 0.01 && fb.h > 0.01) {
          svg += '<rect x="' + rnd(fb.x) + '" y="' + rnd(fb.y) + '" width="' + rnd(fb.w) + '" height="' + rnd(fb.h) +
                 '" fill="none" stroke="#d9861f" stroke-width="0.7" stroke-dasharray="1 1.2" vector-effect="non-scaling-stroke" pointer-events="none"/>';
        }
      }
      if (freehand && freehand.pts.length > 1) {
        // The raw track, in the real colour, so what you see under the pointer
        // is what you are about to get. The curve fitting happens on release.
        svg += '<polyline points="' + freehand.pts.map(function (p) { return rnd(p[0]) + "," + rnd(p[1]); }).join(" ") +
               '" fill="none" stroke="' + color + '" stroke-width="' + rnd(lineWidth) +
               '" stroke-linecap="round" stroke-linejoin="round" opacity="0.75"/>';
      }
      if (pathPts.length) {   // the path being drawn: open line + dots
        svg += '<polyline points="' + pathPts.map(function (p) { return rnd(p[0]) + "," + rnd(p[1]); }).join(" ") +
               '" fill="none" stroke="#4f46e5" stroke-width="0.8" vector-effect="non-scaling-stroke"/>';
        svg += pathPts.map(function (p, i) { return '<circle cx="' + rnd(p[0]) + '" cy="' + rnd(p[1]) + '" r="' + (i === 0 ? 1.8 : 1.1) + '" fill="' + (i === 0 ? "#ef4444" : "#4f46e5") + '"/>'; }).join("");
      }
      stage.innerHTML = svg;
    }
    const uri = dataUri(currentSvg());
    previews.forEach(function (img) { if (img) img.src = uri; });
    renderFrameInfo();
    reflectImport();
  }

  // ---- pointer coordinates in the 0..64 canvas space ----
  function toStage(e) {
    const r = stage.getBoundingClientRect();
    // Through the current view, so this keeps working when zoomed in.
    return {
      x: clamp(view.x + (e.clientX - r.left) / r.width * view.size),
      y: clamp(view.y + (e.clientY - r.top) / r.height * view.size)
    };
  }

  let drawing = null;   // { startX, startY, shape } while drawing
  let freehand = null;  // { pts, clientX, clientY } while the Draw tool is down
  let dragging = null;  // { lastX, lastY } while moving a selection
  let resizing = null;  // { h, orig } while dragging a resize handle
  let panning = null;   // { sx, sy, vx, vy } while dragging the view around

  stage.addEventListener("pointerdown", function (e) {
    if (mode === "pixels") { pixelDown(e); return; }   // right-click erases there, so first
    if (e.button === 2) return;   // right-click opens the context menu, not drawing
    e.preventDefault();
    try { stage.setPointerCapture(e.pointerId); } catch (err) {}
    if (tool === "pan") {   // drag the view around; works on imports too
      panning = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
      return;
    }
    if (tool === "eyedrop") { sampleColorAt(toStage(e)); return; }   // pick, works on imports too
    if (importedSvg) return;   // an imported SVG is published as-is, not edited
    const p = toStage(e);
    if (tool === "path") {
      // Click to drop points; click the first (red) dot, or press Enter, to finish.
      if (pathPts.length >= 3 && Math.hypot(p.x - pathPts[0][0], p.y - pathPts[0][1]) < 4) finishPath();
      else { pathPts.push([clamp(p.x), clamp(p.y)]); render(); }
      return;
    }
    if (tool === "draw") {
      // Freehand. Collect the raw track now and turn it into a curve on
      // release, so the drawing keeps up with the pointer.
      // travel accumulates how far the pointer actually went, which is NOT the
      // distance from start to finish: a closed shape ends where it began, so
      // measuring displacement would score every loop as a click and bin it.
      freehand = { pts: [[clamp(p.x), clamp(p.y)]], travel: 0,
                   lastX: e.clientX, lastY: e.clientY };
      try { stage.setPointerCapture(e.pointerId); } catch (err) {}
      return;
    }
    if (tool === "select") {
      const h = handleAt(p.x, p.y);   // grabbed a resize handle?
      if (h) { snapshot(); resizing = { h: h, orig: JSON.parse(JSON.stringify(shapes[selected])) }; return; }
      let hitIdx = -1;
      for (let i = shapes.length - 1; i >= 0; i--) { if (hit(shapes[i], p.x, p.y)) { hitIdx = i; break; } }
      // Ctrl (or Cmd, or Shift) adds to the selection instead of replacing it.
      const add = e.ctrlKey || e.metaKey || e.shiftKey;
      if (hitIdx < 0) {
        if (!add) setSel([]);      // a plain click on empty space clears
        render();
        return;
      }
      if (add) toggleSel(hitIdx);
      else if (picked.indexOf(hitIdx) < 0) setSel([hitIdx]);
      // else: it is already in the group, so keep the group and drag it as one
      if (picked.length) { snapshot(); dragging = { lastX: p.x, lastY: p.y }; }
      render();
      return;
    }
    const histLen = history.length;
    snapshot();
    const s = { type: tool, fill: color };
    if (tool === "line") { s.x1 = p.x; s.y1 = p.y; s.x2 = p.x; s.y2 = p.y; s.width = lineWidth; }
    else if (tool === "circle") { s.cx = p.x; s.cy = p.y; s.r = 0; }
    else if (tool === "ellipse") { s.cx = p.x; s.cy = p.y; s.rx = 0; s.ry = 0; }
    else { s.x = p.x; s.y = p.y; s.w = 0; s.h = 0; }
    // Where the pointer went down ON SCREEN, plus the history mark, so pointerup
    // can tell a click from a drag and undo itself cleanly if it was a click.
    drawing = { startX: p.x, startY: p.y, shape: s, histLen: histLen,
                clientX: e.clientX, clientY: e.clientY };
    shapes.push(s);
    setSel([shapes.length - 1]);
    render();
  });

  stage.addEventListener("pointermove", function (e) {
    if (mode === "pixels" && !panning) { pixelMove(e); return; }
    if (freehand) {
      const p = toStage(e);
      freehand.travel += Math.hypot(e.clientX - freehand.lastX, e.clientY - freehand.lastY);
      freehand.lastX = e.clientX; freehand.lastY = e.clientY;
      const last = freehand.pts[freehand.pts.length - 1];
      // Drop points the pointer barely moved for: they add nothing to the
      // shape and the thinning pass would only throw them away anyway.
      if (Math.hypot(p.x - last[0], p.y - last[1]) >= 0.25) {
        freehand.pts.push([clamp(p.x), clamp(p.y)]);
        render();
      }
      return;
    }
    if (panning) {
      // Move the view by the drag, in art units, so the art follows the pointer.
      const r = stage.getBoundingClientRect();
      view.x = panning.vx - (e.clientX - panning.sx) / r.width * view.size;
      view.y = panning.vy - (e.clientY - panning.sy) / r.height * view.size;
      applyView();
      return;
    }
    if (!drawing && !dragging && !resizing) return;
    const p = toStage(e);
    if (resizing) {
      // Rebuild the box from the drag, keeping the handle's opposite side fixed.
      // Handles sit outside the box, so subtract their offset to hit the real edge.
      const h = resizing.h;
      const ex = p.x - h.offX, ey = p.y - h.offY;
      let nx = h.ox, ny = h.oy, nw = h.ow, nh = h.oh;
      if (h.hx === 0) { nx = Math.min(ex, h.ox + h.ow - 1); nw = h.ox + h.ow - nx; }
      else if (h.hx === 1) { nw = Math.max(1, ex - h.ox); }
      if (h.hy === 0) { ny = Math.min(ey, h.oy + h.oh - 1); nh = h.oy + h.oh - ny; }
      else if (h.hy === 1) { nh = Math.max(1, ey - h.oy); }
      shapes[selected] = JSON.parse(JSON.stringify(resizing.orig));
      scaleShape(shapes[selected], h.ox, h.oy, h.ow, h.oh, nx, ny, nw, nh);
      render();
      return;
    }
    if (dragging) {
      // Everything in the selection moves together.
      const dx = p.x - dragging.lastX, dy = p.y - dragging.lastY;
      picked.forEach(function (i) { if (shapes[i]) moveShape(shapes[i], dx, dy); });
      dragging.lastX = p.x; dragging.lastY = p.y;
      render();
      return;
    }
    const s = drawing.shape, x0 = drawing.startX, y0 = drawing.startY;
    if (s.type === "line") { s.x2 = p.x; s.y2 = p.y; }
    else if (s.type === "circle") { s.cx = (x0 + p.x) / 2; s.cy = (y0 + p.y) / 2; s.r = Math.max(Math.abs(p.x - x0), Math.abs(p.y - y0)) / 2; }
    else if (s.type === "ellipse") { s.cx = (x0 + p.x) / 2; s.cy = (y0 + p.y) / 2; s.rx = Math.abs(p.x - x0) / 2; s.ry = Math.abs(p.y - y0) / 2; }
    else { s.x = Math.min(x0, p.x); s.y = Math.min(y0, p.y); s.w = Math.abs(p.x - x0); s.h = Math.abs(p.y - y0); }
    render();
  });

  stage.addEventListener("pointerup", function (e) {
    if (pstroke) { pixelUp(e); return; }
    if (freehand) {
      const raw = freehand.pts;
      const moved = freehand.travel;
      freehand = null;
      // Same rule as every other tool: a click is not a drawing.
      if (moved >= CLICK_PX && raw.length >= 3) {
        // Finish where you started (within a few units) and it becomes a filled
        // shape; leave it open and it stays a stroke of the current width.
        const closed = Math.hypot(raw[raw.length - 1][0] - raw[0][0],
                                  raw[raw.length - 1][1] - raw[0][1]) < 4;
        const pts = simplify(raw, 0.35);
        if (pts.length >= (closed ? 3 : 2)) {
          snapshot();
          shapes.push({ type: "path", points: pts, fill: color, smooth: true,
                        closed: closed, width: lineWidth });
          setSel([shapes.length - 1]);
          pushRecent(color);
        }
      }
      render();
      try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
      return;
    }
    if (drawing) {
      const s = drawing.shape;
      // Drag draws. A click does NOT.
      //
      // This used to replace a too-small shape with a default-sized one, and the
      // threshold was measured in art units. That could never work: the canvas is
      // 64 units wide but is drawn hundreds of pixels wide, so one unit is many
      // pixels, and a deliberate small drag came in under the bar and was blown
      // up to a shape several times the size of the one you drew. Retuning the
      // number just moved where it bit.
      //
      // The distance the POINTER moved is what separates a click from a drag, and
      // that is a screen measurement, independent of zoom and canvas size. Under
      // a few pixels is a click: throw the shape away and rewind the undo step it
      // opened, so a stray click leaves no trace instead of dropping art on the
      // canvas. Anything you actually drag, you keep at the size you drew it.
      const moved = Math.hypot(e.clientX - drawing.clientX, e.clientY - drawing.clientY);
      if (moved < CLICK_PX) {
        const at = shapes.indexOf(s);
        if (at >= 0) shapes.splice(at, 1);
        history.length = drawing.histLen;   // it never happened
        setSel([]);
      } else {
        pushRecent(s.fill);
      }
      drawing = null;
      render();
    }
    dragging = null; resizing = null; panning = null;
    try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
  });

  // How far the pointer may travel and still count as a click rather than a
  // drag. Roughly a fingertip's wobble, and the same number a browser uses to
  // decide a click survived a small movement.
  const CLICK_PX = 4;

  // ---- Pixel mode: paint squares on a grid ----------------------------------
  // The grid is the drawing. The SVG it publishes is built from it on demand,
  // so there is one source of truth and nothing to keep in step.

  // "#ABC" -> "#aabbcc", so one colour is one key however it was typed.
  function normHex(c) {
    c = String(c || "").toLowerCase();
    if (/^#[0-9a-f]{3}$/.test(c)) c = "#" + c[1] + c[1] + c[2] + c[2] + c[3] + c[3];
    return /^#[0-9a-f]{6}$/.test(c) ? c : "";
  }
  // And back the other way when writing SVG: every byte counts toward the cap.
  function shortHex(c) {
    return (c[1] === c[2] && c[3] === c[4] && c[5] === c[6]) ? "#" + c[1] + c[3] + c[5] : c;
  }

  // The paths only, one per colour. Each horizontal run of a colour becomes
  // "M{x} {y}h{len}": a STROKED line one unit wide, centred on the row. That is
  // the same square cells as a filled "M3 5h4v1h-4z" but about half the bytes,
  // which is what lets a 32x32 sprite with a different colour in every cell
  // (the worst case) still fit under the 40,000-character limit. The half-unit
  // offset that centres the line on its row lives in the viewBox, once.
  function pixelPaths(p) {
    const n = p.n, byColor = {}, order = [];
    for (let y = 0; y < n; y++) {
      let x = 0;
      while (x < n) {
        const c = p.cells[y * n + x];
        let len = 1;
        while (x + len < n && p.cells[y * n + x + len] === c) len++;
        if (c) {
          if (!byColor[c]) { byColor[c] = []; order.push(c); }
          byColor[c].push("M" + x + " " + y + "h" + len);
        }
        x += len;
      }
    }
    return order.map(function (c) {
      return '<path stroke="' + shortHex(c) + '" d="' + byColor[c].join("") + '"/>';
    }).join("");
  }
  // viewBox in CELL units (a 16 grid is 16 wide), shifted up half a cell so the
  // stroke centred on row y covers exactly y..y+1. crispEdges stops the browser
  // blurring cell edges when the game scales the sprite; fill="none" keeps the
  // zero-area lines from ever painting a fill.
  function pixelSvg(p) {
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 -.5 ' + p.n + " " + p.n +
           '" shape-rendering="crispEdges" fill="none">' + pixelPaths(p) + "</svg>";
  }
  // Read one of OUR pixel SVGs back into a grid, so a published pixel sprite
  // reopens as pixels rather than as a pile of shapes. Anything else -> null.
  function parsePixelSvg(svg) {
    const m = /viewBox="0 -\.5 (\d+) (\d+)"/.exec(svg || "");
    if (!m || m[1] !== m[2] || !/shape-rendering="crispEdges"/.test(svg)) return null;
    const n = parseInt(m[1], 10);
    if (PIXEL_SIZES.indexOf(n) < 0) return null;
    const cells = blankCells(n);
    let count = 0, bad = false;
    svg.replace(/<path stroke="(#[0-9a-fA-F]{3,6})" d="([^"]*)"\/>/g, function (all, col, d) {
      count++;
      const c = normHex(col);
      if (!c) { bad = true; return all; }
      d.replace(/M(\d+) (\d+)h(\d+)/g, function (r, xs, ys, ls) {
        const x = +xs, y = +ys, len = +ls;
        for (let i = 0; i < len; i++) if (x + i < n && y < n) cells[y * n + x + i] = c;
        return r;
      });
      return all;
    });
    // Exactly our markup: the <svg>, the paths, the </svg>, and nothing else.
    if (bad || (svg.match(/</g) || []).length !== count + 2) return null;
    return { n: n, cells: cells };
  }

  // Pixels -> editable rectangles, for the switch back to Shapes mode. Each run
  // is grown downwards while the row below has the identical run, so a solid
  // block becomes ONE rect instead of a stack of strips you'd have to herd.
  function pixelsToShapes(p) {
    const n = p.n, k = 64 / n, used = new Array(n * n).fill(false), out = [];
    for (let y = 0; y < n; y++) {
      let x = 0;
      while (x < n) {
        const c = p.cells[y * n + x];
        if (!c || used[y * n + x]) { x++; continue; }
        let w = 1;
        while (x + w < n && p.cells[y * n + x + w] === c && !used[y * n + x + w]) w++;
        let h = 1;
        grow: while (y + h < n) {
          for (let i = 0; i < w; i++) {
            const j = (y + h) * n + x + i;
            if (p.cells[j] !== c || used[j]) break grow;
          }
          h++;
        }
        for (let yy = y; yy < y + h; yy++) for (let i = 0; i < w; i++) used[yy * n + x + i] = true;
        out.push({ type: "rect", x: x * k, y: y * k, w: w * k, h: h * k, rx: 0, fill: c });
        x += w;
      }
    }
    return out;
  }

  // Any SVG -> an n x n grid, for the switch into Pixels mode. Rasterise it at
  // 8 samples per cell and keep a cell when at least half of it is covered,
  // painted in its commonest SOLID colour, so antialiased edge blends never
  // leak in as near-miss colours. Async because an <img> has to decode.
  function rasterise(svg, n, letterbox, done) {
    const S = 8, R = n * S;
    const img = new Image();
    img.onload = function () {
      try {
        const cv = document.createElement("canvas"); cv.width = R; cv.height = R;
        const c = cv.getContext("2d", { willReadFrequently: true });
        let dx = 0, dy = 0, dw = R, dh = R;
        if (letterbox && img.naturalWidth > 0 && img.naturalHeight > 0) {
          // Same "meet" fit the stage shows an imported SVG with.
          const s = Math.min(R / img.naturalWidth, R / img.naturalHeight);
          dw = img.naturalWidth * s; dh = img.naturalHeight * s;
          dx = (R - dw) / 2; dy = (R - dh) / 2;
        }
        c.drawImage(img, dx, dy, dw, dh);
        const d = c.getImageData(0, 0, R, R).data;
        const hex2 = function (v) { return ("0" + v.toString(16)).slice(-2); };
        const cells = blankCells(n);
        for (let cy = 0; cy < n; cy++) {
          for (let cx = 0; cx < n; cx++) {
            const counts = {};
            let opaque = 0, best = "", bestN = 0, centre = "";
            for (let sy = 0; sy < S; sy++) {
              for (let sx = 0; sx < S; sx++) {
                const i = ((cy * S + sy) * R + cx * S + sx) * 4;
                if (d[i + 3] < 128) continue;
                opaque++;
                const h = "#" + hex2(d[i]) + hex2(d[i + 1]) + hex2(d[i + 2]);
                if (sx === S / 2 && sy === S / 2) centre = h;
                if (d[i + 3] < 250) continue;   // a blended edge, not a real colour
                counts[h] = (counts[h] || 0) + 1;
                if (counts[h] > bestN) { bestN = counts[h]; best = h; }
              }
            }
            if (opaque * 2 >= S * S) cells[cy * n + cx] = best || centre;
          }
        }
        done(cells);
      } catch (err) { done(null); }
    };
    img.onerror = function () { done(null); };
    img.src = dataUri(svg);
  }

  // Change the grid size, keeping the picture: every new cell takes the colour
  // of the old cell under its centre (nearest neighbour, so no blurring).
  function resample(p, n) {
    const cells = blankCells(n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const ox = Math.floor((x + 0.5) * p.n / n), oy = Math.floor((y + 0.5) * p.n / n);
        cells[y * n + x] = p.cells[oy * p.n + ox] || "";
      }
    }
    return { n: n, cells: cells };
  }

  // The stage in pixel mode: the art (drawn exactly as it will publish, scaled
  // from cell units up to the 0..64 stage), a grid you can actually see, and
  // an outline on the cell you're about to paint.
  function pixelStage() {
    const n = px.n, k = 64 / n;
    let svg = '<g transform="scale(' + k + ') translate(0 .5)" shape-rendering="crispEdges" fill="none">' +
              pixelPaths(px) + "</g>";
    let minor = "", major = "";
    for (let i = 1; i < n; i++) {
      const at = rnd(i * k);
      // Every 4th (8 on a 32 grid) line is stronger, so you can count cells
      // and find the middle without squinting.
      const strong = i % (n >= 32 ? 8 : 4) === 0;
      const seg = "M" + at + " 0V64M0 " + at + "H64";
      if (strong) major += seg; else minor += seg;
    }
    svg += '<path d="' + minor + '" stroke="rgba(79,70,229,0.22)" stroke-width="1" vector-effect="non-scaling-stroke" pointer-events="none"/>';
    svg += '<path d="' + major + '" stroke="rgba(79,70,229,0.5)" stroke-width="1" vector-effect="non-scaling-stroke" pointer-events="none"/>';
    if (hoverCell && hoverCell.x >= 0 && hoverCell.y >= 0 && hoverCell.x < n && hoverCell.y < n && ptool !== "pan") {
      svg += '<rect x="' + rnd(hoverCell.x * k) + '" y="' + rnd(hoverCell.y * k) + '" width="' + rnd(k) + '" height="' + rnd(k) +
             '" fill="none" stroke="#111827" stroke-width="1.5" vector-effect="non-scaling-stroke" pointer-events="none"/>';
    }
    return svg;
  }

  // The cell under the pointer, NOT clamped: a fast drag that leaves the canvas
  // still draws a straight line to the edge instead of piling up on it.
  function cellAt(e) {
    const r = stage.getBoundingClientRect();
    const sx = view.x + (e.clientX - r.left) / r.width * view.size;
    const sy = view.y + (e.clientY - r.top) / r.height * view.size;
    return { x: Math.floor(sx / 64 * px.n), y: Math.floor(sy / 64 * px.n) };
  }
  function paintCell(x, y, val) {
    if (x < 0 || y < 0 || x >= px.n || y >= px.n) return false;
    const i = y * px.n + x;
    if (px.cells[i] === val) return false;
    px.cells[i] = val;
    return true;
  }
  // Bresenham from cell a to cell b. Pointer events arrive every few pixels
  // however fast the hand moves, so without this a quick stroke is a dotted line.
  function paintLine(a, b, val) {
    let x = a.x, y = a.y, changed = false;
    const dx = Math.abs(b.x - x), dy = -Math.abs(b.y - y);
    const sx = x < b.x ? 1 : -1, sy = y < b.y ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      if (paintCell(x, y, val)) changed = true;
      if (x === b.x && y === b.y) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x += sx; }
      if (e2 <= dx) { err += dx; y += sy; }
    }
    return changed;
  }
  // 4-way flood fill of the same-colour region (empty counts as a colour, so
  // filling the background works). Diagonals don't leak, which is what pixel
  // artists expect: a one-pixel diagonal outline holds the paint in.
  function floodFill(x, y, val) {
    const n = px.n;
    if (x < 0 || y < 0 || x >= n || y >= n) return false;
    const target = px.cells[y * n + x];
    if (target === val) return false;
    const stack = [y * n + x];
    while (stack.length) {
      const i = stack.pop();
      if (px.cells[i] !== target) continue;
      px.cells[i] = val;
      const cx = i % n, cy = (i - cx) / n;
      if (cx > 0) stack.push(i - 1);
      if (cx < n - 1) stack.push(i + 1);
      if (cy > 0) stack.push(i - n);
      if (cy < n - 1) stack.push(i + n);
    }
    return true;
  }

  function pixelDown(e) {
    e.preventDefault();   // no text selection, no scroll, no long-press menu
    try { stage.setPointerCapture(e.pointerId); } catch (err) {}
    // Right mouse button, or the eraser end of a pen, always rubs out.
    const erase = e.button === 2 || e.button === 5 || ptool === "eraser";
    if (ptool === "pan" && !erase) {
      panning = { sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
      return;
    }
    const c = cellAt(e);
    if (ptool === "eyedrop" && !erase) {
      const v = (c.x >= 0 && c.y >= 0 && c.x < px.n && c.y < px.n) ? px.cells[c.y * px.n + c.x] : "";
      if (!v) { showMsg("That square is empty. Aim at a painted one.", false); return; }
      setColor(v);
      showMsg("Picked " + v, true);
      return;
    }
    const val = erase ? "" : normHex(color);
    if (!erase && !val) { showMsg("Pick a solid colour from the palette first.", false); return; }
    if (ptool === "fill" && !erase) {
      snapshot();
      if (floodFill(c.x, c.y, val)) { pushRecent(val); render(); }
      else history.pop();   // nothing changed, so leave no empty undo step
      return;
    }
    // A whole stroke is ONE undo step: snapshot once here, and rewind it on
    // release if the stroke turned out not to change anything.
    pstroke = { val: val, last: c, changed: false, histLen: history.length };
    snapshot();
    if (paintCell(c.x, c.y, val)) pstroke.changed = true;
    hoverCell = c;
    render();
  }
  function pixelMove(e) {
    const c = cellAt(e);
    if (pstroke) {
      if (c.x === pstroke.last.x && c.y === pstroke.last.y) return;
      if (paintLine(pstroke.last, c, pstroke.val)) pstroke.changed = true;
      pstroke.last = c;
      hoverCell = c;
      render();
      return;
    }
    // Just hovering: only redraw when the outlined cell actually changes.
    if (!hoverCell || hoverCell.x !== c.x || hoverCell.y !== c.y) { hoverCell = c; render(); }
  }
  function pixelUp(e) {
    const s = pstroke;
    pstroke = null;
    if (!s.changed) history.length = s.histLen;   // a no-op stroke leaves no undo step
    else if (s.val) pushRecent(s.val);
    render();
    try { stage.releasePointerCapture(e.pointerId); } catch (err) {}
  }
  // A cancelled touch (the OS took the gesture) still ends the stroke cleanly.
  stage.addEventListener("pointercancel", function (e) {
    if (pstroke) pixelUp(e);
    panning = null;
  });
  stage.addEventListener("pointerleave", function () {
    if (mode === "pixels" && hoverCell && !pstroke) { hoverCell = null; render(); }
  });

  // Save the pixel draft a moment after the last change rather than on every
  // painted cell; a burst of moves becomes one localStorage write.
  let draftTimer = 0;
  function scheduleDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(function () {
      try {
        if (mode === "pixels") localStorage.setItem("pwl-asset-pixels", JSON.stringify({ n: px.n, c: px.cells }));
      } catch (e) {}
    }, 300);
  }

  // ---- the Shapes | Pixels switch ---------------------------------------------
  const modeSwitch = document.getElementById("asset-mode");
  const gridSizeInput = document.getElementById("asset-grid-size");
  // Show a mode: the switch, which controls are visible, the remembered choice.
  // Never converts anything; switchMode does that, then calls this.
  function setMode(m) {
    mode = m;
    pstroke = null; hoverCell = null; freehand = null; drawing = null; pathPts = [];
    studio.classList.toggle("is-pixels", m === "pixels");
    stage.classList.toggle("is-pixels", m === "pixels");
    if (modeSwitch) modeSwitch.setAttribute("aria-checked", m === "pixels" ? "true" : "false");
    if (gridSizeInput) gridSizeInput.value = String(px.n);
    syncPixelTools();
    stage.classList.toggle("is-pan", m === "pixels" ? ptool === "pan" : tool === "pan");
    try { localStorage.setItem("pwl-asset-mode", m); } catch (e) {}
  }
  function syncPixelTools() {
    document.querySelectorAll("[data-ptool]").forEach(function (b) {
      const on = b.getAttribute("data-ptool") === ptool;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  // Switching never silently loses work, and Undo always takes it back.
  //   Pixels -> Shapes: the grid becomes rectangles you can keep editing.
  //   Shapes -> Pixels: asks first, then traces the drawing onto the grid.
  function switchMode(to) {
    if (to === mode) return;
    if (to === "shapes") {
      const had = px.cells.some(Boolean);
      if (had) snapshot();
      shapes = had ? pixelsToShapes(px) : [];
      importedSvg = null; setSel([]);
      setMode("shapes");
      useSelectTool();
      render();
      if (had) showMsg("Your pixels are now " + shapes.length + " rectangle" + (shapes.length === 1 ? "" : "s") +
                       " you can move, stretch and recolour. Undo (Ctrl+Z) puts the pixel grid back.", true);
      return;
    }
    if (!hasArt()) {
      px = { n: px.n, cells: blankCells(px.n) };
      setSel([]);
      setMode("pixels");
      render();
      return;
    }
    const ok = confirm("Switch to Pixels mode?\n\nYour drawing will be traced onto a " + px.n + " x " + px.n +
                       " pixel grid so you can keep painting it.\nUndo (Ctrl+Z) brings your shapes back.\n\nCancel stays in Shapes mode.");
    if (!ok) { setMode("shapes"); return; }   // puts the switch back too
    const n = px.n;
    rasterise(currentSvg(), n, !!importedSvg, function (cells) {
      if (!cells) { showMsg("Couldn't turn that drawing into pixels. It's still here in Shapes mode.", false); setMode("shapes"); return; }
      snapshot();   // still in Shapes mode here, so this saves the shapes
      shapes = []; importedSvg = null; setSel([]);
      px = { n: n, cells: cells };
      setMode("pixels");
      render();
      showMsg("Traced onto a " + n + " x " + n + " grid. Undo (Ctrl+Z) brings your shapes back.", true);
    });
  }
  if (modeSwitch) modeSwitch.addEventListener("click", function () {
    switchMode(mode === "pixels" ? "shapes" : "pixels");
  });
  if (gridSizeInput) gridSizeInput.addEventListener("change", function () {
    const n = parseInt(gridSizeInput.value, 10);
    if (PIXEL_SIZES.indexOf(n) < 0 || n === px.n) return;
    if (px.cells.some(Boolean)) {
      snapshot();
      px = resample(px, n);
      showMsg("Resized to " + n + " x " + n + ". Undo (Ctrl+Z) goes back to the old grid.", true);
    } else {
      px = { n: n, cells: blankCells(n) };
    }
    hoverCell = null;
    render();
  });
  const pixelToolbar = document.getElementById("asset-pixel-toolbar");
  if (pixelToolbar) pixelToolbar.addEventListener("click", function (e) {
    const btn = e.target.closest("[data-ptool]");
    if (!btn) return;
    setPixelTool(btn.getAttribute("data-ptool"));
  });
  function setPixelTool(t) {
    ptool = t;
    syncPixelTools();
    stage.classList.toggle("is-pan", ptool === "pan");
    render();
  }

  function finishPath() {
    if (pathPts.length >= 3) {
      snapshot();
      shapes.push({ type: "path", points: pathPts.slice(), fill: color });
      setSel([shapes.length - 1]);
      pushRecent(color);
    }
    pathPts = [];
    render();
  }

  // ---- tools + colours ----
  document.getElementById("asset-toolbar").addEventListener("click", function (e) {
    const btn = e.target.closest("[data-tool]");
    if (!btn) return;
    tool = btn.getAttribute("data-tool");
    if (pathPts.length) pathPts = [];   // abandon a half-drawn path when switching
    document.querySelectorAll(".asset-tool[data-tool]").forEach(function (b) { b.classList.toggle("is-on", b === btn); });
    stage.classList.toggle("is-pan", tool === "pan");
    // Panning is a view change, so it keeps the selection; drawing tools drop it.
    if (tool !== "select" && tool !== "pan") setSel([]);
    render();
  });
  (function wireZoom() {
    const zin = document.getElementById("asset-zoom-in");
    const zout = document.getElementById("asset-zoom-out");
    const lbl = document.getElementById("asset-zoom-label");
    if (zin) zin.addEventListener("click", function () { zoomBy(1.5); });
    if (zout) zout.addEventListener("click", function () { zoomBy(1 / 1.5); });
    if (lbl) lbl.addEventListener("click", resetView);
    // Ctrl/Cmd + wheel zooms about the pointer, like every other editor.
    stage.addEventListener("wheel", function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const p = toStage(e);
      zoomBy(e.deltaY < 0 ? 1.2 : 1 / 1.2, p.x, p.y);
    }, { passive: false });
    applyView();
  })();

  PALETTE.forEach(function (c) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "asset-swatch"; b.style.background = c; b.title = c;
    b.addEventListener("click", function () { setColor(c); });
    swatchWrap.appendChild(b);
  });
  function renderRecent() {
    if (!recentWrap || !recentRow) return;
    recentRow.hidden = !recent.length;
    recentWrap.innerHTML = "";
    recent.forEach(function (c) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "asset-swatch"; b.style.background = c; b.title = c;
      b.addEventListener("click", function () { setColor(c); });
      recentWrap.appendChild(b);
    });
  }
  function pushRecent(c) {
    if (!c || !/^#[0-9a-f]{3,8}$/i.test(c)) return;
    recent = [c].concat(recent.filter(function (x) { return x !== c; })).slice(0, 12);
    try { localStorage.setItem("pwl-asset-recent", JSON.stringify(recent)); } catch (e) {}
    renderRecent();
  }
  function setColor(c) {
    color = c;
    pushRecent(c);
    if (colorInput) colorInput.value = /^#[0-9a-f]{6}$/i.test(c) ? c : colorInput.value;
    if (picked.length) {
      snapshot();
      picked.forEach(function (i) {            // recolour the whole selection
        const s = shapes[i];
        if (!s) return;
        if (s.type === "raw") recolorRaw(s, c);   // imported piece: colours live in its markup
        else s.fill = c;
      });
      render();
    }
  }
  // An imported (raw) piece keeps its colours inside its own markup, so a colour
  // pick has to repaint every solid fill/stroke there. none/transparent and dropped
  // gradients (url(...)) are left alone, so see-through parts stay see-through.
  function recolorRaw(s, c) {
    if (!s.markup) return;
    s.markup = s.markup.replace(/\b(fill|stroke)\s*=\s*"([^"]*)"/gi, function (m, prop, val) {
      const v = val.trim().toLowerCase();
      if (!v || v === "none" || v === "transparent" || v.indexOf("url(") === 0) return m;
      return prop + '="' + c + '"';
    });
  }
  if (colorInput) colorInput.addEventListener("input", function () { setColor(colorInput.value); });
  if (lineWidthInput) {
    // Snapshot once when the drag starts, then live-update, so undo is one step.
    const anyLinePicked = function () {
      return picked.some(function (i) { return shapes[i] && shapes[i].type === "line"; });
    };
    lineWidthInput.addEventListener("pointerdown", function () { if (anyLinePicked()) snapshot(); });
    lineWidthInput.addEventListener("input", function () {
      lineWidth = parseFloat(lineWidthInput.value) || lineWidth;
      if (!anyLinePicked()) return;
      picked.forEach(function (i) { if (shapes[i] && shapes[i].type === "line") shapes[i].width = lineWidth; });
      render();
    });
  }

  // Eyedropper: rasterise the current drawing and read the pixel under the click,
  // so you can pull an exact colour out of the scene (great for matching imported art).
  function sampleColorAt(p) {
    const R = 300;
    const img = new Image();
    img.onload = function () {
      try {
        const cv = document.createElement("canvas"); cv.width = R; cv.height = R;
        const c = cv.getContext("2d");
        let dx = 0, dy = 0, dw = R, dh = R;
        if (importedSvg && img.naturalWidth > 0 && img.naturalHeight > 0) {
          // Match the stage's letterbox (preserveAspectRatio meet into the 64 box).
          const s = Math.min(R / img.naturalWidth, R / img.naturalHeight);
          dw = img.naturalWidth * s; dh = img.naturalHeight * s;
          dx = (R - dw) / 2; dy = (R - dh) / 2;
        }
        c.drawImage(img, dx, dy, dw, dh);
        const px = Math.max(0, Math.min(R - 1, Math.round(p.x / 64 * R)));
        const py = Math.max(0, Math.min(R - 1, Math.round(p.y / 64 * R)));
        const d = c.getImageData(px, py, 1, 1).data;
        if (d[3] < 8) { showMsg("That spot is empty. Aim at part of the drawing.", false); return; }
        const hex = "#" + [d[0], d[1], d[2]].map(function (n) { return ("0" + n.toString(16)).slice(-2); }).join("");
        setColor(hex);
        showMsg("Picked " + hex, true);
      } catch (err) { showMsg("Couldn't read a colour there.", false); }
    };
    img.onerror = function () { showMsg("Couldn't read a colour there.", false); };
    img.src = dataUri(importedSvg || toSvg(shapes));
  }

  // Import an SVG file: sanitised and published as-is (not turned into shapes).
  const importBtn = document.getElementById("asset-import-btn");
  const importInput = document.getElementById("asset-import");
  if (importBtn && importInput) {
    importBtn.addEventListener("click", function () { importInput.click(); });
    importInput.addEventListener("change", function () {
      const f = importInput.files && importInput.files[0];
      importInput.value = "";
      if (!f) return;
      const rd = new FileReader();
      rd.onload = function () {
        const clean = sanitizeSvg(String(rd.result || ""));
        if (!clean) { showMsg("That file isn't an SVG we can use, or it's over the " + MAX_ASSET_CHARS.toLocaleString() + " character size limit.", false); return; }
        snapshot();   // in Pixels mode this saves the grid, so Undo gets it back
        // An imported SVG is any shape at all, so it lands in Shapes mode. The
        // switch can then trace it onto the pixel grid if that's what you want.
        const fromPixels = mode === "pixels";
        if (fromPixels) setMode("shapes");
        importedSvg = clean; shapes = []; setSel([]); pathPts = []; editingId = null; forgetSource();
        if (!nameInput.value) nameInput.value = (f.name || "sprite").replace(/\.svg$/i, "").slice(0, 40);
        setPublishLabel(); render();
        showMsg((fromPixels ? "Switched to Shapes mode for the import (flip back to Pixels to trace it onto the grid). " : "") +
                'Imported! Publish it as-is, hit "Break into editable shapes" to edit it, or Clear to start over.', true);
      };
      rd.readAsText(f);
    });
  }
  function sanitizeSvg(text) {
    let doc;
    try { doc = new DOMParser().parseFromString(text, "image/svg+xml"); } catch (e) { return null; }
    const svg = doc.querySelector("svg");
    if (!svg || doc.querySelector("parsererror")) return null;
    // Drop anything scriptable, animated, or that loads from the network.
    doc.querySelectorAll("script,foreignObject,a,animate,animateTransform,animateMotion,set,handler").forEach(function (n) { n.remove(); });
    doc.querySelectorAll("*").forEach(function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (at) {
        const nm = at.name.toLowerCase();
        if (nm.indexOf("on") === 0) n.removeAttribute(at.name);
        else if ((nm === "href" || nm === "xlink:href") && !/^\s*#/.test(at.value)) n.removeAttribute(at.name);
        else if (nm === "style" && /url\s*\(|expression|javascript:/i.test(at.value)) n.removeAttribute(at.name);
      });
    });
    if (!svg.getAttribute("viewBox")) {
      const w = parseFloat(svg.getAttribute("width")) || 64, h = parseFloat(svg.getAttribute("height")) || 64;
      svg.setAttribute("viewBox", "0 0 " + w + " " + h);
    }
    svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    const outSvg = new XMLSerializer().serializeToString(svg);
    return outSvg.length <= MAX_IMPORT_CHARS ? outSvg : null;
  }

  function reorder(dir) {
    if (selected < 0) return;
    const j = selected + dir;
    if (j < 0 || j >= shapes.length) return;
    snapshot();
    const s = shapes.splice(selected, 1)[0];
    shapes.splice(j, 0, s);
    setSel([j]); render();
  }
  // ---- the frame readout ------------------------------------------------------
  // Says, in numbers, what the dashed box on the canvas is showing: how much of
  // the 64x64 your art fills, and what shape it is. That ratio is the shape the
  // collision box takes in a game, which is what matters for a long thin sprite.
  function renderFrameInfo() {
    const el = document.getElementById("asset-frame-info");
    if (!el) return;
    if (mode === "pixels") {
      // The SVG size is shown here because it's the number the publish limit
      // is about, and pixel art is where it is easiest to run into.
      const painted = px.cells.filter(Boolean).length;
      el.textContent = px.n + " x " + px.n + " grid - " + painted + " pixel" + (painted === 1 ? "" : "s") +
                       (painted ? " - " + pixelSvg(px).length.toLocaleString() + " chars" : "");
      return;
    }
    if (!shapes.length || importedSvg) { el.textContent = ""; return; }
    const b = groupBox(shapes);
    if (!(b.w > 0.01) || !(b.h > 0.01)) { el.textContent = ""; return; }
    const ratio = b.w / b.h;
    const shape = Math.abs(ratio - 1) < 0.06 ? "square"
      : ratio > 1 ? (Math.round(ratio * 100) / 100) + " : 1 wide"
      : "1 : " + (Math.round((1 / ratio) * 100) / 100) + " tall";
    // The fill percentage is the number to match ACROSS sprites: a sprout at 40%
    // next to a sunflower at 90% will always be that much smaller in a game.
    const fill = Math.round(Math.max(b.w, b.h) / 64 * 100);
    el.textContent = "Art " + Math.round(b.w) + " x " + Math.round(b.h) +
                     " - " + shape + " - fills " + fill + "%";
  }

  // ---- centre on the canvas ---------------------------------------------------
  // Where the art sits on the 64x64 canvas is yours to decide: a closed fist
  // SHOULD be smaller than an open hand, and two animation frames SHOULD share
  // one frame of reference. So instead of cropping the canvas away, this moves
  // the art to the middle of it when you want that, and leaves it alone when you
  // don't. Acts on the selection, or on everything if nothing is selected.
  function centreOn(axis) {
    const idx = picked.length ? picked.slice() : shapes.map(function (_, i) { return i; });
    if (!idx.length) return;
    const box = groupBox(idx.map(function (i) { return shapes[i]; }));
    if (!(box.w >= 0) || !(box.h >= 0)) return;
    const dx = axis === "h" ? (64 - box.w) / 2 - box.x : 0;
    const dy = axis === "v" ? (64 - box.h) / 2 - box.y : 0;
    if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) return;   // already there
    snapshot();
    idx.forEach(function (i) { if (shapes[i]) moveShape(shapes[i], dx, dy); });
    render();
  }
  document.getElementById("asset-centre-h").addEventListener("click", function () { centreOn("h"); });
  document.getElementById("asset-centre-v").addEventListener("click", function () { centreOn("v"); });

  // Grow the drawing until it fills the canvas, keeping its proportions. This is
  // the useful half of "re-framing" without the harm: the art gets bigger so
  // `size` is worth what you expect, but it stays on the same 64x64 canvas as
  // every other sprite, so relative sizes and animation frames still line up,
  // and Ctrl+Z takes it back. Acts on the selection, or on everything.
  const FIT_MARGIN = 2;
  function fitToCanvas() {
    const idx = picked.length ? picked.slice() : shapes.map(function (_, i) { return i; });
    if (!idx.length) return;
    const box = groupBox(idx.map(function (i) { return shapes[i]; }));
    if (!(box.w > 0.01) && !(box.h > 0.01)) return;
    const avail = 64 - FIT_MARGIN * 2;
    const k = Math.min(box.w > 0.01 ? avail / box.w : Infinity,
                       box.h > 0.01 ? avail / box.h : Infinity);
    if (!isFinite(k) || Math.abs(k - 1) < 0.01) return;   // already fits
    const nw = box.w * k, nh = box.h * k;
    const nx = (64 - nw) / 2, ny = (64 - nh) / 2;          // fit AND centre
    snapshot();
    idx.forEach(function (i) {
      if (shapes[i]) scaleShape(shapes[i], box.x, box.y, box.w, box.h, nx, ny, nw, nh);
    });
    render();
  }
  document.getElementById("asset-fit").addEventListener("click", fitToCanvas);

  // Scale in place, keeping proportions. This is how you say "a sprout is
  // smaller than a sunflower" without hardcoding it in every game: draw them on
  // the same canvas at the sizes they should be relative to each other, and one
  // size in code gives you all of them correctly.
  const SCALE_STEP = 1.1;
  const MIN_ART = 1.5;    // stop before a sprite disappears into nothing
  function scaleArt(factor) {
    const idx = picked.length ? picked.slice() : shapes.map(function (_, i) { return i; });
    if (!idx.length) return;
    const box = groupBox(idx.map(function (i) { return shapes[i]; }));
    if (!(box.w > 0) && !(box.h > 0)) return;
    let k = factor;
    // Growing stops at the canvas edge; shrinking stops before it vanishes.
    if (k > 1) {
      const room = Math.min(box.w > 0 ? 64 / box.w : Infinity, box.h > 0 ? 64 / box.h : Infinity);
      k = Math.min(k, room);
    } else {
      const floor = Math.max(box.w, box.h);
      if (floor * k < MIN_ART) k = floor > 0 ? MIN_ART / floor : 1;
    }
    if (Math.abs(k - 1) < 0.005) return;
    const nw = box.w * k, nh = box.h * k;
    // About its own middle, so it shrinks in place rather than drifting.
    let nx = box.x + (box.w - nw) / 2, ny = box.y + (box.h - nh) / 2;
    nx = Math.max(0, Math.min(64 - nw, nx));
    ny = Math.max(0, Math.min(64 - nh, ny));
    snapshot();
    idx.forEach(function (i) {
      if (shapes[i]) scaleShape(shapes[i], box.x, box.y, box.w, box.h, nx, ny, nw, nh);
    });
    render();
  }
  document.getElementById("asset-smaller").addEventListener("click", function () { scaleArt(1 / SCALE_STEP); });
  document.getElementById("asset-bigger").addEventListener("click", function () { scaleArt(SCALE_STEP); });
  (function wireFrameToggle() {
    const btn = document.getElementById("asset-frame-toggle");
    if (!btn) return;
    btn.addEventListener("click", function () {
      showFrame = !showFrame;
      btn.classList.toggle("is-on", showFrame);
      render();
    });
  })();

  document.getElementById("asset-forward").addEventListener("click", function () { reorder(1); });
  document.getElementById("asset-back").addEventListener("click", function () { reorder(-1); });
  document.getElementById("asset-delete").addEventListener("click", deleteSel);
  function deleteSel() {
    if (!picked.length) return;
    snapshot();
    // Highest index first, so removing one can't shift the next.
    picked.slice().sort(function (a, b) { return b - a; }).forEach(function (i) { shapes.splice(i, 1); });
    setSel([]);
    render();
  }
  document.getElementById("asset-undo").addEventListener("click", undo);
  // A snapshot can come from either mode (see snapshot), so Undo restores the
  // mode along with the drawing.
  function undo() {
    if (!history.length) return;
    const st = JSON.parse(history.pop());
    if (Array.isArray(st)) {
      if (mode !== "shapes") setMode("shapes");
      shapes = st; importedSvg = null;
    } else if (st && st.px) {
      px = { n: st.px, cells: st.c };
      setMode("pixels");
    } else if (st && st.imp) {
      if (mode !== "shapes") setMode("shapes");
      shapes = []; importedSvg = st.imp;
    }
    setSel([]); render();
  }
  document.getElementById("asset-clear").addEventListener("click", function () {
    if (mode === "pixels") {
      if (!hasArt()) return;
      snapshot(); px = { n: px.n, cells: blankCells(px.n) }; editingId = null; forgetSource(); setPublishLabel(); render();
      return;
    }
    if (!shapes.length && !importedSvg) return;
    snapshot(); shapes = []; setSel([]); editingId = null; forgetSource(); importedSvg = null; pathPts = []; setPublishLabel(); render();
  });

  // ---- copy / duplicate / paste + right-click menu ----------------------------
  let clipboard = null;   // a deep-cloned shape, or null
  let idBump = 0;
  // Deep-clone a shape; for a raw piece, re-suffix its internal ids so its <defs>
  // (clip/use targets) stay unique and self-contained after copying (otherwise two
  // copies would share an id and the later one would resolve to the wrong def).
  function cloneShape(s) {
    const c = JSON.parse(JSON.stringify(s));
    if (c.type === "raw" && typeof c.markup === "string") {
      const suf = "_d" + (idBump++);
      c.markup = c.markup.replace(/(\sid="|url\(#|(?:xlink:)?href="#)([\w.-]+)/g, function (m, pre, id) { return pre + id + suf; });
    }
    return c;
  }
  function useSelectTool() {
    tool = "select";
    document.querySelectorAll(".asset-tool[data-tool]").forEach(function (b) { b.classList.toggle("is-on", b.getAttribute("data-tool") === "select"); });
  }
  function addShape(c) { shapes.push(c); setSel([shapes.length - 1]); useSelectTool(); render(); }
  // The bounding box around a whole group, so a group pastes as one piece.
  function groupBox(list) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    list.forEach(function (s) {
      const b = bbox(s);
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
      x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
    });
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  // Add several shapes at once and leave them selected, so a pasted group can be
  // dragged straight away.
  function addShapes(list) {
    if (!list.length) return;
    const start = shapes.length;
    list.forEach(function (c) { shapes.push(c); });
    setSel(list.map(function (_, k) { return start + k; }));
    useSelectTool();
    render();
  }
  function duplicateSel() {
    if (!picked.length) return;
    snapshot();
    const copies = picked.map(function (i) { return cloneShape(shapes[i]); });
    copies.forEach(function (c) { moveShape(c, 3, 3); });   // nudge so the copy shows
    addShapes(copies);
  }
  function copySel() {
    clipboard = picked.length ? picked.map(function (i) { return cloneShape(shapes[i]); }) : null;
  }
  function pasteShape(atPoint) {
    if (!clipboard || !clipboard.length) return;
    snapshot();
    const copies = clipboard.map(cloneShape);   // re-clone each paste so repeats get fresh ids
    let dx = 3, dy = 3;
    if (atPoint) {
      const b = groupBox(copies);               // drop the group centred on the cursor
      dx = atPoint.x - (b.x + b.w / 2);
      dy = atPoint.y - (b.y + b.h / 2);
    }
    copies.forEach(function (c) { moveShape(c, dx, dy); });
    addShapes(copies);
  }
  const dupBtn = document.getElementById("asset-dup");
  if (dupBtn) dupBtn.addEventListener("click", duplicateSel);

  function closeCtx() {
    const m = document.getElementById("asset-ctx");
    if (m) m.remove();
    document.removeEventListener("pointerdown", ctxDocDown, true);
    document.removeEventListener("keydown", ctxKey, true);
    window.removeEventListener("blur", closeCtx);
  }
  function ctxDocDown(e) { const m = document.getElementById("asset-ctx"); if (m && !m.contains(e.target)) closeCtx(); }
  function ctxKey(e) { if (e.key === "Escape") closeCtx(); }
  function showCtx(clientX, clientY, atPoint) {
    closeCtx();
    const has = selected >= 0 && !!shapes[selected];
    const items = [
      { label: "Duplicate", on: has, run: duplicateSel },
      { label: "Copy", on: has, run: copySel },
      { label: "Paste here", on: !!clipboard, run: function () { pasteShape(atPoint); } },
      { label: "Delete", on: has, run: deleteSel },
      { sep: true },
      { label: "Bring forward", on: has, run: function () { reorder(1); } },
      { label: "Send back", on: has, run: function () { reorder(-1); } }
    ];
    const menu = document.createElement("div");
    menu.className = "asset-ctx"; menu.id = "asset-ctx";
    items.forEach(function (it) {
      if (it.sep) { const hr = document.createElement("div"); hr.className = "asset-ctx-sep"; menu.appendChild(hr); return; }
      const b = document.createElement("button");
      b.type = "button"; b.className = "asset-ctx-item"; b.textContent = it.label; b.disabled = !it.on;
      b.addEventListener("click", function () { it.run(); closeCtx(); });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.max(4, Math.min(clientX, window.innerWidth - r.width - 6)) + "px";
    menu.style.top = Math.max(4, Math.min(clientY, window.innerHeight - r.height - 6)) + "px";
    document.addEventListener("pointerdown", ctxDocDown, true);
    document.addEventListener("keydown", ctxKey, true);
    window.addEventListener("blur", closeCtx);
  }
  stage.addEventListener("contextmenu", function (e) {
    if (mode === "pixels") { e.preventDefault(); return; }   // right-click erased instead
    if (importedSvg) return;   // nothing to edit until it's broken into shapes
    e.preventDefault();
    const p = toStage(e);
    // Right-clicking inside the current group keeps it, so "copy" copies them all.
    for (let i = shapes.length - 1; i >= 0; i--) {
      if (hit(shapes[i], p.x, p.y)) {
        if (picked.indexOf(i) < 0) setSel([i]);
        useSelectTool(); render(); break;
      }
    }
    showCtx(e.clientX, e.clientY, p);
  });

  document.addEventListener("keydown", function (e) {
    if (/input|textarea|select/i.test((e.target && e.target.tagName) || "")) return;
    if (mode === "pixels") {
      // Pixel mode has its own short list: undo, zoom, and its tools. The shape
      // shortcuts (copy, nudge, delete...) have nothing to act on here.
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
        return;
      }
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(1.5); return; }
      if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / 1.5); return; }
      if (e.key === "0") { e.preventDefault(); resetView(); return; }
      const pk = { b: "pencil", p: "pencil", e: "eraser", g: "fill", f: "fill", i: "eyedrop", h: "pan" }[e.key.toLowerCase()];
      if (pk) setPixelTool(pk);
      return;
    }
    if (e.key === "Enter" && tool === "path") { e.preventDefault(); finishPath(); return; }
    if (e.key === "Escape" && pathPts.length) { e.preventDefault(); pathPts = []; render(); return; }
    if (e.ctrlKey || e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "z") { e.preventDefault(); undo(); }
      else if (k === "c") { e.preventDefault(); copySel(); }
      else if (k === "x") { e.preventDefault(); copySel(); deleteSel(); }
      else if (k === "v") { e.preventDefault(); pasteShape(null); }
      else if (k === "d") { e.preventDefault(); duplicateSel(); }
      else if (k === "a") {   // select the whole drawing, ready to move as one
        e.preventDefault();
        if (shapes.length && !importedSvg) { selectAll(); useSelectTool(); render(); }
      }
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSel(); return; }
    // Nudge the whole selection with the arrow keys (Shift for bigger steps).
    if (picked.length && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
      e.preventDefault();
      const step = e.shiftKey ? 5 : 1;
      const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
      const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
      snapshot();
      picked.forEach(function (i) { if (shapes[i]) moveShape(shapes[i], dx, dy); });
      render();
      return;
    }
    // [ and ] scale the art itself; + and - zoom the view. Different jobs.
    if (e.key === "[") { e.preventDefault(); scaleArt(1 / SCALE_STEP); return; }
    if (e.key === "]") { e.preventDefault(); scaleArt(SCALE_STEP); return; }
    if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomBy(1.5); return; }
    if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomBy(1 / 1.5); return; }
    if (e.key === "0") { e.preventDefault(); resetView(); return; }
    const k = { v: "select", r: "rect", c: "circle", e: "ellipse", l: "line", t: "triangle", p: "path", d: "draw", i: "eyedrop", h: "pan" }[e.key.toLowerCase()];
    if (k) { const btn = document.querySelector('[data-tool="' + k + '"]'); if (btn) btn.click(); }
  });

  // ---- download ---------------------------------------------------------------
  // Save what's on the canvas as a real .svg file. It is framed the same way
  // publishing frames it, so the file you get is the sprite you would get.
  (function wireDownload() {
    const btn = document.getElementById("asset-download");
    if (!btn) return;
    btn.addEventListener("click", async function () {
      if (!hasArt()) { showMsg("Draw something first.", false); return; }
      btn.disabled = true;
      try {
        const svg = currentSvg();
        // A tidy filename from the name box: letters, digits and dashes.
        const base = ((nameInput && nameInput.value) || "sprite").trim()
          .replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "sprite";
        const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = base + ".svg";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
        showMsg("Downloaded " + base + ".svg", true);
      } catch (e) {
        showMsg("Couldn't build the file to download.", false);
      }
      btn.disabled = false;
    });
  })();

  // ---- publish + library ----
  function showMsg(text, ok) {
    if (!msg) return;
    msg.hidden = false; msg.textContent = text;
    msg.className = "asset-msg " + (ok ? "is-ok" : "is-err");
  }
  function setPublishLabel() { if (publishBtn) publishBtn.textContent = editingId ? "Update asset" : "Publish asset"; }

  if (publishBtn) publishBtn.addEventListener("click", async function () {
    if (!PWL.configured || !sb) { showMsg("The asset backend isn't set up yet.", false); return; }
    const user = PWL.auth && PWL.auth.user();
    if (!user) { PWL.auth.signIn(); return; }
    if (!hasArt()) { showMsg("Draw something first.", false); return; }
    // The 64x64 canvas IS the frame: where you put the art on it, and how big
    // you drew it, is information (an open hand bigger than a closed fist), so
    // it is never cropped away. Use the Centre tools to place it deliberately.
    const svg = currentSvg();
    // The cap is a SIZE, not a shape count: it mirrors the assets.svg CHECK in
    // supabase-schema.sql. Say the real numbers, so
    // "too detailed" isn't a mystery you have to guess your way out of.
    if (svg.length > MAX_ASSET_CHARS) {
      showMsg("This sprite is " + svg.length.toLocaleString() + " characters of SVG and the limit is " +
              MAX_ASSET_CHARS.toLocaleString() + ". Simplify it (fewer shapes, or fewer points in a path) and try again.", false);
      return;
    }
    const name = (nameInput.value || "").trim() || "untitled";
    publishBtn.disabled = true;
    let res;
    if (editingId) {
      res = await sb.from("assets").update({ name: name, svg: svg, updated_at: new Date().toISOString() }).eq("id", editingId).select("id").single();
    } else {
      const row = { author_id: user.id, name: name, svg: svg };
      if (remixOf && votesOn !== false) row.remix_of = remixOf;
      res = await sb.from("assets").insert(row).select("id").single();
      // A database without the remix_of column still publishes, just uncredited.
      if (res.error && row.remix_of && /remix_of/i.test(res.error.message || "")) {
        delete row.remix_of;
        res = await sb.from("assets").insert(row).select("id").single();
      }
    }
    publishBtn.disabled = false;
    if (res.error) { showMsg("Couldn't save: " + res.error.message, false); return; }
    editingId = res.data.id;
    setPublishLabel();
    showMsg("Saved as asset #" + res.data.id + ". Use it with game.sprite(" + res.data.id + ", asset=True)", true);
    loadLibrary();
  });

  function card(a, mine) {
    const el = document.createElement("div");
    el.className = "asset-card";
    el.innerHTML =
      '<img class="asset-card-pic" alt="" title="' + (mine ? "Click to edit" : "Click to remix a copy") + '" src="' + esc(dataUri(a.svg)) + '" />' +
      '<button type="button" class="asset-card-id" title="Copy the game.sprite line">#' + a.id + '</button>' +
      '<span class="asset-card-name"></span>' +
      (mine ? '<button type="button" class="asset-card-del" title="Delete">×</button>' : "") +
      (!mine ? '<a class="asset-card-by pwl-user-link"></a>' : "") +
      // Admins get Rename / Delete on everyone else's.
      (isAdmin && !mine ? '<span class="asset-card-mod">' +
          '<button type="button" class="asset-mod-btn" data-act="rename" title="Rename this asset (admin)">Rename</button>' +
          '<button type="button" class="asset-mod-btn" data-act="delete" title="Delete this asset (admin)">Delete</button>' +
        "</span>" : "");
    el.querySelector(".asset-card-name").textContent = a.name || "untitled";
    if (!mine) {
      const by = el.querySelector(".asset-card-by");
      by.textContent = "by " + ((a.profiles && a.profiles.display_name) || "Someone");
      if (a.author_id) { by.href = "../user/?id=" + encodeURIComponent(a.author_id); by.title = "See everything they've made"; }
    }
    if (votesOn && PWL.assetVotes && typeof a.vote_count === "number") el.appendChild(PWL.assetVotes.button(a, votedAssets));
    if (isAdmin && !mine) {
      el.querySelector('[data-act="rename"]').addEventListener("click", function () { adminRenameAsset(a, el); });
      el.querySelector('[data-act="delete"]').addEventListener("click", function () { adminDeleteAsset(a); });
    }
    // Open the sprite in the editor: yours to edit, someone else's as a fresh
    // copy to remix and publish as your own.
    el.querySelector(".asset-card-pic").addEventListener("click", function () { loadIntoEditor(a, !mine); });
    // The #id copies the line that uses it in a game.
    el.querySelector(".asset-card-id").addEventListener("click", function () {
      const snippet = "game.sprite(" + a.id + ", 100, 100, asset=True)";
      try { navigator.clipboard.writeText(snippet); showMsg("Copied: " + snippet, true); } catch (e) { showMsg(snippet, true); }
    });
    if (mine) el.querySelector(".asset-card-del").addEventListener("click", async function (ev) {
      ev.stopPropagation();
      if (!confirm("Delete asset #" + a.id + "? Games using it will lose it.")) return;
      const r = await sb.from("assets").delete().eq("id", a.id);
      if (!r.error) { if (editingId === a.id) { editingId = null; setPublishLabel(); } loadLibrary(); }
    });
    return el;
  }
  // Our own saved sprites use viewBox "0 0 64 64" and only the simple shapes the
  // editor can round-trip. Anything else (imported art drawn on a different
  // canvas, or using groups, transforms or curves) can't be turned back into
  // editable shapes without mangling it, so we show it exactly as saved instead.
  function isStudioNative(svg) {
    // The viewBox is deliberately NOT checked: we re-frame it onto the drawing
    // when publishing, but the shape coordinates stay in the editor's 0..64
    // space, so our own sprites still round-trip whatever the viewBox says.
    if (!/<svg\b/i.test(svg)) return false;
    if (/<g[\s>]|transform\s*=|<image|<text|<use|<defs/i.test(svg)) return false;
    if (/\sd\s*=\s*["'][^"']*[CcSsQqTtAa]/.test(svg)) return false;   // path curves
    return true;
  }
  // ---- credit: whose art you're looking at ----
  // Opening someone else's sprite says whose it is (linked to their page), and
  // a remix carries that credit with it when it's published (assets.remix_of).
  const creditEl = document.getElementById("asset-credit");
  let creditSeq = 0;      // a slow lookup must not paint over a newer credit
  function hideCredit() {
    creditSeq++;
    if (creditEl) { creditEl.hidden = true; creditEl.innerHTML = ""; }
  }
  function forgetSource() { remixOf = null; hideCredit(); }
  function creditRow(label, a) {
    const row = document.createElement("p");
    row.className = "asset-credit-row";
    const lab = document.createElement("span");
    lab.className = "asset-credit-label";
    lab.textContent = label;
    const what = document.createElement("span");
    what.className = "asset-credit-what";
    what.textContent = "“" + (a.name || "untitled") + "” #" + a.id + " by ";
    const who = document.createElement(a.author_id ? "a" : "span");
    who.className = "pwl-user-link";
    who.textContent = (a.profiles && a.profiles.display_name) || "Someone";
    if (a.author_id) { who.href = "../user/?id=" + encodeURIComponent(a.author_id); who.title = "See everything they've made"; }
    what.appendChild(who);
    row.appendChild(lab); row.appendChild(what);
    return row;
  }
  function fetchAssetInfo(id) {
    return sb.from("assets").select("id,name,author_id,profiles!author_id(display_name)").eq("id", id).maybeSingle()
      .then(function (r) { return (r && r.data) || null; }, function () { return null; });
  }
  async function showCredit(a, asTemplate) {
    hideCredit();
    if (!creditEl || !sb) return;
    const mine = creditSeq;
    if (asTemplate) {
      let info = a;
      if (!a.profiles && a.author_id) info = (await fetchAssetInfo(a.id)) || a;
      if (mine !== creditSeq) return;
      creditEl.appendChild(creditRow("Art by", info));
      creditEl.hidden = false;
    }
    if (a.remix_of) {
      const parent = await fetchAssetInfo(a.remix_of);
      if (mine !== creditSeq || !parent) return;
      creditEl.appendChild(creditRow(asTemplate ? "Based on" : "Remix of", parent));
      creditEl.hidden = false;
    }
  }

  function loadIntoEditor(a, asTemplate) {
    snapshot();
    setSel([]); pathPts = [];
    editingId = asTemplate ? null : a.id;   // a remix publishes as a NEW asset
    // A remix credits the asset it came from. Editing your own keeps whatever
    // it was already a remix of.
    remixOf = asTemplate ? a.id : (a.remix_of || null);
    showCredit(a, asTemplate);
    // A pixel sprite reopens as pixels; anything else opens in Shapes mode.
    const grid = parsePixelSvg(a.svg);
    if (grid) {
      px = grid; shapes = []; importedSvg = null;
      setMode("pixels");
      nameInput.value = asTemplate ? ((a.name || "sprite") + " remix") : (a.name || "");
      setPublishLabel();
      render();
      showMsg(asTemplate ? ("Opened a copy of pixel sprite #" + a.id + " to remix. Publish it to save your own.")
                         : ("Editing your pixel sprite #" + a.id + "."), true);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    if (mode === "pixels") setMode("shapes");
    let imported = false;
    if (isStudioNative(a.svg)) {
      const parsed = parseSvg(a.svg);
      if (parsed && parsed.length) { shapes = parsed; importedSvg = null; }
      else { shapes = []; importedSvg = a.svg; imported = true; }
    } else {
      // Show it as-is (letterboxed, keeps its aspect), ready to rename + republish.
      shapes = []; importedSvg = a.svg; imported = true;
    }
    nameInput.value = asTemplate ? ((a.name || "sprite") + " remix") : (a.name || "");
    setPublishLabel();
    render();
    const extra = imported ? ' It came in as one piece: hit "Break into editable shapes" to split it up, or just rename and republish it.' : "";
    showMsg(asTemplate
      ? ("Opened a copy of #" + a.id + " to remix." + extra + (imported ? "" : " Publish it to save your own."))
      : ("Editing your asset #" + a.id + "." + extra), true);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // The little count pill on each library heading. It was called but never
  // defined, so loadLibrary threw half way: signed in, Community never loaded.
  // ---- Admin moderation: rename / delete anyone's asset ----
  // is_admin() is security-definer, so the page never reads the admins table.
  // The library loads several times at start-up, so every load awaits the
  // same check rather than the later ones racing ahead with isAdmin false.
  let isAdmin = false, adminCheck = null;
  // RLS doesn't error on a row you may not touch, it just changes nothing.
  function modError(r) {
    return r.error ? r.error.message
      : "not allowed. Run supabase-migration-asset-moderation.sql in the Supabase SQL editor first.";
  }
  async function adminRenameAsset(a, el) {
    const next = window.prompt("Rename asset #" + a.id + ":", a.name || "");
    if (next == null) return;                     // cancelled
    const name = next.trim().slice(0, 40);
    if (!name || name === a.name) return;
    const r = await sb.from("assets").update({ name: name, updated_at: new Date().toISOString() })
      .eq("id", a.id).select("id");
    if (r.error || !r.data || !r.data.length) { alert("Rename failed: " + modError(r)); return; }
    a.name = name;
    el.querySelector(".asset-card-name").textContent = name;
    showMsg("Renamed #" + a.id + ".", true);
  }
  async function adminDeleteAsset(a) {
    if (!confirm('Delete asset #' + a.id + ' "' + (a.name || "untitled") + '"? Games using it will lose it.')) return;
    const r = await sb.from("assets").delete().eq("id", a.id).select("id");
    if (r.error || !r.data || !r.data.length) { alert("Delete failed: " + modError(r)); return; }
    showMsg("Deleted #" + a.id + ".", true);
    loadLibrary();
  }

  function setLibCount(id, n) {
    const el = document.getElementById(id);
    if (el) el.textContent = n ? String(n) : "";
  }
  // One set for both lists, so your own sprite shows the same arrow in Your
  // assets and in Community. Each button keeps a reference to it.
  async function markVoted(rows) {
    const got = await PWL.assetVotes.mine(rows.map(function (a) { return a.id; }));
    got.forEach(function (id) { votedAssets.add(id); });
  }
  async function loadLibrary() {
    if (!PWL.configured || !sb) return;
    votedAssets = new Set();   // signing out must not leave arrows lit
    const user = PWL.auth && PWL.auth.user();
    if (user) {
      if (!adminCheck) adminCheck = sb.rpc("is_admin").then(
        function (r) { isAdmin = !!(r && r.data === true); },
        function () { isAdmin = false; });
      await adminCheck;
    }
    if (mineEl) {
      if (!user) { mineEl.innerHTML = '<p class="community-empty">Sign in to save and reuse your sprites.</p>'; }
      else {
        let r = await sb.from("assets").select("id,name,svg,vote_count,remix_of").eq("author_id", user.id).order("created_at", { ascending: false });
        if (r.error) r = await sb.from("assets").select("id,name,svg").eq("author_id", user.id).order("created_at", { ascending: false });
        if (!r.error && r.data && r.data.length && PWL.assetVotes.supported(r.data)) {
          votesOn = true;
          await markVoted(r.data);
        }
        mineEl.innerHTML = "";
        if (r.error || !r.data || !r.data.length) mineEl.innerHTML = '<p class="community-empty">No assets yet. Draw one above and publish it.</p>';
        else r.data.forEach(function (a) { mineEl.appendChild(card(a, true)); });
        setLibCount("asset-mine-count", (!r.error && r.data) ? r.data.length : 0);
      }
    }
    if (allEl) await loadCommunityAssets();
  }

  // A tiny, forgiving reader that turns our own saved SVG back into shapes so an
  // asset can be reopened and edited. It only understands the shapes we write.
  function parseSvg(svg) {
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    if (doc.querySelector("parsererror")) return null;
    const out = [];
    doc.querySelectorAll("rect,circle,ellipse,line,polygon,path").forEach(function (n) {
      const t = n.tagName.toLowerCase(), f = n.getAttribute("fill") || n.getAttribute("stroke") || "#000";
      const num = function (a) { return parseFloat(n.getAttribute(a)) || 0; };
      if (t === "rect") out.push({ type: "rect", x: num("x"), y: num("y"), w: num("width"), h: num("height"), rx: num("rx"), fill: f });
      else if (t === "circle") out.push({ type: "circle", cx: num("cx"), cy: num("cy"), r: num("r"), fill: f });
      else if (t === "ellipse") out.push({ type: "ellipse", cx: num("cx"), cy: num("cy"), rx: num("rx"), ry: num("ry"), fill: f });
      else if (t === "line") out.push({ type: "line", x1: num("x1"), y1: num("y1"), x2: num("x2"), y2: num("y2"), width: parseFloat(n.getAttribute("stroke-width")) || 4, fill: f });
      else if (t === "polygon") { const pts = (n.getAttribute("points") || "").trim().split(/\s+/).map(function (p) { return p.split(",").map(parseFloat); });
        if (pts.length >= 3) { const xs = pts.map(function (p) { return p[0]; }), ys = pts.map(function (p) { return p[1]; });
          const x = Math.min.apply(null, xs), y = Math.min.apply(null, ys); out.push({ type: "triangle", x: x, y: y, w: Math.max.apply(null, xs) - x, h: Math.max.apply(null, ys) - y, fill: f }); } }
      else if (t === "path") { const pts = [];
        (n.getAttribute("d") || "").replace(/[ML]\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/gi, function (m, a, b) { pts.push([parseFloat(a), parseFloat(b)]); return m; });
        if (pts.length >= 3) out.push({ type: "path", points: pts, fill: f }); }
    });
    return out;
  }

  // ---- Import decomposition: an SVG -> movable pieces -------------------------
  // Splits an imported SVG into pieces you can move/stretch while KEEPING each
  // piece's original markup (curves, strokes, clips, everything), so a see-through
  // part (a stroked open path, a clip) is never flattened into a solid blob. The
  // browser bakes each piece's transform via getCTM(); folded with a viewBox->0..64
  // fit, that becomes one matrix wrapper, so the geometry itself is never rewritten.
  // A plain solid-filled rect/circle/ellipse with no stroke becomes a native
  // editable shape (a bonus); everything else is kept as a verbatim "raw" piece.
  const FLAT_MAX_SHAPES = 120;   // safety cap on total pieces
  const SKIP_TAGS = { defs: 1, style: 1, title: 1, desc: 1, metadata: 1, clippath: 1, mask: 1, symbol: 1, marker: 1, lineargradient: 1, radialgradient: 1, filter: 1, pattern: 1 };
  const DRAW_TAGS = { path: 1, rect: 1, circle: 1, ellipse: 1, line: 1, polygon: 1, polyline: 1, text: 1, use: 1 };
  const PAINT_PROPS = ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-dasharray", "fill-rule", "opacity", "fill-opacity", "stroke-opacity"];
  function matMul(m, n) {      // m * n, each { a,b,c,d,e,f }
    return {
      a: m.a * n.a + m.c * n.b, b: m.b * n.a + m.d * n.b,
      c: m.a * n.c + m.c * n.d, d: m.b * n.c + m.d * n.d,
      e: m.a * n.e + m.c * n.f + m.e, f: m.b * n.e + m.d * n.f + m.f
    };
  }
  function matAt(M, x, y) { return [M.a * x + M.c * y + M.e, M.b * x + M.d * y + M.f]; }
  function toHex(v) {   // "rgb(239, 68, 68)" -> "#ef4444"; leave names/hex as-is
    const m = /^rgba?\(([^)]+)\)/i.exec(v);
    if (!m) return v;
    const p = m[1].split(/[ ,/]+/).map(parseFloat);
    if (p.length < 3 || p.slice(0, 3).some(isNaN)) return v;
    const h = function (n) { return ("0" + Math.max(0, Math.min(255, Math.round(n))).toString(16)).slice(-2); };
    return "#" + h(p[0]) + h(p[1]) + h(p[2]);
  }
  function flatColor(el, prop) {
    // Resolved paint; none / transparent / gradient url() -> null (caller decides).
    let v = "";
    try { v = getComputedStyle(el)[prop]; } catch (e) {}
    v = (v || el.getAttribute(prop) || "").trim();
    if (!v || v === "none" || v === "transparent" || /^url\(/i.test(v)) return null;
    if (/rgba?\([^)]*[,/]\s*0(\.0+)?\s*\)$/i.test(v)) return null;   // fully transparent
    return toHex(v);
  }
  // A <g> must stay whole when its clip/mask/opacity/filter would break if we
  // pulled its children out; a plain wrapper group we descend through so its parts
  // separate into their own pieces.
  function isAtomicGroup(g) {
    if (g.getAttribute("clip-path") || g.getAttribute("mask") || g.getAttribute("filter")) return true;
    const op = g.getAttribute("opacity");
    return op !== null && parseFloat(op) < 1;
  }
  function collectPieces(node, acc) {
    for (let i = 0; i < node.children.length && acc.length < FLAT_MAX_SHAPES; i++) {
      const el = node.children[i], tag = el.tagName.toLowerCase();
      if (SKIP_TAGS[tag]) continue;
      if (tag === "g") { if (isAtomicGroup(el)) acc.push(el); else collectPieces(el, acc); }
      else if (DRAW_TAGS[tag]) acc.push(el);
    }
    return acc;
  }
  // Copy resolved paint onto a clone so it still looks right once pulled out of any
  // inherited context. "none" is kept on purpose: that is how see-through parts and
  // stroked "holes" are made.
  function bakePaint(clone, src) {
    let cs = null;
    try { cs = getComputedStyle(src); } catch (e) {}
    if (!cs) return;
    PAINT_PROPS.forEach(function (p) {
      let v = (cs.getPropertyValue(p) || "").trim();
      if (!v || v === "normal") return;
      if (/^url\(/i.test(v)) v = "#888888";        // gradient/pattern we don't keep
      else if (/^rgb/i.test(v)) v = toHex(v);
      clone.setAttribute(p, v.replace(/px/g, ""));  // SVG attrs take unitless lengths
    });
  }
  // Pull the defs a piece references into the piece itself, with per-piece-unique
  // ids so two pieces sharing a clip never cross-talk after one is moved.
  function inlineDefs(markup, root, uid) {
    const seen = {};
    function suffix(id) { if (!(id in seen)) seen[id] = id + "__p" + uid; return seen[id]; }
    // Rewrite BOTH paint refs (url(#id): clip/mask/fill) and template refs
    // (href="#id": <use>) so nothing points at an id we didn't carry along.
    function rewrite(str) {
      return str
        .replace(/url\(#([^)\s"']+)\)/g, function (_, id) { return "url(#" + suffix(id) + ")"; })
        .replace(/((?:xlink:)?href)\s*=\s*"#([^"]+)"/g, function (_, attr, id) { return attr + '="#' + suffix(id) + '"'; });
    }
    const out = rewrite(markup);
    // Inline every referenced def, then follow refs THOSE defs contain in turn
    // (e.g. a <use> pointing at a <g>), each with a per-piece-unique id.
    let defs = "", done = {}, pending = Object.keys(seen);
    while (pending.length) {
      pending.forEach(function (id) {
        if (done[id]) return;
        done[id] = true;
        const def = root.querySelector('[id="' + id.replace(/["\\]/g, "") + '"]');
        if (!def) return;
        const c = def.cloneNode(true);
        c.setAttribute("id", seen[id]);
        defs += rewrite(new XMLSerializer().serializeToString(c));   // may register more ids
      });
      pending = Object.keys(seen).filter(function (id) { return !done[id]; });
    }
    return defs ? ("<defs>" + defs + "</defs>" + out) : out;
  }
  function flattenSvg(svgText) {
    const clean = sanitizeSvg(svgText);
    if (!clean) return null;
    // Off-screen but rendered (not display:none), so the geometry APIs work.
    const holder = document.createElement("div");
    holder.setAttribute("style", "position:absolute;left:-99999px;top:0;width:0;height:0;overflow:hidden;");
    holder.innerHTML = clean;
    const root = holder.querySelector("svg");
    if (!root) return null;
    document.body.appendChild(holder);
    let out = [];
    try {
      let vb = (root.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(parseFloat);
      if (vb.length !== 4 || !vb.every(isFinite) || vb[2] <= 0 || vb[3] <= 0) {
        const w = parseFloat(root.getAttribute("width")) || 64, h = parseFloat(root.getAttribute("height")) || 64;
        vb = [0, 0, w, h];
      }
      // viewBox units -> 0..64, aspect-preserving and centred (same "meet" fit as
      // the as-is preview), folded onto each piece's baked CTM.
      const s = Math.min(64 / vb[2], 64 / vb[3]) || 1;
      const fit = { a: s, b: 0, c: 0, d: s, e: (64 - vb[2] * s) / 2 - vb[0] * s, f: (64 - vb[3] * s) / 2 - vb[1] * s };
      const els = collectPieces(root, []);
      for (let i = 0; i < els.length && out.length < FLAT_MAX_SHAPES; i++) {
        const el = els[i], tag = el.tagName.toLowerCase();
        const ctm = el.getCTM && el.getCTM();
        if (!ctm) continue;   // not rendered
        const M = matMul(fit, { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f });
        const axis = Math.abs(M.b) < 1e-3 && Math.abs(M.c) < 1e-3;   // no rotation/skew
        const fill = flatColor(el, "fill"), stroke = flatColor(el, "stroke");
        const num = function (a) { return parseFloat(el.getAttribute(a)) || 0; };
        // Native editable shape only for a plain solid-filled primitive with no
        // stroke or clip and an axis-aligned transform (visually identical, and you
        // get full reshape/recolour). Anything else is kept verbatim.
        const simple = axis && fill && !stroke && !el.getAttribute("clip-path") && !el.getAttribute("mask");
        if (simple && tag === "rect") {
          const c0 = matAt(M, num("x"), num("y")), c1 = matAt(M, num("x") + num("width"), num("y") + num("height"));
          out.push({ type: "rect", x: rnd(clamp(Math.min(c0[0], c1[0]))), y: rnd(clamp(Math.min(c0[1], c1[1]))),
                     w: rnd(Math.abs(c1[0] - c0[0])), h: rnd(Math.abs(c1[1] - c0[1])), rx: rnd(Math.abs(num("rx") * M.a)), fill: fill });
        } else if (simple && tag === "circle") {
          const c = matAt(M, num("cx"), num("cy")), rx = Math.abs(num("r") * M.a), ry = Math.abs(num("r") * M.d);
          if (Math.abs(rx - ry) < 0.5) out.push({ type: "circle", cx: rnd(clamp(c[0])), cy: rnd(clamp(c[1])), r: rnd(rx), fill: fill });
          else out.push({ type: "ellipse", cx: rnd(clamp(c[0])), cy: rnd(clamp(c[1])), rx: rnd(rx), ry: rnd(ry), fill: fill });
        } else if (simple && tag === "ellipse") {
          const c = matAt(M, num("cx"), num("cy"));
          out.push({ type: "ellipse", cx: rnd(clamp(c[0])), cy: rnd(clamp(c[1])), rx: rnd(Math.abs(num("rx") * M.a)), ry: rnd(Math.abs(num("ry") * M.d)), fill: fill });
        } else {
          // Raw piece: keep the markup exactly, place it with the baked matrix.
          let bb; try { bb = el.getBBox(); } catch (e) { bb = null; }
          if (!bb || (!bb.width && !bb.height)) continue;
          const clone = el.cloneNode(true);
          clone.removeAttribute("transform");
          bakePaint(clone, el);
          // Carry any referenced defs into the piece: url(#) (clip/mask) AND
          // href="#" (a <use>'s template). A plain <use href> has no url(), so this
          // must run unconditionally or its target dangles and the piece vanishes.
          let markup = inlineDefs(new XMLSerializer().serializeToString(clone), root, i);
          out.push({ type: "raw", markup: markup, m: [M.a, M.b, M.c, M.d, M.e, M.f], bx: bb.x, by: bb.y, bw: bb.width, bh: bb.height });
        }
      }
    } catch (e) { out = []; }
    try { document.body.removeChild(holder); } catch (e) {}
    return out.length ? out : null;
  }
  function reflectImport() {
    const b = document.getElementById("asset-breakup");
    if (b) b.hidden = !importedSvg;
  }
  function breakupImported() {
    if (!importedSvg) return;
    const flat = flattenSvg(importedSvg);
    if (!flat || !flat.length) {
      showMsg("Couldn't find separable parts in this one. It's still fine to publish as-is.", false);
      return;
    }
    shapes = flat; importedSvg = null; setSel([]); pathPts = [];
    reflectImport(); render();
    showMsg("Split into " + flat.length + " piece" + (flat.length === 1 ? "" : "s") + " you can move, stretch or delete. Curvy parts keep their exact shape. Then publish.", true);
  }
  const breakupBtn = document.getElementById("asset-breakup");
  if (breakupBtn) breakupBtn.addEventListener("click", breakupImported);
  PWL.assetStudio = { flatten: flattenSvg, pixelSvg: pixelSvg, currentSvg: function () { return currentSvg(); } };

  setMode(mode);   // reopen in the mode this browser last used
  render();
  renderRecent();
  setPublishLabel();
  reflectImport();
  // /assets/?remix=<id>, from a creator page: open that sprite. Yours opens to
  // edit, anyone else's as a credited copy to remix.
  async function openFromLink() {
    const id = Number(new URLSearchParams(location.search).get("remix"));
    if (!id || id < 1) return;
    let r = await sb.from("assets").select("id,name,svg,author_id,remix_of,profiles!author_id(display_name)").eq("id", id).maybeSingle();
    if (r.error) r = await sb.from("assets").select("id,name,svg,author_id,profiles!author_id(display_name)").eq("id", id).maybeSingle();
    if (r.error || !r.data) { showMsg("Couldn't find asset #" + id + ". It may have been deleted.", false); return; }
    let me = null;
    try { const s = await sb.auth.getSession(); me = s && s.data && s.data.session && s.data.session.user; } catch (e) {}
    // Undo still goes back to whatever draft was on the canvas before.
    loadIntoEditor(r.data, !(me && me.id === r.data.author_id));
  }
  if (PWL.configured && sb) {
    openFromLink();
    loadLibrary();
    if (PWL.auth && PWL.auth.onChange) PWL.auth.onChange(function () { loadLibrary(); });
  }
})();
