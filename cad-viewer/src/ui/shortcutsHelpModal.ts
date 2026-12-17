/**
 * shortcutsHelpModal.ts — Modal/popover rápido de ajuda de atalhos do Visualizador CAD (tecla `?`).
 */

export interface ShortcutsHelpModalController {
  open: () => void
  close: () => void
  toggle: () => void
  isOpen: () => boolean
  dispose: () => void
}

const SHORTCUT_GROUPS: ReadonlyArray<{
  title: string
  items: ReadonlyArray<{ keys: string[]; label: string }>
}> = [
  {
    title: 'Navegação e Câmera',
    items: [
      { keys: ['V'], label: 'Ativar modo Seleção / Inspeção' },
      { keys: ['H'], label: 'Ativar modo Pan' },
      { keys: ['Espaço', 'Arrastar'], label: 'Pan temporário enquanto segura Espaço' },
      { keys: ['Z', '0'], label: 'Zoom to Fit (enquadrar desenho inteiro)' },
      { keys: ['W'], label: 'Zoom Janela (arrastar área no desenho)' },
      { keys: ['+', '='], label: 'Zoom In (aproximar)' },
      { keys: ['-'], label: 'Zoom Out (afastar)' }
    ]
  },
  {
    title: 'Ferramentas de Medição',
    items: [
      { keys: ['D'], label: 'Ativar / alternar Medir Distância' },
      { keys: ['A'], label: 'Ativar / alternar Medir Área' },
      { keys: ['S'], label: 'Alternar Snap (OSNAP)' },
      { keys: ['F8', 'O'], label: 'Alternar modo Ortho (0° / 90°)' },
      { keys: ['Enter'], label: 'Finalizar / concluir medição atual' },
      { keys: ['Backspace'], label: 'Remover último ponto da medição em andamento' }
    ]
  },
  {
    title: 'Camadas, Revisão e Ajuda',
    items: [
      { keys: ['L'], label: 'Alternar painel de Camadas (Layers)' },
      { keys: ['C'], label: 'Abrir / alternar Comparar Revisões' },
      { keys: ['M'], label: 'Criar Apontamento' },
      { keys: ['Ctrl', 'O'], label: 'Abrir arquivo .dwg, .dxf ou .pdf' },
      { keys: ['Esc'], label: 'Cancelar ferramenta, limpar seleção ou fechar modal' },
      { keys: ['?'], label: 'Abrir / fechar esta lista de atalhos' }
    ]
  }
]

export function createShortcutsHelpModal(mountTarget: HTMLElement): ShortcutsHelpModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'shortcuts-modal-backdrop'
  backdrop.dataset.role = 'shortcuts-help-modal'
  backdrop.hidden = true

  const groupsHtml = SHORTCUT_GROUPS.map(
    (group) => `
      <section class="shortcuts-group">
        <h4 class="shortcuts-group__title">${group.title}</h4>
        <ul class="shortcuts-group__list">
          ${group.items
            .map(
              (item) => `
            <li class="shortcuts-group__item">
              <span class="shortcuts-group__label">${item.label}</span>
              <span class="shortcuts-group__keys">
                ${item.keys.map((k) => `<kbd class="shortcut-kbd">${k}</kbd>`).join('')}
              </span>
            </li>
          `
            )
            .join('')}
        </ul>
      </section>
    `
  ).join('')

  backdrop.innerHTML = `
    <div class="shortcuts-modal" role="dialog" aria-modal="true" aria-labelledby="shortcuts-modal-title">
      <header class="shortcuts-modal__header">
        <div>
          <h3 id="shortcuts-modal-title" class="shortcuts-modal__title">Atalhos de Teclado — Visualizador CAD</h3>
          <p class="shortcuts-modal__sub">Pressione <kbd class="shortcut-kbd">?</kbd> ou <kbd class="shortcut-kbd">Esc</kbd> para fechar.</p>
        </div>
        <button type="button" class="layers-dock__btn" data-action="close-shortcuts-modal">Fechar</button>
      </header>
      <div class="shortcuts-modal__grid">${groupsHtml}</div>
    </div>
  `

  mountTarget.appendChild(backdrop)

  const closeBtn = backdrop.querySelector<HTMLButtonElement>('[data-action="close-shortcuts-modal"]')

  const isOpen = (): boolean => !backdrop.hidden

  const open = (): void => {
    backdrop.hidden = false
  }

  const close = (): void => {
    backdrop.hidden = true
  }

  const toggle = (): void => {
    if (isOpen()) close()
    else open()
  }

  const handleBackdropClick = (event: MouseEvent): void => {
    if (event.target === backdrop) {
      close()
    }
  }

  backdrop.addEventListener('click', handleBackdropClick)
  closeBtn?.addEventListener('click', close)

  return {
    open,
    close,
    toggle,
    isOpen,
    dispose: () => {
      backdrop.removeEventListener('click', handleBackdropClick)
      closeBtn?.removeEventListener('click', close)
      backdrop.remove()
    }
  }
}
