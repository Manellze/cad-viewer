import type { AppState } from '../state/appState'
import {
  createLayersDock,
  type LayersDockController,
  type LayersDockOptions
} from './layersDock'
import {
  createPlatformPanel,
  type PlatformPanelController,
  type PlatformPanelOptions
} from './platformPanel'
import {
  createQuantityPanel,
  type QuantityPanelController,
  type QuantityPanelOptions
} from './quantityPanel'

export type SidebarTab = 'layers' | 'quantity' | 'projects'

export interface SidebarOptions {
  layersDock: LayersDockOptions
  quantityPanel?: QuantityPanelOptions
  platformPanel?: PlatformPanelOptions
}

export interface SidebarElements {
  element: HTMLElement
  layersDock: LayersDockController
  quantityPanel: QuantityPanelController
  platformPanel: PlatformPanelController
  setActiveTab: (tab: SidebarTab) => void
  update: (state: Readonly<AppState>) => void
  dispose: () => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function createSidebar(options: SidebarOptions): SidebarElements {
  const aside = document.createElement('aside')
  aside.className = 'sidebar side-dock'
  aside.setAttribute('aria-label', 'Painel do documento e camadas')

  aside.innerHTML = `
    <section class="panel-card dock-card">
      <span class="corner-tick corner-tick--tl"></span>
      <span class="corner-tick corner-tick--tr"></span>
      <span class="corner-tick corner-tick--bl"></span>
      <span class="corner-tick corner-tick--br"></span>
      <div class="panel-card__header dock-card-head">
        <h2 class="panel-card__title">Documento</h2>
        <span class="panel-card__badge ext-badge" data-role="doc-format">—</span>
      </div>
      <div class="meta-list">
        <div class="meta-list__row doc-meta-row">
          <span class="meta-list__label">Arquivo</span>
          <span class="meta-list__value doc-meta-val" data-role="doc-name">—</span>
        </div>
        <div class="meta-list__row doc-meta-row">
          <span class="meta-list__label">Tamanho</span>
          <span class="meta-list__value doc-meta-val" data-role="doc-size">—</span>
        </div>
      </div>
    </section>
  `

  const tabsBar = document.createElement('div')
  tabsBar.className = 'sidebar-tabs dock-tabs'
  tabsBar.setAttribute('role', 'tablist')
  tabsBar.setAttribute('aria-label', 'Seções da barra lateral')
  tabsBar.innerHTML = `
    <button
      type="button"
      class="sidebar-tabs__btn sidebar-tabs__btn--active"
      role="tab"
      data-sidebar-tab="layers"
      aria-selected="true"
    >
      Camadas
    </button>
    <button
      type="button"
      class="sidebar-tabs__btn"
      role="tab"
      data-sidebar-tab="quantity"
      aria-selected="false"
    >
      Quantitativo
    </button>
    <button
      type="button"
      class="sidebar-tabs__btn"
      role="tab"
      data-sidebar-tab="projects"
      aria-selected="false"
    >
      Projetos
    </button>
  `

  const layersDock = createLayersDock(options.layersDock)
  const quantityPanel = createQuantityPanel(options.quantityPanel)
  const platformPanel = createPlatformPanel(
    options.platformPanel ?? {
      onOpenRevision: () => {},
      onOpenQr: () => {}
    }
  )
  quantityPanel.element.hidden = true
  platformPanel.element.hidden = true

  aside.append(tabsBar, layersDock.element, quantityPanel.element, platformPanel.element)

  const docFormat = aside.querySelector<HTMLElement>('[data-role="doc-format"]')!
  const docName = aside.querySelector<HTMLElement>('[data-role="doc-name"]')!
  const docSize = aside.querySelector<HTMLElement>('[data-role="doc-size"]')!
  const tabButtons = Array.from(
    tabsBar.querySelectorAll<HTMLButtonElement>('[data-sidebar-tab]')
  )

  const setActiveTab = (tab: SidebarTab): void => {
    layersDock.element.hidden = tab !== 'layers'
    quantityPanel.element.hidden = tab !== 'quantity'
    platformPanel.element.hidden = tab !== 'projects'
    for (const btn of tabButtons) {
      const selected = btn.dataset.sidebarTab === tab
      btn.classList.toggle('sidebar-tabs__btn--active', selected)
      btn.setAttribute('aria-selected', String(selected))
    }
  }

  const handleTabClick = (event: MouseEvent): void => {
    const btn = event.currentTarget as HTMLButtonElement | null
    const nextTab = btn?.dataset.sidebarTab
    if (nextTab === 'layers' || nextTab === 'quantity' || nextTab === 'projects') {
      setActiveTab(nextTab)
    }
  }

  for (const btn of tabButtons) {
    btn.addEventListener('click', handleTabClick)
  }

  const update = (state: Readonly<AppState>): void => {
    const hasDocument = state.document !== null
    const isBusy = state.status === 'loading'
    layersDock.setStateFlags({ hasDocument, isBusy })
    quantityPanel.setStateFlags({ hasDocument, isBusy })

    if (state.document) {
      docFormat.textContent = state.document.format.toUpperCase()
      docFormat.className = `panel-card__badge ext-badge panel-card__badge--${state.document.format}`
      docName.textContent = state.document.name
      docName.title = state.document.name
      docSize.textContent = formatBytes(state.document.sizeBytes)
    } else {
      docFormat.textContent = '—'
      docFormat.className = 'panel-card__badge ext-badge'
      docName.textContent = '—'
      docName.removeAttribute('title')
      docSize.textContent = '—'
    }
  }

  const dispose = (): void => {
    for (const btn of tabButtons) {
      btn.removeEventListener('click', handleTabClick)
    }
    layersDock.dispose()
    quantityPanel.dispose()
    platformPanel.dispose()
  }

  return {
    element: aside,
    layersDock,
    quantityPanel,
    platformPanel,
    setActiveTab,
    update,
    dispose
  }
}
