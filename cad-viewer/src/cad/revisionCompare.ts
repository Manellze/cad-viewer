/**
 * revisionCompare.ts — Motor de comparação de revisões (Fase 3).
 *
 * Suporta:
 *  - Desenhos DXF (ASCII): extrai entidades geométricas (LINE, CIRCLE, ARC,
 *    LWPOLYLINE, POLYLINE, TEXT, MTEXT, INSERT) e camadas, calculando diff
 *    multiset (Adicionados, Removidos, Inalterados) sem alterar o documento ativo.
 *  - Documentos PDF: carrega `pdfjs-dist` sob demanda via `loadPdfJsLazy()` e
 *    gera canvases Base, Alvo e Pixel-Diff por página com porcentagem de alteração.
 */

import { classifyPdfError, loadPdfJsLazy } from '../pdf/pdfViewer.ts';

// ── Tipos de Diff CAD ────────────────────────────────────────────────────────

export type DiffStatus = 'added' | 'removed' | 'modified' | 'unchanged';

export type CadDiffPrimitive =
  | {
      kind: 'line';
      x1: number;
      y1: number;
      x2: number;
      y2: number;
    }
  | {
      kind: 'circle';
      cx: number;
      cy: number;
      r: number;
    }
  | {
      kind: 'arc';
      cx: number;
      cy: number;
      r: number;
      startAngleDeg: number;
      endAngleDeg: number;
    }
  | {
      kind: 'polyline';
      points: Array<{ x: number; y: number }>;
      closed: boolean;
    }
  | {
      kind: 'text';
      x: number;
      y: number;
      height: number;
      rotationDeg: number;
      text: string;
    };

export interface CadDiffEntity {
  id: string;
  entityType: string;
  layer: string;
  signature: string;
  primitive: CadDiffPrimitive;
  status: DiffStatus;
}

export interface CadLayerDiffStat {
  layer: string;
  added: number;
  removed: number;
  modified: number;
  unchanged: number;
  status: 'added' | 'removed' | 'modified' | 'unchanged';
  changeBounds: CadBounds | null;
  layerBounds: CadBounds | null;
}

export interface CadBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface CadCompareResult {
  format: 'dxf';
  baseName: string;
  targetName: string;
  added: CadDiffEntity[];
  removed: CadDiffEntity[];
  modified: CadDiffEntity[];
  unchanged: CadDiffEntity[];
  allEntities: CadDiffEntity[];
  addedLayers: string[];
  removedLayers: string[];
  layerStats: CadLayerDiffStat[];
  bounds: CadBounds;
  summary: {
    baseTotal: number;
    targetTotal: number;
    addedCount: number;
    removedCount: number;
    modifiedCount: number;
    unchangedCount: number;
    changedLayersCount: number;
  };
}

// ── Helpers de formatação e normalização numérica ───────────────────────────

function q(n: number): string {
  const rounded = Math.round(n * 1000) / 1000;
  return Object.is(rounded, -0) ? '0' : rounded.toFixed(3);
}

function isBinaryDwgHeader(buffer: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buffer.slice(0, 6));
  if (bytes.length < 6) return false;
  const header = String.fromCharCode(...bytes);
  return /^AC10\d\d$/.test(header);
}

interface DxfPair {
  code: number;
  value: string;
}

function tokenizeDxf(text: string): DxfPair[] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const pairs: DxfPair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = Number.parseInt(lines[i].trim(), 10);
    if (Number.isNaN(code)) continue;
    pairs.push({ code, value: lines[i + 1].trim() });
  }
  return pairs;
}

interface RawParsedEntity {
  entityType: string;
  layer: string;
  handle?: string;
  geomSignature: string;
  signature: string;
  primitive: CadDiffPrimitive;
}

function buildLineEntity(
  layer: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  handle?: string,
): RawParsedEntity {
  // Normaliza direção A→B vs B→A para não gerar falso positivo de mudança
  const swap = x1 > x2 || (x1 === x2 && y1 > y2);
  const ax = swap ? x2 : x1;
  const ay = swap ? y2 : y1;
  const bx = swap ? x1 : x2;
  const by = swap ? y1 : y2;
  const geomSignature = `LINE|${q(ax)},${q(ay)}|${q(bx)},${q(by)}`;

  return {
    entityType: 'LINE',
    layer,
    handle,
    geomSignature,
    signature: `LINE|${layer}|${q(ax)},${q(ay)}|${q(bx)},${q(by)}`,
    primitive: { kind: 'line', x1: ax, y1: ay, x2: bx, y2: by },
  };
}

function buildCircleEntity(
  layer: string,
  cx: number,
  cy: number,
  r: number,
  handle?: string,
): RawParsedEntity {
  const geomSignature = `CIRCLE|${q(cx)},${q(cy)}|${q(r)}`;
  return {
    entityType: 'CIRCLE',
    layer,
    handle,
    geomSignature,
    signature: `CIRCLE|${layer}|${q(cx)},${q(cy)}|${q(r)}`,
    primitive: { kind: 'circle', cx, cy, r },
  };
}

function buildArcEntity(
  layer: string,
  cx: number,
  cy: number,
  r: number,
  startAngleDeg: number,
  endAngleDeg: number,
  handle?: string,
): RawParsedEntity {
  const geomSignature = `ARC|${q(cx)},${q(cy)}|${q(r)}|${q(startAngleDeg)}|${q(endAngleDeg)}`;
  return {
    entityType: 'ARC',
    layer,
    handle,
    geomSignature,
    signature: `ARC|${layer}|${q(cx)},${q(cy)}|${q(r)}|${q(startAngleDeg)}|${q(endAngleDeg)}`,
    primitive: { kind: 'arc', cx, cy, r, startAngleDeg, endAngleDeg },
  };
}

