export type MeasurementUnit = 'unit' | 'mm' | 'cm' | 'm'

export interface ScalePointLike {
  x: number
  y: number
  z?: number
}

export interface MeasurementScaleState {
  unit: MeasurementUnit
  scaleFactor: number
  calibrated: boolean
}

export type CalibrationResult =
  | { ok: true; state: Readonly<MeasurementScaleState> }
  | { ok: false; reason: string }

export type MeasurementScaleListener = (state: Readonly<MeasurementScaleState>) => void

export interface MeasurementScaleStore {
  getState: () => Readonly<MeasurementScaleState>
  setUnit: (nextUnit: MeasurementUnit) => void
  calibrateFromDistance: (
    rawDrawingDistance: number,
    knownRealDistance: number,
    targetUnit: MeasurementUnit
  ) => CalibrationResult
  reset: () => void
  toRealUnits: (rawDrawingDistance: number) => number
  toRealCoordinates: <T extends ScalePointLike>(point: T) => T
  convertDistance: (rawDrawingDistance: number) => number
  formatDistance: (rawDrawingDistance: number, decimals?: number) => string
  formatCoordinate: (rawCoordinate: number, decimals?: number) => string
  formatScaleBadge: () => string
  isDefault: () => boolean
  subscribe: (listener: MeasurementScaleListener) => () => void
}

const MIN_RAW_DISTANCE = 1e-9

/**
 * Metric conversion factors relative to 1 meter.
 * Dimensionless `'unit'` has no physical conversion ratio to metric units.
 */
const METRIC_UNITS_PER_METER: Record<Exclude<MeasurementUnit, 'unit'>, number> = {
  m: 1,
  cm: 100,
  mm: 1000
}

export function isMetricUnit(unit: MeasurementUnit): unit is Exclude<MeasurementUnit, 'unit'> {
  return unit === 'm' || unit === 'cm' || unit === 'mm'
}

export function toRealUnits(rawValue: number, scaleFactor: number): number {
  if (!Number.isFinite(rawValue) || !Number.isFinite(scaleFactor) || scaleFactor <= 0) {
    return 0
  }
  return rawValue * scaleFactor
}

export function toRealCoordinates<T extends ScalePointLike>(point: T, scaleFactor: number): T {
  const scaled: T = {
    ...point,
    x: toRealUnits(point.x, scaleFactor),
    y: toRealUnits(point.y, scaleFactor)
  }
  if (typeof point.z === 'number') {
    scaled.z = toRealUnits(point.z, scaleFactor)
  }
  return scaled
}

export function formatScaleFactorNumber(factor: number): string {
  if (!Number.isFinite(factor) || factor <= 0) {
    return '1.0000'
  }
  const abs = Math.abs(factor)
  if (abs >= 10000 || abs < 0.0001) {
    return factor.toExponential(3)
  }
  return factor.toFixed(4)
}

export function formatScaledValue(
  value: number,
  unit: MeasurementUnit,
  decimals = 3
): string {
  if (!Number.isFinite(value)) {
    return unit === 'unit' ? '0.000' : `0.000 ${unit}`
  }
  const normalized = Math.abs(value) < 0.0005 ? 0 : value
  const formatted = normalized.toFixed(decimals)
  return unit === 'unit' ? formatted : `${formatted} ${unit}`
}

/**
 * Pure presentation/measurement-layer scale store.
 * Never mutates CAD database geometry; scales and formats measurement readouts only.
 */
export function createMeasurementScale(): MeasurementScaleStore {
  let state: MeasurementScaleState = {
    unit: 'unit',
    scaleFactor: 1,
    calibrated: false
  }

  const listeners = new Set<MeasurementScaleListener>()

  const notify = (): void => {
    for (const listener of listeners) {
      listener(state)
    }
  }

  const getState = (): Readonly<MeasurementScaleState> => state

  const isDefault = (): boolean =>
    state.unit === 'unit' && Math.abs(state.scaleFactor - 1) < 1e-12 && !state.calibrated

  const setUnit = (nextUnit: MeasurementUnit): void => {
    if (nextUnit === state.unit) {
      return
    }

    let nextFactor = state.scaleFactor
    if (isMetricUnit(state.unit) && isMetricUnit(nextUnit)) {
      const ratio = METRIC_UNITS_PER_METER[nextUnit] / METRIC_UNITS_PER_METER[state.unit]
      nextFactor = state.scaleFactor * ratio
    } else if (nextUnit === 'unit' && !state.calibrated) {
      nextFactor = 1
    }

    state = {
      unit: nextUnit,
      scaleFactor: Number.isFinite(nextFactor) && nextFactor > 0 ? nextFactor : 1,
      calibrated: state.calibrated
    }
    notify()
  }

  const calibrateFromDistance = (
    rawDrawingDistance: number,
    knownRealDistance: number,
    targetUnit: MeasurementUnit
  ): CalibrationResult => {
    if (!Number.isFinite(rawDrawingDistance) || rawDrawingDistance <= MIN_RAW_DISTANCE) {
      return {
        ok: false,
        reason: 'Os pontos A e B precisam estar separados para calibrar a escala.'
      }
    }

    if (!Number.isFinite(knownRealDistance) || knownRealDistance <= 0) {
      return {
        ok: false,
        reason: 'Informe uma distância real válida e maior que zero.'
      }
    }

    const nextFactor = knownRealDistance / rawDrawingDistance
    if (!Number.isFinite(nextFactor) || nextFactor <= 0) {
      return {
        ok: false,
        reason: 'Não foi possível calcular um fator de escala válido.'
      }
    }

    state = {
      unit: targetUnit,
      scaleFactor: nextFactor,
      calibrated: true
    }
    notify()
    return { ok: true, state }
  }

  const reset = (): void => {
    if (isDefault()) {
      return
    }
    state = {
      unit: 'unit',
      scaleFactor: 1,
      calibrated: false
    }
    notify()
  }

  const toRealUnitsValue = (rawDrawingDistance: number): number =>
    toRealUnits(rawDrawingDistance, state.scaleFactor)

  const toRealCoordinatesValue = <T extends ScalePointLike>(point: T): T =>
    toRealCoordinates(point, state.scaleFactor)

  const convertDistance = (rawDrawingDistance: number): number =>
    toRealUnitsValue(rawDrawingDistance)

  const formatDistance = (rawDrawingDistance: number, decimals = 3): string =>
    formatScaledValue(toRealUnitsValue(rawDrawingDistance), state.unit, decimals)

  const formatCoordinate = (rawCoordinate: number, decimals = 3): string =>
    formatScaledValue(toRealUnitsValue(rawCoordinate), state.unit, decimals)

  const formatScaleBadge = (): string => {
    const factorLabel = formatScaleFactorNumber(state.scaleFactor)
    return `Escala: ${factorLabel}x (${state.unit})`
  }

  const subscribe = (listener: MeasurementScaleListener): (() => void) => {
    listeners.add(listener)
    listener(state)
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    getState,
    setUnit,
    calibrateFromDistance,
    reset,
    toRealUnits: toRealUnitsValue,
    toRealCoordinates: toRealCoordinatesValue,
    convertDistance,
    formatDistance,
    formatCoordinate,
    formatScaleBadge,
    isDefault,
    subscribe
  }
}
