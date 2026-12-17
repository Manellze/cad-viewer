import { acedApplyUiTheme } from '@mlightcad/cad-simple-viewer'
import type { UiTheme } from '../state/appState'

export const THEME_STORAGE_KEY = 'ac-cad-viewer:theme'

export function isValidUiTheme(value: unknown): value is UiTheme {
  return value === 'dark' || value === 'light'
}

export function loadPersistedTheme(fallback: UiTheme = 'dark'): UiTheme {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    return isValidUiTheme(stored) ? stored : fallback
  } catch {
    return fallback
  }
}

export function persistTheme(theme: UiTheme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

export function applyThemeToDom(theme: UiTheme, host?: HTMLElement | null): void {
  const docEl = document.documentElement
  // Mantém a interface Blueprint Azul Dark sempre travada em modo escuro;
  // o tema Claro/Escuro do visualizador aplica-se exclusivamente ao palco/canvas CAD.
  docEl.dataset.theme = 'dark'
  docEl.classList.add('ml-theme-dark')
  docEl.classList.remove('ml-theme-light')

  if (host) {
    host.dataset.canvasTheme = theme
    host.setAttribute('data-ml-ui-theme-root', '')
    host.classList.toggle('is-light-canvas', theme === 'light')
    host.classList.toggle('ml-theme-dark', theme === 'dark')
    host.classList.toggle('ml-theme-light', theme === 'light')
    const viewportEl = host.closest<HTMLElement>('.viewport')
    if (viewportEl) {
      viewportEl.classList.toggle('is-light-canvas', theme === 'light')
    }
    acedApplyUiTheme(theme, host)
  }
}

export interface ThemeManagerOptions {
  host: HTMLElement
  initialTheme?: UiTheme
  onThemeApplied?: (theme: UiTheme) => void
}

export interface ThemeManager {
  getTheme: () => UiTheme
  setTheme: (theme: UiTheme) => void
  toggleTheme: () => UiTheme
}

/**
 * Manages persisted `'dark' | 'light'` UI theme synchronized with
 * CSS variables, `localStorage`, and MLightCAD's `acedApplyUiTheme(theme, host)`.
 */
export function createThemeManager(options: ThemeManagerOptions): ThemeManager {
  let currentTheme: UiTheme = options.initialTheme ?? loadPersistedTheme('dark')

  const apply = (theme: UiTheme, shouldPersist: boolean): void => {
    currentTheme = theme
    if (shouldPersist) {
      persistTheme(theme)
    }
    applyThemeToDom(theme, options.host)
    options.onThemeApplied?.(theme)
  }

  apply(currentTheme, false)

  return {
    getTheme: () => currentTheme,
    setTheme: (theme: UiTheme) => {
      apply(theme, true)
    },
    toggleTheme: () => {
      const next: UiTheme = currentTheme === 'dark' ? 'light' : 'dark'
      apply(next, true)
      return next
    }
  }
}