function buildPolylineEntity(
  entityType: string,
  layer: string,
  points: Array<{ x: number; y: number }>,
  closed: boolean,
  handle?: string,
): RawParsedEntity | null {
  if (points.length < 2) return null;
  const ptsKey = points.map((p) => `${q(p.x)},${q(p.y)}`).join(';');
  const geomSignature = `POLY|${closed ? '1' : '0'}|${ptsKey}`;
  return {
    entityType,
    layer,
    handle,
    geomSignature,
    signature: `POLY|${layer}|${closed ? '1' : '0'}|${ptsKey}`,
    primitive: { kind: 'polyline', points, closed },
  };
}

function buildTextEntity(
  entityType: string,
  layer: string,
  x: number,
  y: number,
  height: number,
  rotationDeg: number,
  rawText: string,
  handle?: string,
): RawParsedEntity | null {
  // Remove códigos de formatação MTEXT comuns (\P, {\f...;...}, \A1;, \H...;, etc.)
  const text = rawText
    .replace(/\\P/gi, ' ')
    .replace(/\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .replace(/%%[cC]/g, 'Ø')
    .replace(/%%[dD]/g, '°')
    .replace(/%%[pP]/g, '±')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 0.15;
  const safeRot = Number.isFinite(rotationDeg) ? rotationDeg : 0;
  const geomSignature = `${entityType}|${q(x)},${q(y)}|${q(safeHeight)}|${q(safeRot)}|${text}`;
  return {
    entityType,
    layer,
    handle,
    geomSignature,
    signature: `${entityType}|${layer}|${q(x)},${q(y)}|${q(safeHeight)}|${q(safeRot)}|${text}`,
    primitive: { kind: 'text', x, y, height: safeHeight, rotationDeg: safeRot, text },
  };
}

interface BulgeVertex {
  x: number;
  y: number;
  bulge: number;
}

function expandBulgePolyline(vertices: readonly BulgeVertex[], closed: boolean): Array<{ x: number; y: number }> {
  if (vertices.length < 2) return [];
  const out: Array<{ x: number; y: number }> = [];
  const segCount = closed ? vertices.length : vertices.length - 1;

  for (let idx = 0; idx < segCount; idx += 1) {
    const v1 = vertices[idx];
    const v2 = vertices[(idx + 1) % vertices.length];
    if (out.length === 0) {
      out.push({ x: v1.x, y: v1.y });
    }
    const bulge = v1.bulge;
    if (Math.abs(bulge) < 1e-5) {
      out.push({ x: v2.x, y: v2.y });
      continue;
    }

    const dx = v2.x - v1.x;
    const dy = v2.y - v1.y;
    const chord = Math.hypot(dx, dy);
    if (chord < 1e-6) {
      out.push({ x: v2.x, y: v2.y });
      continue;
    }

    const theta = 4 * Math.atan(bulge);
    const sinHalf = Math.sin(theta / 2);
    if (Math.abs(sinHalf) < 1e-6) {
      out.push({ x: v2.x, y: v2.y });
      continue;
    }
    const radius = Math.abs(chord / (2 * sinHalf));
    const halfChord = chord / 2;
    const sagittaOffset = Math.sqrt(Math.max(0, radius * radius - halfChord * halfChord));
    const dirSign = bulge >= 0 ? 1 : -1;
    const perpSign = Math.abs(theta) > Math.PI ? -dirSign : dirSign;
    const mx = (v1.x + v2.x) / 2;
    const my = (v1.y + v2.y) / 2;
    const nx = -dy / chord;
    const ny = dx / chord;
    const cx = mx + nx * sagittaOffset * perpSign;
    const cy = my + ny * sagittaOffset * perpSign;

    const startAng = Math.atan2(v1.y - cy, v1.x - cx);
    const steps = Math.max(4, Math.min(24, Math.ceil((Math.abs(theta) / (Math.PI * 2)) * 32)));
    for (let s = 1; s <= steps; s += 1) {
      const a = startAng + (theta * s) / steps;
      out.push({ x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) });
    }
  }
  return out;
}

function tessellateEllipse(
  cx: number,
  cy: number,
  mx: number,
  my: number,
  ratio: number,
  startParam: number,
  endParam: number,
): Array<{ x: number; y: number }> {
  const a = Math.hypot(mx, my);
  if (a < 1e-6 || ratio <= 0) return [];
  const b = a * ratio;
  const rot = Math.atan2(my, mx);
  const cosR = Math.cos(rot);
  const sinR = Math.sin(rot);
  let sweep = endParam - startParam;
  if (Math.abs(sweep) < 1e-5) sweep = Math.PI * 2;
  if (sweep < 0) sweep += Math.PI * 2;
  const steps = Math.max(12, Math.min(48, Math.ceil((sweep / (Math.PI * 2)) * 40)));
  const pts: Array<{ x: number; y: number }> = [];
  for (let s = 0; s <= steps; s += 1) {
    const t = startParam + (sweep * s) / steps;
    const lx = a * Math.cos(t);
    const ly = b * Math.sin(t);
    pts.push({
      x: cx + lx * cosR - ly * sinR,
      y: cy + lx * sinR + ly * cosR,
    });
  }
  return pts;
}

interface ParsedBlockItem {
  kind: 'entity';
  entity: RawParsedEntity;
}

interface ParsedBlockInsertRef {
  kind: 'insert';
  blockName: string;
  layer: string;
  x: number;
  y: number;
  sx: number;
  sy: number;
  rotDeg: number;
  cols: number;
  rows: number;
  colSpacing: number;
  rowSpacing: number;
  handle?: string;
}

type BlockMember = ParsedBlockItem | ParsedBlockInsertRef;

interface DxfBlockDef {
  name: string;
  baseX: number;
  baseY: number;
  members: BlockMember[];
}

interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

const IDENTITY_AFFINE: Affine2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function composeAffine(outer: Affine2D, inner: Affine2D): Affine2D {
  return {
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
    tx: outer.a * inner.tx + outer.c * inner.ty + outer.tx,
    ty: outer.b * inner.tx + outer.d * inner.ty + outer.ty,
  };
}

function applyAffine(m: Affine2D, x: number, y: number): { x: number; y: number } {
  return {
    x: m.a * x + m.c * y + m.tx,
    y: m.b * x + m.d * y + m.ty,
  };
}

