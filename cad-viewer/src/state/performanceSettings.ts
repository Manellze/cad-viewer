export type MaxFileSizeMb = 250 | 500 | 1024
export type RenderProfileMode = 'auto' | 'performance' | 'quality'

export interface ViewerPerformanceSettings {
  maxFileSizeMb: MaxFileSizeMb
  renderProfile: RenderProfileMode
  simplifyLargeFiles: boolean
  disposePreviousScene: boolean
}

const STORAGE_KEY = 'ac_cad_perf_settings_v1'
export const HEAVY_FILE_THRESHOLD_BYTES = 50 * 1024 * 1024 // 50 MB
export const DEFAULT_MAX_FILE_SIZE_MB: MaxFileSizeMb = 500
export const MAX_LOCAL_FILE_SIZE_BYTES = 1024 * 1024 * 1024 // 1 GB

const DEFAULT_SETTINGS: ViewerPerformanceSettings = {
  maxFileSizeMb: DEFAULT_MAX_FILE_SIZE_MB,
  renderProfile: 'auto',
  simplifyLargeFiles: true,
  disposePreviousScene: true
}

type PerfListener = (settings: Readonly<ViewerPerformanceSettings>) => void

const listeners = new Set<PerfListener>()

function isValidMaxMb(val: unknown): val is MaxFileSizeMb {
  return val === 250 || val === 500 || val === 1024
}

function isValidProfile(val: unknown): val is RenderProfileMode {
  return val === 'auto' || val === 'performance' || val === 'quality'
}

function loadFromStorage(): ViewerPerformanceSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_SETTINGS }
    const parsed = JSON.parse(raw) as Partial<ViewerPerformanceSettings>
    return {
      maxFileSizeMb: isValidMaxMb(parsed.maxFileSizeMb)
        ? parsed.maxFileSizeMb
        : DEFAULT_SETTINGS.maxFileSizeMb,
      renderProfile: isValidProfile(parsed.renderProfile)
        ? parsed.renderProfile
        : DEFAULT_SETTINGS.renderProfile,
      simplifyLargeFiles:
        typeof parsed.simplifyLargeFiles === 'boolean'
          ? parsed.simplifyLargeFiles
          : DEFAULT_SETTINGS.simplifyLargeFiles,
      disposePreviousScene:
        typeof parsed.disposePreviousScene === 'boolean'
          ? parsed.disposePreviousScene
          : DEFAULT_SETTINGS.disposePreviousScene
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

let currentSettings: ViewerPerformanceSettings = loadFromStorage()

export function getPerformanceSettings(): Readonly<ViewerPerformanceSettings> {
  return currentSettings
}

export function updatePerformanceSettings(
  patch: Partial<ViewerPerformanceSettings>
): Readonly<ViewerPerformanceSettings> {
  currentSettings = {
    ...currentSettings,
    ...patch
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(currentSettings))
  } catch {
    // Ignore storage quota / private mode failures
  }
  for (const listener of listeners) {
    listener(currentSettings)
  }
  return currentSettings
}

export function subscribePerformanceSettings(listener: PerfListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getEffectiveMaxFileSizeBytes(): number {
  return currentSettings.maxFileSizeMb * 1024 * 1024
}

export function formatMaxFileLimitLabel(maxMb: MaxFileSizeMb = currentSettings.maxFileSizeMb): string {
  return maxMb >= 1024 ? '1 GB (1.024 MB)' : `${maxMb} MB`
}

export function isHeavyFileSize(sizeBytes: number): boolean {
  return sizeBytes >= HEAVY_FILE_THRESHOLD_BYTES
}

export function shouldUseHighPerformanceMode(sizeBytes: number): boolean {
  if (currentSettings.renderProfile === 'performance') return true
  if (currentSettings.renderProfile === 'quality') return false
  return isHeavyFileSize(sizeBytes)
}
