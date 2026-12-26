// @ts-check
/**
 * Pure deterministic SVG graph layout engines for:
 * - Tab 2: ORM Entity & Relation Graph (`1:1`, `N:1`, `1:N`, `N:M`)
 * - Tab 3: DI Module Dependency Graph (`imports` / `global` / `root`)
 *
 * Pure browser-safe ESM. Zero external dependencies. Zero `node:*` imports.
 */

/**
 * Compute deterministic grid node coordinates and smooth SVG cubic-bezier relation edges
 * for `@nulweld/orm` entities.
 *
 * @param {any[]} entities
 * @param {any[]} relations
 */
export function computeOrmGraphLayout(entities = [], relations = []) {
  const nodeWidth = 230;
  const headerHeight = 36;
  const rowHeight = 20;
  const maxShownCols = 6;
  const gapX = 96;
  const gapY = 64;
  const padX = 36;
  const padY = 32;

  const count = entities.length;
  const colsPerRow = count <= 2 ? Math.max(1, count) : count <= 6 ? 3 : 4;

  /** @type {Array<{
   *   entity: any,
   *   name: string,
   *   table: string,
   *   x: number,
   *   y: number,
   *   width: number,
   *   height: number,
   *   shownColumns: any[],
   *   extraColumns: number,
   * }>} */
  const nodes = [];
  /** @type {Map<string, any>} */
  const nodeByName = new Map();

  // Compute row heights first so every row aligns cleanly
  /** @type {number[]} */
  const rowHeights = [];
  for (let i = 0; i < count; i++) {
    const ent = entities[i];
    const colCount = Array.isArray(ent.columns) ? ent.columns.length : 0;
    const shown = Math.min(colCount, maxShownCols);
    const hasMore = colCount > maxShownCols ? 1 : 0;
    const h = headerHeight + (shown + hasMore) * rowHeight + 14;
    const r = Math.floor(i / colsPerRow);
    rowHeights[r] = Math.max(rowHeights[r] || 0, h);
  }

  /** @type {number[]} */
  const rowTops = [];
  let cursorY = padY;
  for (let r = 0; r < rowHeights.length; r++) {
    rowTops[r] = cursorY;
    cursorY += rowHeights[r] + gapY;
  }

  for (let i = 0; i < count; i++) {
    const ent = entities[i];
    const r = Math.floor(i / colsPerRow);
    const c = i % colsPerRow;
    const cols = Array.isArray(ent.columns) ? ent.columns : [];
    const shownColumns = cols.slice(0, maxShownCols);
    const extraColumns = Math.max(0, cols.length - maxShownCols);
    const height = headerHeight + (shownColumns.length + (extraColumns > 0 ? 1 : 0)) * rowHeight + 14;
    const node = {
      entity: ent,
      name: String(ent.name),
      table: String(ent.table || ent.name),
      x: padX + c * (nodeWidth + gapX),
      y: rowTops[r],
      width: nodeWidth,
      height,
      shownColumns,
      extraColumns,
    };
    nodes.push(node);
    nodeByName.set(node.name, node);
  }

  // Track parallel edge offsets between the same pair of entities
  /** @type {Map<string, number>} */
  const pairCounts = new Map();

  /** @type {Array<{
   *   id: string,
   *   relation: any,
   *   fromEntity: string,
   *   toEntity: string,
   *   cardinality: string,
   *   label: string,
   *   path: string,
   *   labelX: number,
   *   labelY: number,
   *   isSelf: boolean,
   * }>} */
  const edges = [];

  for (const rel of relations || []) {
    const from = nodeByName.get(rel.fromEntity);
    const to = nodeByName.get(rel.toEntity);
    if (!from || !to) continue;

    const pairKey = [from.name, to.name].sort().join('::');
    const idx = pairCounts.get(pairKey) || 0;
    pairCounts.set(pairKey, idx + 1);
    const spread = (idx % 2 === 0 ? 1 : -1) * Math.ceil(idx / 2) * 20;

    let pathD;
    let labelX;
    let labelY;
    const isSelf = from === to;

    if (isSelf) {
      const sx = from.x + from.width;
      const sy = from.y + 24;
      const ex = from.x + from.width;
      const ey = from.y + Math.min(from.height - 16, 62);
      const loopW = 54 + idx * 14;
      pathD = `M ${sx} ${sy} C ${sx + loopW} ${sy - 20}, ${ex + loopW} ${ey + 20}, ${ex} ${ey}`;
      labelX = sx + loopW - 4;
      labelY = (sy + ey) / 2;
    } else {
      const fromCx = from.x + from.width / 2;
      const fromCy = from.y + from.height / 2;
      const toCx = to.x + to.width / 2;
      const toCy = to.y + to.height / 2;
      const dx = toCx - fromCx;
      const dy = toCy - fromCy;

      let sx;
      let sy;
      let ex;
      let ey;
      let c1x;
      let c1y;
      let c2x;
      let c2y;

      if (Math.abs(dx) >= Math.abs(dy)) {
        const right = dx >= 0;
        sx = right ? from.x + from.width : from.x;
        sy = fromCy + spread;
        ex = right ? to.x : to.x + to.width;
        ey = toCy + spread;
        const bend = Math.max(40, Math.abs(ex - sx) * 0.42);
        c1x = right ? sx + bend : sx - bend;
        c1y = sy;
        c2x = right ? ex - bend : ex + bend;
        c2y = ey;
      } else {
        const down = dy >= 0;
        sx = fromCx + spread;
        sy = down ? from.y + from.height : from.y;
        ex = toCx + spread;
        ey = down ? to.y : to.y + to.height;
        const bend = Math.max(36, Math.abs(ey - sy) * 0.42);
        c1x = sx;
        c1y = down ? sy + bend : sy - bend;
        c2x = ex;
        c2y = down ? ey - bend : ey + bend;
      }

      pathD = `M ${sx} ${sy} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${ex} ${ey}`;
      labelX = (sx + c1x + c2x + ex) / 4;
      labelY = (sy + c1y + c2y + ey) / 4;
    }

    edges.push({
      id: rel.id || `${rel.fromEntity}.${rel.propertyName}->${rel.toEntity}`,
      relation: rel,
      fromEntity: from.name,
      toEntity: to.name,
      cardinality: String(rel.cardinality || rel.kind || ''),
      label: `${rel.cardinality || rel.kind} ${rel.propertyName}`,
      path: pathD,
      labelX,
      labelY,
      isSelf,
    });
  }

  const width = Math.max(640, padX * 2 + colsPerRow * nodeWidth + Math.max(0, colsPerRow - 1) * gapX + 40);
  const height = Math.max(240, cursorY - gapY + padY + 20);

  return { width, height, nodes, edges };
}