function makeInsertAffine(
  baseX: number,
  baseY: number,
  insX: number,
  insY: number,
  sx: number,
  sy: number,
  rotDeg: number,
): Affine2D {
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // T(ins) * R(rot) * S(sx, sy) * T(-base)
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;
  return {
    a,
    b,
    c,
    d,
    tx: insX - (a * baseX + c * baseY),
    ty: insY - (b * baseX + d * baseY),
  };
}

function transformEntity(ent: RawParsedEntity, m: Affine2D, inheritedLayer: string): RawParsedEntity | null {
  const effectiveLayer = ent.layer === '0' && inheritedLayer !== '0' ? inheritedLayer : ent.layer;
  const p = ent.primitive;

  if (p.kind === 'line') {
    const p1 = applyAffine(m, p.x1, p.y1);
    const p2 = applyAffine(m, p.x2, p.y2);
    return buildLineEntity(effectiveLayer, p1.x, p1.y, p2.x, p2.y, ent.handle);
  }

  if (p.kind === 'circle') {
    const sx = Math.hypot(m.a, m.b);
    const sy = Math.hypot(m.c, m.d);
    if (Math.abs(sx - sy) < 1e-3) {
      const c = applyAffine(m, p.cx, p.cy);
      return buildCircleEntity(effectiveLayer, c.x, c.y, p.r * sx, ent.handle);
    }
    // Escala não-uniforme: converte círculo em polilinha fechada fiel
    const pts: Array<{ x: number; y: number }> = [];
    const segs = 32;
    for (let s = 0; s < segs; s += 1) {
      const ang = (s / segs) * Math.PI * 2;
      pts.push(applyAffine(m, p.cx + p.r * Math.cos(ang), p.cy + p.r * Math.sin(ang)));
    }
    return buildPolylineEntity('CIRCLE', effectiveLayer, pts, true, ent.handle);
  }

  if (p.kind === 'arc') {
    let sweep = p.endAngleDeg - p.startAngleDeg;
    while (sweep <= 0) sweep += 360;
    const segs = Math.max(8, Math.ceil((sweep / 360) * 32));
    const startRad = (p.startAngleDeg * Math.PI) / 180;
    const sweepRad = (sweep * Math.PI) / 180;
    const pts: Array<{ x: number; y: number }> = [];
    for (let s = 0; s <= segs; s += 1) {
      const ang = startRad + (sweepRad * s) / segs;
      pts.push(applyAffine(m, p.cx + p.r * Math.cos(ang), p.cy + p.r * Math.sin(ang)));
    }
    return buildPolylineEntity('ARC', effectiveLayer, pts, false, ent.handle);
  }

  if (p.kind === 'polyline') {
    const pts = p.points.map((pt) => applyAffine(m, pt.x, pt.y));
    return buildPolylineEntity(ent.entityType, effectiveLayer, pts, p.closed, ent.handle);
  }

  if (p.kind === 'text') {
    const pos = applyAffine(m, p.x, p.y);
    const scaleY = Math.hypot(m.c, m.d) || 1;
    const rotAdd = (Math.atan2(m.b, m.a) * 180) / Math.PI;
    return buildTextEntity(
      ent.entityType,
      effectiveLayer,
      pos.x,
      pos.y,
      p.height * scaleY,
      p.rotationDeg + rotAdd,
      p.text,
      ent.handle,
    );
  }

  return null;
}

