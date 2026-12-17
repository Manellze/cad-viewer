import { is3dModelFileName, validateCadFile } from '../cad/fileValidation'
import {
  formatMaxFileLimitLabel,
  getEffectiveMaxFileSizeBytes
} from '../state/performanceSettings'

export interface DropzoneOptions {
  onFileDrop: (file: File) => void
  onInvalidDrop?: (reason: string) => void
  isDisabled?: () => boolean
}

export interface DropzoneController {
  dispose: () => void
}

function hasFilePayload(event: DragEvent): boolean {
  const types = event.dataTransfer?.types
  if (!types) {
    return false
  }
  return Array.from(types).includes('Files')
}

/**
 * Attaches drag-and-drop handling to the CAD canvas container with a depth counter
 * (`dragEnterCounter`) to avoid flicker across child elements, plus global `window`
 * `dragover`/`drop` prevention so accidental drops outside the canvas never navigate
 * or trigger browser file downloads.
 */
export function createCanvasDropzone(
  container: HTMLElement,
  options: DropzoneOptions
): DropzoneController {
  let dragEnterCounter = 0

  const overlay = document.createElement('div')
  overlay.className = 'dropzone-overlay'
  overlay.dataset.role = 'dropzone-overlay'
  overlay.setAttribute('aria-hidden', 'true')
  overlay.innerHTML = `
    <div class="dropzone-overlay__frame">
      <div class="dropzone-overlay__icon" aria-hidden="true">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="17 8 12 3 7 8"></polyline>
          <line x1="12" y1="3" x2="12" y2="15"></line>
        </svg>
      </div>
      <p class="dropzone-overlay__title">Solte o arquivo .dwg, .dxf, .ifc, .glb, .gltf ou .pdf aqui</p>
      <p class="dropzone-overlay__hint">O projeto será aberto imediatamente no visualizador técnico</p>
    </div>
  `
  container.appendChild(overlay)

  const setActive = (active: boolean): void => {
    container.classList.toggle('viewport--drag-active', active)
    overlay.classList.toggle('dropzone-overlay--active', active)
    overlay.setAttribute('aria-hidden', String(!active))
  }

  const resetDragState = (): void => {
    dragEnterCounter = 0
    setActive(false)
  }

  const handleWindowDragOver = (event: DragEvent): void => {
    event.preventDefault()
    if (!event.dataTransfer) {
      return
    }

    const target = event.target instanceof Node ? event.target : null
    const insideContainer = target !== null && container.contains(target)
    if (!insideContainer) {
      event.dataTransfer.dropEffect = 'none'
    }
  }

  const handleWindowDrop = (event: DragEvent): void => {
    event.preventDefault()
    const target = event.target instanceof Node ? event.target : null
    if (target === null || !container.contains(target)) {
      resetDragState()
    }
  }

  const handleContainerDragEnter = (event: DragEvent): void => {
    if (!hasFilePayload(event)) {
      return
    }
    event.preventDefault()
    dragEnterCounter += 1
    if (dragEnterCounter === 1 && !options.isDisabled?.()) {
      setActive(true)
    }
  }

  const handleContainerDragOver = (event: DragEvent): void => {
    if (!hasFilePayload(event)) {
      return
    }
    event.preventDefault()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = options.isDisabled?.() ? 'none' : 'copy'
    }
  }

  const handleContainerDragLeave = (event: DragEvent): void => {
    if (dragEnterCounter === 0) {
      return
    }
    event.preventDefault()
    dragEnterCounter = Math.max(0, dragEnterCounter - 1)
    if (dragEnterCounter === 0) {
      setActive(false)
    }
  }

  const handleContainerDrop = (event: DragEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    resetDragState()

    const files = event.dataTransfer?.files
    const droppedFile = files && files.length > 0 ? files[0] : null
    if (!droppedFile) {
      options.onInvalidDrop?.('Nenhum arquivo válido foi encontrado no arrastar e soltar.')
      return
    }

    if (is3dModelFileName(droppedFile.name)) {
      if (droppedFile.size <= 0) {
        options.onInvalidDrop?.(`O arquivo "${droppedFile.name}" está vazio (0 bytes).`)
        return
      }
      const maxAllowedBytes = getEffectiveMaxFileSizeBytes()
      if (droppedFile.size > maxAllowedBytes) {
        options.onInvalidDrop?.(
          `O arquivo "${droppedFile.name}" excede o limite configurado de ${formatMaxFileLimitLabel()}. Ajuste em ⚙ Desempenho (até 1 GB).`
        )
        return
      }
      options.onFileDrop(droppedFile)
      return
    }

    const validation = validateCadFile(droppedFile)
    if (!validation.valid) {
      options.onInvalidDrop?.(validation.reason)
      return
    }

    options.onFileDrop(droppedFile)
  }

  const handleWindowBlur = (): void => {
    resetDragState()
  }

  window.addEventListener('dragover', handleWindowDragOver)
  window.addEventListener('drop', handleWindowDrop)
  window.addEventListener('blur', handleWindowBlur)

  container.addEventListener('dragenter', handleContainerDragEnter)
  container.addEventListener('dragover', handleContainerDragOver)
  container.addEventListener('dragleave', handleContainerDragLeave)
  container.addEventListener('drop', handleContainerDrop)

  const dispose = (): void => {
    window.removeEventListener('dragover', handleWindowDragOver)
    window.removeEventListener('drop', handleWindowDrop)
    window.removeEventListener('blur', handleWindowBlur)

    container.removeEventListener('dragenter', handleContainerDragEnter)
    container.removeEventListener('dragover', handleContainerDragOver)
    container.removeEventListener('dragleave', handleContainerDragLeave)
    container.removeEventListener('drop', handleContainerDrop)

    resetDragState()
    overlay.remove()
  }

  return { dispose }
}
