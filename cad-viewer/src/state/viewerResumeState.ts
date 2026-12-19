/**
 * viewerResumeState.ts — Persistência leve em `sessionStorage` do arquivo/revisão
 * aberto e do estado da câmera 3D para sobreviver à suspensão/recarga de aba em tablets.
 */

import type { ActiveRevisionContext } from '../api/revisionsApi'
import type { BimCameraPersistState } from '../bim/bimViewer'

const RESUME_STORAGE_KEY = 'ac_cad_viewer_resume_v1'
const MAX_RESUME_AGE_MS = 6 * 60 * 60 * 1000 // 6 horas

export interface ViewerResumeSnapshot {
  kind: 'bim' | 'cad'
  revisionContext: ActiveRevisionContext | null
  obraId: string | null
  fileName: string
  camera: BimCameraPersistState | null
  savedAt: number
}

export function saveViewerResumeSnapshot(snapshot: Omit<ViewerResumeSnapshot, 'savedAt'>): void {
  try {
    const payload: ViewerResumeSnapshot = {
      ...snapshot,
      savedAt: Date.now()
    }
    window.sessionStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // Ignora quota/modo privado sem interromper o visualizador
  }
}

export function readViewerResumeSnapshot(): ViewerResumeSnapshot | null {
  try {
    const raw = window.sessionStorage.getItem(RESUME_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ViewerResumeSnapshot>
    if (!parsed || (parsed.kind !== 'bim' && parsed.kind !== 'cad')) return null
    if (typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > MAX_RESUME_AGE_MS) {
      window.sessionStorage.removeItem(RESUME_STORAGE_KEY)
      return null
    }
    return {
      kind: parsed.kind,
      revisionContext: parsed.revisionContext ?? null,
      obraId: typeof parsed.obraId === 'string' ? parsed.obraId : null,
      fileName: typeof parsed.fileName === 'string' ? parsed.fileName : '',
      camera: parsed.camera ?? null,
      savedAt: parsed.savedAt
    }
  } catch {
    return null
  }
}

export function clearViewerResumeSnapshot(): void {
  try {
    window.sessionStorage.removeItem(RESUME_STORAGE_KEY)
  } catch {
    // ignore
  }
}