function parseSingleEntityFromPairs(
  entityType: string,
  fields: readonly DxfPair[],
  pairs: readonly DxfPair[],
  cursorRef: { i: number },
): BlockMember | null {
  const layer = fields.find((f) => f.code === 8)?.value || '0';
  const handle = fields.find((f) => f.code === 5)?.value || undefined;

  if (entityType === 'LINE') {
    const x1 = Number(fields.find((f) => f.code === 10)?.value ?? 0);
    const y1 = Number(fields.find((f) => f.code === 20)?.value ?? 0);
    const x2 = Number(fields.find((f) => f.code === 11)?.value ?? 0);
    const y2 = Number(fields.find((f) => f.code === 21)?.value ?? 0);
    if ([x1, y1, x2, y2].every(Number.isFinite)) {
      return { kind: 'entity', entity: buildLineEntity(layer, x1, y1, x2, y2, handle) };
    }
    return null;
  }

  if (entityType === 'CIRCLE') {
    const cx = Number(fields.find((f) => f.code === 10)?.value ?? 0);
    const cy = Number(fields.find((f) => f.code === 20)?.value ?? 0);
    const r = Number(fields.find((f) => f.code === 40)?.value ?? 0);
    if ([cx, cy, r].every(Number.isFinite) && r > 0) {
      return { kind: 'entity', entity: buildCircleEntity(layer, cx, cy, r, handle) };
    }
    return null;
  }

  if (entityType === 'ARC') {
    const cx = Number(fields.find((f) => f.code === 10)?.value ?? 0);
    const cy = Number(fields.find((f) => f.code === 20)?.value ?? 0);
    const r = Number(fields.find((f) => f.code === 40)?.value ?? 0);
    const startAngle = Number(fields.find((f) => f.code === 50)?.value ?? 0);
    const endAngle = Number(fields.find((f) => f.code === 51)?.value ?? 360);
    if ([cx, cy, r, startAngle, endAngle].every(Number.isFinite) && r > 0) {
      return { kind: 'entity', entity: buildArcEntity(layer, cx, cy, r, startAngle, endAngle, handle) };
    }
    return null;
  }

  if (entityType === 'ELLIPSE') {
    const cx = Number(fields.find((f) => f.code === 10)?.value ?? 0);
    const cy = Number(fields.find((f) => f.code === 20)?.value ?? 0);
    const mx = Number(fields.find((f) => f.code === 11)?.value ?? 0);
    const my = Number(fields.find((f) => f.code === 21)?.value ?? 0);
    const ratio = Number(fields.find((f) => f.code === 40)?.value ?? 1);
    const startP = Number(fields.find((f) => f.code === 41)?.value ?? 0);
    const endP = Number(fields.find((f) => f.code === 42)?.value ?? Math.PI * 2);
    if ([cx, cy, mx, my, ratio, startP, endP].every(Number.isFinite)) {
      const pts = tessellateEllipse(cx, cy, mx, my, ratio, startP, endP);
      const built = buildPolylineEntity('ELLIPSE', layer, pts, false, handle);
      if (built) return { kind: 'entity', entity: built };
    }
    return null;
  }

  if (entityType === 'LWPOLYLINE') {
    const flags = Number.parseInt(fields.find((f) => f.code === 70)?.value ?? '0', 10);
    const closed = (flags & 1) === 1;
    const verts: BulgeVertex[] = [];
    let pendingX: number | null = null;
    for (const f of fields) {
      if (f.code === 10) {
        pendingX = Number(f.value);
      } else if (f.code === 20 && pendingX !== null) {
        const y = Number(f.value);
        if (Number.isFinite(pendingX) && Number.isFinite(y)) {
          verts.push({ x: pendingX, y, bulge: 0 });
        }
        pendingX = null;
      } else if (f.code === 42 && verts.length > 0) {
        const b = Number(f.value);
        if (Number.isFinite(b)) verts[verts.length - 1].bulge = b;
      }
    }
    const pts = expandBulgePolyline(verts, closed);
    const built = buildPolylineEntity('LWPOLYLINE', layer, pts, false, handle);
    if (built) return { kind: 'entity', entity: built };
    return null;
  }

  if (entityType === 'POLYLINE') {
    const flags = Number.parseInt(fields.find((f) => f.code === 70)?.value ?? '0', 10);
    const closed = (flags & 1) === 1;
    const verts: BulgeVertex[] = [];

    while (cursorRef.i < pairs.length) {
      if (pairs[cursorRef.i].code === 0 && pairs[cursorRef.i].value.toUpperCase() === 'SEQEND') {
        cursorRef.i += 1;
        while (cursorRef.i < pairs.length && pairs[cursorRef.i].code !== 0) cursorRef.i += 1;
        break;
      }
      if (pairs[cursorRef.i].code === 0 && pairs[cursorRef.i].value.toUpperCase() === 'VERTEX') {
        cursorRef.i += 1;
        let vx = 0;
        let vy = 0;
        let vBulge = 0;
        while (cursorRef.i < pairs.length && pairs[cursorRef.i].code !== 0) {
          if (pairs[cursorRef.i].code === 10) vx = Number(pairs[cursorRef.i].value);
          if (pairs[cursorRef.i].code === 20) vy = Number(pairs[cursorRef.i].value);
          if (pairs[cursorRef.i].code === 42) vBulge = Number(pairs[cursorRef.i].value);
          cursorRef.i += 1;
        }
        if (Number.isFinite(vx) && Number.isFinite(vy)) {
          verts.push({ x: vx, y: vy, bulge: Number.isFinite(vBulge) ? vBulge : 0 });
        }
      } else {
        break;
      }
    }

    const pts = expandBulgePolyline(verts, closed);
    const built = buildPolylineEntity('POLYLINE', layer, pts, false, handle);
    if (built) return { kind: 'entity', entity: built };
    return null;
  }

  if (entityType === 'SPLINE' || entityType === 'LEADER') {
    const pts: Array<{ x: number; y: number }> = [];
    let pendingX: number | null = null;
    for (const f of fields) {
      if (f.code === 10) pendingX = Number(f.value);
      else if (f.code === 20 && pendingX !== null) {
        const y = Number(f.value);
        if (Number.isFinite(pendingX) && Number.isFinite(y)) pts.push({ x: pendingX, y });
        pendingX = null;
      }
    }
    const built = buildPolylineEntity(entityType, layer, pts, false, handle);
    if (built) return { kind: 'entity', entity: built };
    return null;
  }

  if (entityType === 'SOLID' || entityType === 'TRACE' || entityType === '3DFACE') {
    const x1 = Number(fields.find((f) => f.code === 10)?.value ?? NaN);
    const y1 = Number(fields.find((f) => f.code === 20)?.value ?? NaN);
    const x2 = Number(fields.find((f) => f.code === 11)?.value ?? NaN);
    const y2 = Number(fields.find((f) => f.code === 21)?.value ?? NaN);
    const x3 = Number(fields.find((f) => f.code === 12)?.value ?? NaN);
    const y3 = Number(fields.find((f) => f.code === 22)?.value ?? NaN);
    const x4 = Number(fields.find((f) => f.code === 13)?.value ?? x3);
    const y4 = Number(fields.find((f) => f.code === 23)?.value ?? y3);
    if ([x1, y1, x2, y2, x3, y3, x4, y4].every(Number.isFinite)) {
      // DXF SOLID usa ordem bowtie (1, 2, 4, 3) para o contorno externo
      const pts =
        entityType === '3DFACE'
          ? [{ x: x1, y: y1 }, { x: x2, y: y2 }, { x: x3, y: y3 }, { x: x4, y: y4 }]
          : [{ x: x1, y: y1 }, { x: x2, y: y2 }, { x: x4, y: y4 }, { x: x3, y: y3 }];
      const built = buildPolylineEntity(entityType, layer, pts, true, handle);
      if (built) return { kind: 'entity', entity: built };
    }
    return null;
  }

  if (entityType === 'TEXT' || entityType === 'MTEXT' || entityType === 'ATTRIB') {
    const x = Number(fields.find((f) => f.code === 10)?.value ?? NaN);
    const y = Number(fields.find((f) => f.code === 20)?.value ?? NaN);
    const height = Number(fields.find((f) => f.code === 40)?.value ?? 2.5);
    const rotDeg = Number(fields.find((f) => f.code === 50)?.value ?? 0);
    const textVal = fields
      .filter((f) => f.code === 1 || f.code === 3)
      .map((f) => f.value)
      .join('');
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const built = buildTextEntity(entityType, layer, x, y, height, rotDeg, textVal, handle);
      if (built) return { kind: 'entity', entity: built };
    }
    return null;
  }

  if (entityType === 'INSERT') {
    const blockName = fields.find((f) => f.code === 2)?.value ?? '';
    const x = Number(fields.find((f) => f.code === 10)?.value ?? 0);
    const y = Number(fields.find((f) => f.code === 20)?.value ?? 0);
    const sx = Number(fields.find((f) => f.code === 41)?.value ?? 1) || 1;
    const sy = Number(fields.find((f) => f.code === 42)?.value ?? 1) || 1;
    const rotDeg = Number(fields.find((f) => f.code === 50)?.value ?? 0) || 0;
    const cols = Math.max(1, Number.parseInt(fields.find((f) => f.code === 70)?.value ?? '1', 10) || 1);
    const rows = Math.max(1, Number.parseInt(fields.find((f) => f.code === 71)?.value ?? '1', 10) || 1);
    const colSpacing = Number(fields.find((f) => f.code === 44)?.value ?? 0) || 0;
    const rowSpacing = Number(fields.find((f) => f.code === 45)?.value ?? 0) || 0;
    if (blockName && Number.isFinite(x) && Number.isFinite(y)) {
      return {
        kind: 'insert',
        blockName,
        layer,
        x,
        y,
        sx,
        sy,
        rotDeg,
        cols,
        rows,
        colSpacing,
        rowSpacing,
        handle,
      };
    }
    return null;
  }

  if (entityType === 'DIMENSION') {
    const blockName = fields.find((f) => f.code === 2)?.value ?? '';
    if (blockName) {
      return {
        kind: 'insert',
        blockName,
        layer,
        x: 0,
        y: 0,
        sx: 1,
        sy: 1,
        rotDeg: 0,
        cols: 1,
        rows: 1,
        colSpacing: 0,
        rowSpacing: 0,
        handle,
      };
    }
    return null;
  }

  return null;
}

