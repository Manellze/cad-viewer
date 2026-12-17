export interface KeyboardShortcutsOptions {
  onOpenFile: () => void
  onSelectMode: () => void
  onPanMode: () => void
  onSpacePanStart: () => void
  onSpacePanEnd: () => void
  onZoomToFit: () => void
  onZoomWindow: () => void
  onZoomIn: () => void
  onZoomOut: () => void
  onToggleMeasureDistance: () => void
  onToggleMeasureArea: () => void
  onToggleSnap: () => void
  onToggleOrtho: () => void
  onToggleLayers: () => void
  onToggleCompare: () => void
  onCreateAnnotation: () => void
  onToggleHelp: () => void
  onEscape: () => void
  onEnter?: () => boolean
  onBackspace?: () => boolean
  onEscapeInInput?: (element: HTMLElement) => void
  isViewerActive: () => boolean
  hasOpenDocument: () => boolean
  isBusy: () => boolean
}

export interface KeyboardShortcutsController {
  dispose: () => void
}

function isEditableElement(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) {
    return false
  }
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
    return true
  }
  return Boolean(target.closest('[contenteditable="true"]'))
}

function isInteractiveButtonOrLink(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'BUTTON' || tag === 'A'
}

/**
 * Mapa completo de atalhos de teclado do Visualizador CAD:
 *
 * Navegação e Câmera:
 * - `V`: modo Seleção / Inspeção
 * - `H` (e segurar `Espaço` + arrastar): modo Pan
 * - `Z`, `0` ou `F`: Zoom to Fit
 * - `W`: Zoom Janela
 * - `+` / `=`: Zoom In; `-`: Zoom Out
 *
 * Ferramentas de Medição:
 * - `D`: Medir Distância; `A`: Medir Área
 * - `S`: alternar Snap (OSNAP)
 * - `F8` ou `O`: alternar Ortho (0° / 90°)
 * - `Enter`: finalizar medição; `Backspace`: desfazer último ponto
 *
 * Camadas, Revisão e Ajuda:
 * - `L`: alternar Camadas (Layers)
 * - `C`: abrir/alternar Comparar Revisões
 * - `M`: Criar Apontamento
 * - `Esc`: cancelar ferramenta/medição, limpar seleção ou fechar modal
 * - `?`: abrir/fechar modal de ajuda de atalhos
 * - `Ctrl+O` / `Cmd+O`: abrir arquivo
 */
export function registerKeyboardShortcuts(
  options: KeyboardShortcutsOptions
): KeyboardShortcutsController {
  let spacePanActive = false

  const endSpacePan = (): void => {
    if (!spacePanActive) return
    spacePanActive = false
    options.onSpacePanEnd()
  }

  const handleKeyDown = (event: KeyboardEvent): void => {
    const editingTarget = isEditableElement(event.target) || isEditableElement(document.activeElement)

    if (editingTarget) {
      if (event.key === 'Escape') {
        event.preventDefault()
        const activeEl = document.activeElement
        if (activeEl instanceof HTMLElement) {
          activeEl.blur()
          options.onEscapeInInput?.(activeEl)
        }
      }
      return
    }

    if (event.isComposing) {
      return
    }

    const keyLower = event.key.toLowerCase()

    // Ctrl+O ou Cmd+O: abrir arquivo
    if ((event.ctrlKey || event.metaKey) && !event.altKey && keyLower === 'o') {
      event.preventDefault()
      if (!options.isBusy()) {
        options.onOpenFile()
      }
      return
    }

    // Ignora combinações com Ctrl, Alt ou Meta para atalhos de tecla única
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return
    }

    // Esc: funciona globalmente (fecha modal, cancela medição/ferramenta, limpa seleção)
    if (event.key === 'Escape') {
      event.preventDefault()
      endSpacePan()
      options.onEscape()
      return
    }

    // `?`: abre/fecha o modal de ajuda de atalhos (funciona no visualizador mesmo sem desenho aberto)
    if (event.key === '?') {
      event.preventDefault()
      options.onToggleHelp()
      return
    }

    // `C`: alternar Comparar Revisões (também funciona na aba do visualizador / comparativo)
    if (keyLower === 'c' && !event.shiftKey) {
      if (options.isViewerActive() || options.hasOpenDocument()) {
        event.preventDefault()
        options.onToggleCompare()
        return
      }
    }

    if (!options.isViewerActive()) {
      return
    }

    // `L`: alternar painel de Camadas (Layers)
    if (keyLower === 'l' && !event.shiftKey) {
      event.preventDefault()
      options.onToggleLayers()
      return
    }

    // `M`: acionar Criar Apontamento
    if (keyLower === 'm' && !event.shiftKey) {
      event.preventDefault()
      options.onCreateAnnotation()
      return
    }

    // Enter: finalizar medição em andamento
    if (event.key === 'Enter' && options.onEnter?.()) {
      event.preventDefault()
      return
    }

    // Backspace: remover último ponto da medição em andamento
    if (event.key === 'Backspace' && options.onBackspace?.()) {
      event.preventDefault()
      return
    }

    // F8: alternar Ortho (0° / 90°) — previne ação padrão do navegador
    if (event.key === 'F8') {
      event.preventDefault()
      if (!options.isBusy() && options.hasOpenDocument()) {
        options.onToggleOrtho()
      }
      return
    }

    // Espaço segurado + arrastar: Pan temporário (fora de botões/links)
    if (event.code === 'Space' && !isInteractiveButtonOrLink(event.target)) {
      event.preventDefault()
      if (!event.repeat && !spacePanActive && !options.isBusy() && options.hasOpenDocument()) {
        spacePanActive = true
        options.onSpacePanStart()
      }
      return
    }

    if (options.isBusy() || !options.hasOpenDocument()) {
      return
    }

    switch (keyLower) {
      case 'v':
        event.preventDefault()
        options.onSelectMode()
        return
      case 'h':
        event.preventDefault()
        options.onPanMode()
        return
      case 'z':
      case '0':
      case 'f':
        event.preventDefault()
        options.onZoomToFit()
        return
      case 'w':
        event.preventDefault()
        options.onZoomWindow()
        return
      case '+':
      case '=':
        event.preventDefault()
        options.onZoomIn()
        return
      case '-':
      case '_':
        event.preventDefault()
        options.onZoomOut()
        return
      case 'd':
        event.preventDefault()
        options.onToggleMeasureDistance()
        return
      case 'a':
        event.preventDefault()
        options.onToggleMeasureArea()
        return
      case 's':
        event.preventDefault()
        options.onToggleSnap()
        return
      case 'o':
        event.preventDefault()
        options.onToggleOrtho()
        return
      default:
        break
    }
  }

  const handleKeyUp = (event: KeyboardEvent): void => {
    if (event.code === 'Space') {
      endSpacePan()
    }
  }

  const handleWindowBlur = (): void => {
    endSpacePan()
  }

  window.addEventListener('keydown', handleKeyDown, { capture: true })
  window.addEventListener('keyup', handleKeyUp, { capture: true })
  window.addEventListener('blur', handleWindowBlur)

  return {
    dispose: () => {
      endSpacePan()
      window.removeEventListener('keydown', handleKeyDown, { capture: true })
      window.removeEventListener('keyup', handleKeyUp, { capture: true })
      window.removeEventListener('blur', handleWindowBlur)
    }
  }
}