/**
 * Compute layered hierarchical coordinates for the DI Module Dependency Graph.
 * Places `rootModule` at layer 0, direct imports at layer 1, transitive imports deeper,
 * and global/core modules cleanly separated.
 *
 * @param {any[]} modules
 * @param {Array<{ from: string, to: string }>} edges
 * @param {string | null} rootModuleName
 */
export function computeDiGraphLayout(modules = [], edges = [], rootModuleName = null) {
  const nodeWidth = 210;
  const nodeHeight = 76;
  const gapX = 56;
  const gapY = 74;
  const padX = 36;
  const padY = 30;

  /** @type {Map<string, any>} */
  const modByName = new Map();
  for (const m of modules) {
    modByName.set(m.name, m);
  }

  // BFS depth from rootModule (fallback to in-degree 0 roots)
  /** @type {Map<string, number>} */
  const depthMap = new Map();
  /** @type {string[]} */
  const queue = [];

  if (rootModuleName && modByName.has(rootModuleName)) {
    depthMap.set(rootModuleName, 0);
    queue.push(rootModuleName);
  } else if (modules.length > 0) {
    depthMap.set(modules[0].name, 0);
    queue.push(modules[0].name);
  }

  while (queue.length > 0) {
    const cur = /** @type {string} */ (queue.shift());
    const curDepth = depthMap.get(cur) || 0;
    const mod = modByName.get(cur);
    for (const imp of Array.isArray(mod?.imports) ? mod.imports : []) {
      if (!depthMap.has(imp) && modByName.has(imp)) {
        depthMap.set(imp, curDepth + 1);
        queue.push(imp);
      }
    }
  }

  // Assign any remaining unreached modules (e.g. ResolveCoreModule or global modules)
  const maxReachable = depthMap.size > 0 ? Math.max(...depthMap.values()) : 0;
  for (const m of modules) {
    if (!depthMap.has(m.name)) {
      depthMap.set(m.name, m.global ? maxReachable + 1 : 0);
    }
  }

  /** @type {Map<number, any[]>} */
  const layers = new Map();
  for (const m of modules) {
    const d = depthMap.get(m.name) || 0;
    const list = layers.get(d) || [];
    list.push(m);
    layers.set(d, list);
  }

  const sortedDepths = Array.from(layers.keys()).sort((a, b) => a - b);
  const maxLayerSize = sortedDepths.reduce((acc, d) => Math.max(acc, (layers.get(d) || []).length), 1);
  const contentWidth = maxLayerSize * nodeWidth + Math.max(0, maxLayerSize - 1) * gapX;
  const width = Math.max(640, contentWidth + padX * 2);

  /** @type {Array<{ module: any, name: string, x: number, y: number, width: number, height: number, isRoot: boolean }>} */
  const nodes = [];
  /** @type {Map<string, any>} */
  const nodeMap = new Map();

  sortedDepths.forEach((depth, rowIdx) => {
    const rowMods = layers.get(depth) || [];
    const rowWidth = rowMods.length * nodeWidth + Math.max(0, rowMods.length - 1) * gapX;
    const startX = Math.max(padX, (width - rowWidth) / 2);
    const y = padY + rowIdx * (nodeHeight + gapY);

    rowMods.forEach((mod, colIdx) => {
      const node = {
        module: mod,
        name: mod.name,
        x: startX + colIdx * (nodeWidth + gapX),
        y,
        width: nodeWidth,
        height: nodeHeight,
        isRoot: mod.name === rootModuleName,
      };
      nodes.push(node);
      nodeMap.set(mod.name, node);
    });
  });

  /** @type {Array<{ id: string, from: string, to: string, path: string }>} */
  const layoutEdges = [];
  for (const e of edges || []) {
    const from = nodeMap.get(e.from);
    const to = nodeMap.get(e.to);
    if (!from || !to) continue;
    const sx = from.x + from.width / 2;
    const sy = from.y + from.height;
    const ex = to.x + to.width / 2;
    const ey = to.y;
    const midY = (sy + ey) / 2;
    const pathD =
      sy <= ey
        ? `M ${sx} ${sy} C ${sx} ${midY}, ${ex} ${midY}, ${ex} ${ey}`
        : `M ${from.x + from.width} ${from.y + from.height / 2} C ${from.x + from.width + 48} ${from.y}, ${to.x + to.width + 48} ${to.y + to.height}, ${to.x + to.width} ${to.y + to.height / 2}`;
    layoutEdges.push({
      id: `${e.from}->${e.to}`,
      from: e.from,
      to: e.to,
      path: pathD,
    });
  }

  const height = Math.max(220, padY * 2 + sortedDepths.length * nodeHeight + Math.max(0, sortedDepths.length - 1) * gapY);
  return { width, height, nodes, edges: layoutEdges };
}