/**
 * Extrai entidades reais de um DXF ASCII incluindo BLOCKS + expansão recursiva
 * de INSERT/DIMENSION com posição, escala e rotação (zero asteriscos/marcadores).
 */
export function parseDxfEntities(dxfText: string): {
  entities: RawParsedEntity[];
  layers: Set<string>;
} {
  const pairs = tokenizeDxf(dxfText);
  const blocks = new Map<string, DxfBlockDef>();
  const topMembers: BlockMember[] = [];

  let section: 'NONE' | 'BLOCKS' | 'ENTITIES' = 'NONE';
  let currentBlock: DxfBlockDef | null = null;
  const cursor = { i: 0 };

  while (cursor.i < pairs.length) {
    const pair = pairs[cursor.i];

    if (pair.code === 0 && pair.value === 'SECTION') {
      const next = pairs[cursor.i + 1];
      const secName = next && next.code === 2 ? next.value.toUpperCase() : '';
      if (secName === 'BLOCKS') section = 'BLOCKS';
      else if (secName === 'ENTITIES') section = 'ENTITIES';
      else section = 'NONE';
      cursor.i += 2;
      continue;
    }

    if (pair.code === 0 && pair.value === 'ENDSEC') {
      if (currentBlock) {
        blocks.set(currentBlock.name.toUpperCase(), currentBlock);
        currentBlock = null;
      }
      section = 'NONE';
      cursor.i += 1;
      continue;
    }

    if (section === 'NONE' || pair.code !== 0) {
      cursor.i += 1;
      continue;
    }

    const entityType = pair.value.toUpperCase();
    cursor.i += 1;

    const fields: DxfPair[] = [];
    while (cursor.i < pairs.length && pairs[cursor.i].code !== 0) {
      fields.push(pairs[cursor.i]);
      cursor.i += 1;
    }

    if (section === 'BLOCKS') {
      if (entityType === 'BLOCK') {
        const name = fields.find((f) => f.code === 2)?.value ?? '';
        const baseX = Number(fields.find((f) => f.code === 10)?.value ?? 0) || 0;
        const baseY = Number(fields.find((f) => f.code === 20)?.value ?? 0) || 0;
        currentBlock = name ? { name, baseX, baseY, members: [] } : null;
        continue;
      }
      if (entityType === 'ENDBLK') {
        if (currentBlock) {
          blocks.set(currentBlock.name.toUpperCase(), currentBlock);
          currentBlock = null;
        }
        continue;
      }
      if (currentBlock) {
        const parsed = parseSingleEntityFromPairs(entityType, fields, pairs, cursor);
        if (parsed) currentBlock.members.push(parsed);
      }
      continue;
    }

    if (section === 'ENTITIES') {
      // Ignora entidades exclusivas de Paper Space (code 67 = 1) para manter foco na planta Model Space
      const isPaperSpace = fields.find((f) => f.code === 67)?.value === '1';
      if (isPaperSpace) continue;
      const parsed = parseSingleEntityFromPairs(entityType, fields, pairs, cursor);
      if (parsed) topMembers.push(parsed);
    }
  }

  const entities: RawParsedEntity[] = [];
  const layers = new Set<string>();
  const MAX_INSERT_DEPTH = 8;
  const MAX_EXPANDED_ENTITIES = 300_000;

  const expandMembers = (
    members: readonly BlockMember[],
    parentAffine: Affine2D,
    inheritedLayer: string,
    depth: number,
  ): void => {
    if (depth > MAX_INSERT_DEPTH || entities.length >= MAX_EXPANDED_ENTITIES) return;
    for (const member of members) {
      if (entities.length >= MAX_EXPANDED_ENTITIES) break;
      if (member.kind === 'entity') {
        const finalEnt =
          depth === 0
            ? member.entity
            : transformEntity(member.entity, parentAffine, inheritedLayer);
        if (finalEnt) {
          layers.add(finalEnt.layer);
          entities.push(finalEnt);
        }
        continue;
      }

      const blk = blocks.get(member.blockName.toUpperCase());
      if (!blk || blk.members.length === 0) {
        // Bloco ausente ou vazio: nunca gera marcador/asterisco
        continue;
      }

      const effLayer = member.layer === '0' ? inheritedLayer : member.layer;
      const rad = (member.rotDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const maxCols = Math.min(member.cols, 20);
      const maxRows = Math.min(member.rows, 20);

      for (let r = 0; r < maxRows; r += 1) {
        for (let c = 0; c < maxCols; c += 1) {
          const lx = c * member.colSpacing;
          const ly = r * member.rowSpacing;
          const insX = member.x + lx * cos - ly * sin;
          const insY = member.y + lx * sin + ly * cos;
          const localAffine = makeInsertAffine(
            blk.baseX,
            blk.baseY,
            insX,
            insY,
            member.sx,
            member.sy,
            member.rotDeg,
          );
          const nextAffine = depth === 0 ? localAffine : composeAffine(parentAffine, localAffine);
          expandMembers(blk.members, nextAffine, effLayer, depth + 1);
        }
      }
    }
  };

  expandMembers(topMembers, IDENTITY_AFFINE, '0', 0);

  return { entities, layers };
}

function expandBoundsForPrimitive(bounds: CadBounds, prim: CadDiffPrimitive): void {
  const push = (x: number, y: number) => {
    if (x < bounds.minX) bounds.minX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y > bounds.maxY) bounds.maxY = y;
  };

  switch (prim.kind) {
    case 'line':
      push(prim.x1, prim.y1);
      push(prim.x2, prim.y2);
      break;
    case 'circle':
    case 'arc':
      push(prim.cx - prim.r, prim.cy - prim.r);
      push(prim.cx + prim.r, prim.cy + prim.r);
      break;
    case 'polyline':
      for (const p of prim.points) push(p.x, p.y);
      break;
    case 'text':
      push(prim.x, prim.y);
      push(prim.x + prim.text.length * prim.height * 0.65, prim.y + prim.height);
      break;
  }
}

