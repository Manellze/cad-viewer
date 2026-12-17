import type { ActiveRevisionContext } from '../api/revisionsApi'
import type { CadErrorCategory } from '../cad/cadError'

export type ViewerStatus = 'idle' | 'loading' | 'ready' | 'error'

export type SupportedFormat = 'dwg' | 'dxf' | 'pdf'

export type UiTheme = 'dark' | 'light'

export type NavigationMode = 'pan' | 'selection'

export type ActiveTool = 'none' | 'measure'

export type NoticeKind = 'info' | 'warning' | 'error'

export interface UiNotice {
  kind: NoticeKind
  title?: string
  message: string
  guidance?: string
  showRetryAction?: boolean
  category?: CadErrorCategory
}

export interface DocumentInfo {
  name: string
  sizeBytes: number
  format: SupportedFormat
}

export interface WorldCoordinates {
  x: number
  y: number
}

export interface AppState {
  status: ViewerStatus
  statusMessage: string
  notice: UiNotice | null
  document: DocumentInfo | null
  activeRevision: ActiveRevisionContext | null
  theme: UiTheme
  navigationMode: NavigationMode
  activeTool: ActiveTool
  sidebarOpen: boolean
  inspectorOpen: boolean
  layerCount: number
}

export type StateListener = (state: Readonly<AppState>) => void

export const INITIAL_APP_STATE: AppState = {
  status: 'idle',
  statusMessage: 'Pronto. Clique em "Abrir arquivo" ou arraste um .dwg ou .dxf para o canvas.',
  notice: null,
  document: null,
  activeRevision: null,
  theme: 'dark',
  navigationMode: 'pan',
  activeTool: 'none',
  sidebarOpen: true,
  inspectorOpen: true,
  layerCount: 0
}

export class AppStore {
  private state: AppState
  private listeners: Set<StateListener>

  constructor(initialState: AppState = INITIAL_APP_STATE) {
    this.state = { ...initialState }
    this.listeners = new Set()
  }

  getState(): Readonly<AppState> {
    return this.state
  }

  setState(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) {
      listener(this.state)
    }
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
