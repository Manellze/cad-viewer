import {
  formatScaledValue,
  toRealUnits,
  type MeasurementScaleState,
  type MeasurementUnit
} from './measurementScale'

export type MeasureMode = 'distance' | 'polyline' | 'area' | 'angle' | 'radial'

export interface Point2DLike {
  x: number
  y: number
}

export interface AngleMetrics {
  angleDeg: number | null
  supplementaryDeg: number | null
  valid: boolean
}

export interface RadialMetrics {
  kind: 'circle' | 'arc'
  rawRadius: number
  rawDiameter: number
  rawCircumference: number
  rawArcLength: number | null
  sweepDeg: number | null
  radius: number
  diameter: number
  circumference: number
  arcLength: number | null
  unit: MeasurementUnit
  scaleFactor: number
}

export interface DistanceDeltas {
  deltaX: number
  deltaY: number
  distance: number
}

export interface ScaledDistanceMetrics {
  rawDistance: number
  rawDeltaX: number
  rawDeltaY: number
  distance: number
  deltaX: number
  deltaY: number
  unit: MeasurementUnit
  scaleFactor: number
}

export interface ScaledPolylineMetrics {
  rawLength: number
  length: number
  segmentCount: number
  vertexCount: number
  unit: MeasurementUnit
  scaleFactor: number
}

export interface ScaledAreaMetrics {
  rawArea: number
  rawPerimeter: number
  area: number
  perimeter: number
  vertexCount: number
  unit: MeasurementUnit
  scaleFactor: number
}

export function euclideanDistance(a: Point2DLike, b: Point2DLike): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const dist = Math.hypot(dx, dy)
  return Number.isFinite(dist) ? dist : 0
}

export function computeDeltas(a: Point2DLike, b: Point2DLike): DistanceDeltas {
  const deltaX = Number.isFinite(b.x - a.x) ? b.x - a.x : 0
  const deltaY = Number.isFinite(b.y - a.y) ? b.y - a.y : 0
  const distance = Math.hypot(deltaX, deltaY)
  return {
    deltaX,
    deltaY,
    distance: Number.isFinite(distance) ? distance : 0
  }
}

/**
 * Total length of an open polyline defined by an ordered sequence of 2D points.
 */
export function polylineLength(points: readonly Point2DLike[]): number {
  if (points.length < 2) {
    return 0
  }
  let total = 0
  for (let i = 1; i < points.length; i += 1) {
    total += euclideanDistance(points[i - 1], points[i])
  }
  return Number.isFinite(total) ? total : 0
}

/**
 * Total perimeter of a closed polygon (closes last vertex back to first when >= 3 vertices).
 */
export function polygonPerimeter(points: readonly Point2DLike[]): number {
  if (points.length < 2) {
    return 0
  }
  const openLen = polylineLength(points)
  if (points.length < 3) {
    return openLen
  }
  const closing = euclideanDistance(points[points.length - 1], points[0])
  const total = openLen + closing
  return Number.isFinite(total) ? total : 0
}

/**
 * Polygon area computed via the shoelace formula: `Math.abs(sum) / 2`.
 */
export function polygonArea(points: readonly Point2DLike[]): number {
  const n = points.length
  if (n < 3) {
    return 0
  }
  let sum = 0
  for (let i = 0; i < n; i += 1) {
    const curr = points[i]
    const next = points[(i + 1) % n]
    sum += curr.x * next.y - next.x * curr.y
  }
  const area = Math.abs(sum) / 2
  return Number.isFinite(area) ? area : 0
}

/**
 * Computes a stable label anchor point (area-weighted centroid with vertex-average fallback).
 */
export function polygonCentroid(points: readonly Point2DLike[]): Point2DLike {
  const n = points.length
  if (n === 0) {
    return { x: 0, y: 0 }
  }
  if (n < 3) {
    let sx = 0
    let sy = 0
    for (const pt of points) {
      sx += pt.x
      sy += pt.y
    }
    return { x: sx / n, y: sy / n }
  }

  let signedArea2 = 0
  let cx = 0
  let cy = 0
  for (let i = 0; i < n; i += 1) {
    const p0 = points[i]
    const p1 = points[(i + 1) % n]
    const cross = p0.x * p1.y - p1.x * p0.y
    signedArea2 += cross
    cx += (p0.x + p1.x) * cross
    cy += (p0.y + p1.y) * cross
  }

  if (Math.abs(signedArea2) > 1e-9) {
    const x = cx / (3 * signedArea2)
    const y = cy / (3 * signedArea2)
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return { x, y }
    }
  }

  let sx = 0
  let sy = 0
  for (const pt of points) {
    sx += pt.x
    sy += pt.y
  }
  return { x: sx / n, y: sy / n }
}

export function measureDistanceScaled(
  p1: Point2DLike,
  p2: Point2DLike,
  scale: Readonly<MeasurementScaleState>
): ScaledDistanceMetrics {
  const raw = computeDeltas(p1, p2)
  return {
    rawDistance: raw.distance,
    rawDeltaX: raw.deltaX,
    rawDeltaY: raw.deltaY,
    distance: toRealUnits(raw.distance, scale.scaleFactor),
    deltaX: toRealUnits(raw.deltaX, scale.scaleFactor),
    deltaY: toRealUnits(raw.deltaY, scale.scaleFactor),
    unit: scale.unit,
    scaleFactor: scale.scaleFactor
  }
}