/**
 * Compara dois arquivos DXF (Base vs. Alvo) retornando entidades adicionadas,
 * removidas e inalteradas, estatísticas por camada e bounding box global.
 */
export async function compareCadFiles(
  baseFile: File,
  targetFile: File,
): Promise<CadCompareResult> {
  const [baseBuf, targetBuf] = await Promise.all([
    baseFile.arrayBuffer(),
    targetFile.arrayBuffer(),
  ]);

  if (baseBuf.byteLength === 0 || targetBuf.byteLength === 0) {
    throw new Error('Um dos arquivos CAD selecionados está vazio.');
  }

  if (isBinaryDwgHeader(baseBuf) || isBinaryDwgHeader(targetBuf)) {
    throw new Error(
      'Comparação geométrica direta suporta arquivos DXF ASCII. Converta/exporte a revisão DWG para DXF (ou PDF) para comparar entidades.',
    );
  }

  const decoder = new TextDecoder('utf-8');
  const baseText = decoder.decode(baseBuf);
  const targetText = decoder.decode(targetBuf);

  if (!baseText.includes('ENTITIES') || !targetText.includes('ENTITIES')) {
    throw new Error(
      'Um dos arquivos não contém uma seção ENTITIES válida de DXF. Verifique se o arquivo não está corrompido.',
    );
  }

  return compareDxfTexts(baseText, targetText, baseFile.name, targetFile.name);
}

export function compareDxfTexts(
  baseText: string,
  targetText: string,
  baseName: string,
  targetName: string,
): CadCompareResult {
  const baseParsed = parseDxfEntities(baseText);
  const targetParsed = parseDxfEntities(targetText);

  // Multiset por assinatura para lidar com entidades duplicadas com precisão
  const baseBuckets = new Map<string, RawParsedEntity[]>();
  for (const ent of baseParsed.entities) {
    const list = baseBuckets.get(ent.signature);
    if (list) list.push(ent);
    else baseBuckets.set(ent.signature, [ent]);
  }

  const added: CadDiffEntity[] = [];
  const removed: CadDiffEntity[] = [];
  const modified: CadDiffEntity[] = [];
  const unchanged: CadDiffEntity[] = [];
  const unmatchedTarget: RawParsedEntity[] = [];
  let seq = 0;

  // Passo 1: correspondência exata (tipo + camada + geometria) -> Inalterados (=)
  for (const ent of targetParsed.entities) {
    const bucket = baseBuckets.get(ent.signature);
    if (bucket && bucket.length > 0) {
      bucket.pop();
      unchanged.push({
        id: `u-${++seq}`,
        entityType: ent.entityType,
        layer: ent.layer,
        signature: ent.signature,
        primitive: ent.primitive,
        status: 'unchanged',
      });
    } else {
      unmatchedTarget.push(ent);
    }
  }

  // Passo 2: correspondência de Modificados (~) por DXF handle ou mesma geometria em outra camada
  const remainingBase: RawParsedEntity[] = [];
  for (const list of baseBuckets.values()) {
    for (const ent of list) remainingBase.push(ent);
  }

  const baseByHandle = new Map<string, number>();
  const baseByGeom = new Map<string, number[]>();
  const consumedBase = new Uint8Array(remainingBase.length);

  for (let idx = 0; idx < remainingBase.length; idx += 1) {
    const b = remainingBase[idx];
    if (b.handle) {
      const key = `${b.entityType}|${b.handle}`;
      if (!baseByHandle.has(key)) baseByHandle.set(key, idx);
    }
    const gList = baseByGeom.get(b.geomSignature);
    if (gList) gList.push(idx);
    else baseByGeom.set(b.geomSignature, [idx]);
  }

  for (const ent of unmatchedTarget) {
    let matchedIdx = -1;
    if (ent.handle) {
      const hIdx = baseByHandle.get(`${ent.entityType}|${ent.handle}`);
      if (hIdx !== undefined && consumedBase[hIdx] === 0) {
        matchedIdx = hIdx;
      }
    }
    if (matchedIdx < 0) {
      const gList = baseByGeom.get(ent.geomSignature);
      if (gList) {
        while (gList.length > 0) {
          const candidate = gList.pop()!;
          if (consumedBase[candidate] === 0) {
            matchedIdx = candidate;
            break;
          }
        }
      }
    }

    if (matchedIdx >= 0) {
      consumedBase[matchedIdx] = 1;
      modified.push({
        id: `m-${++seq}`,
        entityType: ent.entityType,
        layer: ent.layer,
        signature: ent.signature,
        primitive: ent.primitive,
        status: 'modified',
      });
    } else {
      added.push({
        id: `a-${++seq}`,
        entityType: ent.entityType,
        layer: ent.layer,
        signature: ent.signature,
        primitive: ent.primitive,
        status: 'added',
      });
    }
  }

  for (let idx = 0; idx < remainingBase.length; idx += 1) {
    if (consumedBase[idx] === 1) continue;
    const ent = remainingBase[idx];
    removed.push({
      id: `r-${++seq}`,
      entityType: ent.entityType,
      layer: ent.layer,
      signature: ent.signature,
      primitive: ent.primitive,
      status: 'removed',
    });
  }

  const allEntities = [...unchanged, ...modified, ...removed, ...added];

  // Estatísticas e bounding boxes por camada
  const allLayers = new Set<string>([...baseParsed.layers, ...targetParsed.layers]);
  const addedLayers: string[] = [];
  const removedLayers: string[] = [];
  const layerStatsMap = new Map<string, CadLayerDiffStat>();
  const layerAllBoundsMap = new Map<string, CadBounds>();
  const layerChangeBoundsMap = new Map<string, CadBounds>();

  const createEmptyBounds = (): CadBounds => ({
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
  });

  for (const layer of allLayers) {
    const inBase = baseParsed.layers.has(layer);
    const inTarget = targetParsed.layers.has(layer);
    if (!inBase && inTarget) addedLayers.push(layer);
    if (inBase && !inTarget) removedLayers.push(layer);

    layerStatsMap.set(layer, {
      layer,
      added: 0,
      removed: 0,
      modified: 0,
      unchanged: 0,
      status: !inBase ? 'added' : !inTarget ? 'removed' : 'unchanged',
      changeBounds: null,
      layerBounds: null,
    });
    layerAllBoundsMap.set(layer, createEmptyBounds());
    layerChangeBoundsMap.set(layer, createEmptyBounds());
  }

  for (const ent of allEntities) {
    const stat = layerStatsMap.get(ent.layer);
    if (!stat) continue;
    if (ent.status === 'added') stat.added += 1;
    else if (ent.status === 'removed') stat.removed += 1;
    else if (ent.status === 'modified') stat.modified += 1;
    else stat.unchanged += 1;

    const lb = layerAllBoundsMap.get(ent.layer);
    if (lb) expandBoundsForPrimitive(lb, ent.primitive);
    if (ent.status !== 'unchanged') {
      const cb = layerChangeBoundsMap.get(ent.layer);
      if (cb) expandBoundsForPrimitive(cb, ent.primitive);
    }
  }

  const layerStats = Array.from(layerStatsMap.values()).map((stat) => {
    const lb = layerAllBoundsMap.get(stat.layer);
    const cb = layerChangeBoundsMap.get(stat.layer);
    const hasChanges = stat.added > 0 || stat.removed > 0 || stat.modified > 0;
    const nextStatus =
      stat.status === 'unchanged' && hasChanges ? ('modified' as const) : stat.status;
    return {
      ...stat,
      status: nextStatus,
      layerBounds: lb && Number.isFinite(lb.minX) ? lb : null,
      changeBounds: cb && Number.isFinite(cb.minX) ? cb : null,
    };
  });
  layerStats.sort((a, b) => {
    const aChanges = a.added + a.removed + a.modified;
    const bChanges = b.added + b.removed + b.modified;
    if (aChanges > 0 && bChanges === 0) return -1;
    if (bChanges > 0 && aChanges === 0) return 1;
    if (aChanges !== bChanges) return bChanges - aChanges;
    return a.layer.localeCompare(b.layer);
  });

  const bounds: CadBounds = createEmptyBounds();

  for (const ent of allEntities) {
    expandBoundsForPrimitive(bounds, ent.primitive);
  }

  if (!Number.isFinite(bounds.minX)) {
    bounds.minX = 0;
    bounds.minY = 0;
    bounds.maxX = 100;
    bounds.maxY = 100;
  }

  const changedLayersCount = layerStats.filter((l) => l.status !== 'unchanged').length;

  return {
    format: 'dxf',
    baseName,
    targetName,
    added,
    removed,
    modified,
    unchanged,
    allEntities,
    addedLayers: addedLayers.sort(),
    removedLayers: removedLayers.sort(),
    layerStats,
    bounds,
    summary: {
      baseTotal: baseParsed.entities.length,
      targetTotal: targetParsed.entities.length,
      addedCount: added.length,
      removedCount: removed.length,
      modifiedCount: modified.length,
      unchangedCount: unchanged.length,
      changedLayersCount,
    },
  };
}

// ── Comparativo de PDF (Carregamento Lazy de pdfjs-dist) ─────────────────────

interface PdfCompareDocHandle {
  numPages: number;
  getPage(pageNumber: number): Promise<{
    getViewport(params: { scale: number }): { width: number; height: number };
    render(params: {
      canvasContext: CanvasRenderingContext2D;
      viewport: { width: number; height: number };
    }): { promise: Promise<void> };
  }>;
  destroy(): Promise<void>;
}

export interface PdfCompareSession {
  baseName: string;
  targetName: string;
  basePageCount: number;
  targetPageCount: number;
  maxPages: number;
  renderPage(pageNumber: number, scale?: number): Promise<PdfPageDiffRender>;
  destroy(): Promise<void>;
}

export interface PdfPageDiffRender {
  pageNumber: number;
  width: number;
  height: number;
  baseCanvas: HTMLCanvasElement;
  targetCanvas: HTMLCanvasElement;
  diffCanvas: HTMLCanvasElement;
  baseMissing: boolean;
  targetMissing: boolean;
  changedPixelCount: number;
  changedPercent: number;
}