export function measurePolylineScaled(
  points: readonly Point2DLike[],
  scale: Readonly<MeasurementScaleState>
): ScaledPolylineMetrics {
  const rawLength = polylineLength(points)
  return {
    rawLength,
    length: toRealUnits(rawLength, scale.scaleFactor),
    segmentCount: Math.max(0, points.length - 1),
    vertexCount: points.length,
    unit: scale.unit,
    scaleFactor: scale.scaleFactor
  }
}

export function measureAreaScaled(
  points: readonly Point2DLike[],
  scale: Readonly<MeasurementScaleState>
): ScaledAreaMetrics {
  const rawArea = polygonArea(points)
  const rawPerimeter = polygonPerimeter(points)
  const factor = Number.isFinite(scale.scaleFactor) && scale.scaleFactor > 0 ? scale.scaleFactor : 1
  return {
    rawArea,
    rawPerimeter,
    area: rawArea * factor * factor,
    perimeter: rawPerimeter * factor,
    vertexCount: points.length,
    unit: scale.unit,
    scaleFactor: factor
  }
}

export function formatLinearValue(
  scaledValue: number,
  unit: MeasurementUnit,
  decimals = 3
): string {
  return formatScaledValue(scaledValue, unit, decimals)
}

export function formatAreaValue(
  scaledArea: number,
  unit: MeasurementUnit,
  decimals = 3
): string {
  const suffix = unit === 'unit' ? 'u²' : `${unit}²`
  if (!Number.isFinite(scaledArea)) {
    return `0.000 ${suffix}`
  }
  const normalized = Math.abs(scaledArea) < 0.0005 ? 0 : scaledArea
  return `${normalized.toFixed(decimals)} ${suffix}`
}

/**
 * Interior angle in degrees (0°..180°) formed by `p1 -> vertex -> p2` via dot product.
 * Returns `null` when either leg has zero length.
 */
export function angleBetweenPointsDeg(
  p1: Point2DLike,
  vertex: Point2DLike,
  p2: Point2DLike
): number | null {
  const ux = p1.x - vertex.x
  const uy = p1.y - vertex.y
  const vx = p2.x - vertex.x
  const vy = p2.y - vertex.y

  const lenU = Math.hypot(ux, uy)
  const lenV = Math.hypot(vx, vy)
  if (!Number.isFinite(lenU) || !Number.isFinite(lenV) || lenU <= 1e-9 || lenV <= 1e-9) {
    return null
  }

  const dot = ux * vx + uy * vy
  const cosTheta = Math.max(-1, Math.min(1, dot / (lenU * lenV)))
  const deg = (Math.acos(cosTheta) * 180) / Math.PI
  return Number.isFinite(deg) ? deg : null
}

export function measureAngle(
  p1: Point2DLike,
  vertex: Point2DLike,
  p2: Point2DLike
): AngleMetrics {
  const angleDeg = angleBetweenPointsDeg(p1, vertex, p2)
  if (angleDeg === null) {
    return {
      angleDeg: null,
      supplementaryDeg: null,
      valid: false
    }
  }
  return {
    angleDeg,
    supplementaryDeg: 180 - angleDeg,
    valid: true
  }
}

export function formatAngleValue(angleDeg: number | null, decimals = 2): string {
  if (angleDeg === null || !Number.isFinite(angleDeg)) {
    return '—'
  }
  const normalized = Math.abs(angleDeg) < 0.005 ? 0 : angleDeg
  return `${normalized.toFixed(decimals)}°`
}

/**
 * Computes scaled radial metrics (radius, diameter, circumference, and arc length when `sweepRad` is given).
 */
export function measureRadialScaled(
  rawRadius: number,
  scale: Readonly<MeasurementScaleState>,
  sweepRad?: number
): RadialMetrics {
  const safeRadius = Number.isFinite(rawRadius) && rawRadius > 0 ? rawRadius : 0
  const rawDiameter = safeRadius * 2
  const rawCircumference = 2 * Math.PI * safeRadius

  let normalizedSweep: number | null = null
  if (typeof sweepRad === 'number' && Number.isFinite(sweepRad) && Math.abs(sweepRad) > 1e-9) {
    let s = sweepRad % (2 * Math.PI)
    if (s <= 0) {
      s += 2 * Math.PI
    }
    normalizedSweep = s
  }

  const rawArcLength = normalizedSweep !== null ? safeRadius * normalizedSweep : null
  const sweepDeg = normalizedSweep !== null ? (normalizedSweep * 180) / Math.PI : null

  return {
    kind: normalizedSweep !== null ? 'arc' : 'circle',
    rawRadius: safeRadius,
    rawDiameter,
    rawCircumference,
    rawArcLength,
    sweepDeg,
    radius: toRealUnits(safeRadius, scale.scaleFactor),
    diameter: toRealUnits(rawDiameter, scale.scaleFactor),
    circumference: toRealUnits(rawCircumference, scale.scaleFactor),
    arcLength: rawArcLength !== null ? toRealUnits(rawArcLength, scale.scaleFactor) : null,
    unit: scale.unit,
    scaleFactor: scale.scaleFactor
  }
}