async function renderSinglePdfPage(
  doc: PdfCompareDocHandle | null,
  pageNumber: number,
  scale: number,
): Promise<HTMLCanvasElement | null> {
  if (!doc || pageNumber < 1 || pageNumber > doc.numPages) return null;
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Falha ao obter contexto 2D para renderização da página PDF.');
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

function padCanvasToSize(
  source: HTMLCanvasElement | null,
  width: number,
  height: number,
): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = width;
  out.height = height;
  const ctx = out.getContext('2d');
  if (!ctx) return out;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  if (source) {
    ctx.drawImage(source, 0, 0);
  }
  return out;
}

/**
 * Abre uma sessão de comparação entre dois arquivos PDF (Base vs. Alvo).
 * Usa `loadPdfJsLazy()` para manter `pdfjs-dist` fora do bundle inicial.
 */
export async function createPdfCompareSession(
  baseFile: File,
  targetFile: File,
): Promise<PdfCompareSession> {
  const [baseBuf, targetBuf] = await Promise.all([
    baseFile.arrayBuffer(),
    targetFile.arrayBuffer(),
  ]);

  if (baseBuf.byteLength === 0) {
    throw new Error(`O arquivo PDF base "${baseFile.name}" está vazio.`);
  }
  if (targetBuf.byteLength === 0) {
    throw new Error(`O arquivo PDF alvo "${targetFile.name}" está vazio.`);
  }

  const pdfjs = await loadPdfJsLazy();

  let baseDoc: PdfCompareDocHandle;
  try {
    const task = pdfjs.getDocument({ data: new Uint8Array(baseBuf) });
    baseDoc = (await task.promise) as unknown as PdfCompareDocHandle;
  } catch (err) {
    const info = classifyPdfError(err, baseFile.name);
    throw new Error(`${info.title}: ${info.message}`);
  }

  let targetDoc: PdfCompareDocHandle;
  try {
    const task = pdfjs.getDocument({ data: new Uint8Array(targetBuf) });
    targetDoc = (await task.promise) as unknown as PdfCompareDocHandle;
  } catch (err) {
    await baseDoc.destroy().catch(() => {});
    const info = classifyPdfError(err, targetFile.name);
    throw new Error(`${info.title}: ${info.message}`);
  }

  const basePageCount = baseDoc.numPages;
  const targetPageCount = targetDoc.numPages;
  const maxPages = Math.max(basePageCount, targetPageCount);

  return {
    baseName: baseFile.name,
    targetName: targetFile.name,
    basePageCount,
    targetPageCount,
    maxPages,

    async renderPage(pageNumber: number, scale = 1.25): Promise<PdfPageDiffRender> {
      const [rawBase, rawTarget] = await Promise.all([
        renderSinglePdfPage(baseDoc, pageNumber, scale),
        renderSinglePdfPage(targetDoc, pageNumber, scale),
      ]);

      const width = Math.max(rawBase?.width ?? 1, rawTarget?.width ?? 1);
      const height = Math.max(rawBase?.height ?? 1, rawTarget?.height ?? 1);

      const baseCanvas = padCanvasToSize(rawBase, width, height);
      const targetCanvas = padCanvasToSize(rawTarget, width, height);

      const diffCanvas = document.createElement('canvas');
      diffCanvas.width = width;
      diffCanvas.height = height;

      const baseCtx = baseCanvas.getContext('2d');
      const targetCtx = targetCanvas.getContext('2d');
      const diffCtx = diffCanvas.getContext('2d');

      let changedPixelCount = 0;
      let totalContentPixels = 0;

      if (baseCtx && targetCtx && diffCtx) {
        const baseData = baseCtx.getImageData(0, 0, width, height).data;
        const targetData = targetCtx.getImageData(0, 0, width, height).data;
        const diffImg = diffCtx.createImageData(width, height);
        const out = diffImg.data;

        const diffThreshold = 28;
        const inkThreshold = 240;

        for (let idx = 0; idx < baseData.length; idx += 4) {
          const bLum = (baseData[idx] + baseData[idx + 1] + baseData[idx + 2]) / 3;
          const tLum = (targetData[idx] + targetData[idx + 1] + targetData[idx + 2]) / 3;

          const baseHasInk = bLum < inkThreshold;
          const targetHasInk = tLum < inkThreshold;
          if (baseHasInk || targetHasInk) {
            totalContentPixels += 1;
          }

          const delta = Math.abs(bLum - tLum);
          if (delta > diffThreshold) {
            changedPixelCount += 1;
            if (bLum < tLum) {
              // Removido (presente na Base, ausente no Alvo) → Vermelho
              out[idx] = 239;
              out[idx + 1] = 68;
              out[idx + 2] = 68;
              out[idx + 3] = 235;
            } else {
              // Adicionado (presente no Alvo, ausente na Base) → Verde
              out[idx] = 34;
              out[idx + 1] = 197;
              out[idx + 2] = 94;
              out[idx + 3] = 235;
            }
          } else if (baseHasInk) {
            // Inalterado com conteúdo → Cinza neutro suavizado
            out[idx] = 148;
            out[idx + 1] = 163;
            out[idx + 2] = 184;
            out[idx + 3] = 200;
          } else {
            // Fundo branco
            out[idx] = 255;
            out[idx + 1] = 255;
            out[idx + 2] = 255;
            out[idx + 3] = 255;
          }
        }

        diffCtx.putImageData(diffImg, 0, 0);
      }

      const denom = Math.max(1, totalContentPixels);
      const changedPercent = Math.min(100, (changedPixelCount / denom) * 100);

      return {
        pageNumber,
        width,
        height,
        baseCanvas,
        targetCanvas,
        diffCanvas,
        baseMissing: rawBase === null,
        targetMissing: rawTarget === null,
        changedPixelCount,
        changedPercent,
      };
    },

    async destroy(): Promise<void> {
      await Promise.allSettled([baseDoc.destroy(), targetDoc.destroy()]);
    },
  };
}
