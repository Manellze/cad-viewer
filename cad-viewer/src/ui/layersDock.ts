import type { LayersStateSnapshot, LayerSnapshot } from '../cad/viewerEngine'

export interface LayersDockOptions {
  onToggleVisibility: (layerName: string, isOn: boolean) => void
  onChangeColor: (layerName: string, hexColor: string) => void
  onShowAll: () => void
  onHideOthers: () => void
  onCollapseToggle?: () => void
}

export interface LayersDockStateFlags {
  hasDocument: boolean
  isBusy: boolean
}

export interface LayersDockController {
  element: HTMLElement
  setLayers: (snapshot: LayersStateSnapshot) => void
  setStateFlags: (flags: LayersDockStateFlags) => void
  resetFilter: () => void
  clear: () => void
  dispose: () => void
}

interface LayerRowRefs {
  row: HTMLLIElement
  checkbox: HTMLInputElement
  colorInput: HTMLInputElement
  nameEl: HTMLSpanElement
  currentBadge: HTMLSpanElement
}

/**
 * Interactive Layers Dock panel mounted inside the left sidebar.
 * Synchronizes with the active document's `AcApLayerStore`, supporting search filtering,
 * quick actions ("Mostrar todas" / "Ocultar outras"), per-layer visibility toggle,
 * and live RGB color picking without destroying active DOM inputs during updates.
 */
export function createLayersDock(options: LayersDockOptions): LayersDockController {
  const section = document.createElement('section')
  section.className = 'panel-card layers-dock'
  section.dataset.role = 'layers-dock'
  section.setAttribute('aria-label', 'Gerenciador de camadas')

  section.innerHTML = `
    <div class="panel-card__header">
      <div class="layers-dock__title-group">
        <h2 class="panel-card__title">Camadas</h2>
        <span class="panel-card__badge" data-role="layers-badge">0</span>
      </div>
      <button
        type="button"
        class="layers-dock__collapse-btn"
        data-action="collapse-layers-dock"
        title="Recolher painel de camadas"
        aria-label="Recolher painel de camadas"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <polyline points="15 18 9 12 15 6"></polyline>
        </svg>
      </button>
    </div>

    <div class="layers-dock__controls">
      <input
        type="search"
        class="layers-dock__filter"
        data-role="layers-filter"
        placeholder="Filtrar camadas..."
        aria-label="Filtrar camadas por nome"
        disabled
      />
      <div class="layers-dock__actions">
        <button
          type="button"
          class="layers-dock__action-btn"
          data-action="show-all-layers"
          disabled
          title="Ligar a visibilidade de todas as camadas"
        >
          Mostrar todas
        </button>
        <button
          type="button"
          class="layers-dock__action-btn"
          data-action="hide-other-layers"
          disabled
          title="Ocultar todas as camadas exceto a camada atual"
        >
          Ocultar outras
        </button>
      </div>
    </div>

    <div class="layers-dock__body">
      <p class="panel-empty layers-dock__empty" data-role="layers-empty">
        Abra um arquivo .dwg ou .dxf para gerenciar as camadas do desenho.
      </p>
      <ul class="layers-list layers-list--hidden" data-role="layers-list" role="list"></ul>
    </div>
  `

  const badgeEl = section.querySelector<HTMLSpanElement>('[data-role="layers-badge"]')!
  const collapseButton = section.querySelector<HTMLButtonElement>('[data-action="collapse-layers-dock"]')!
  const filterInput = section.querySelector<HTMLInputElement>('[data-role="layers-filter"]')!
  const showAllButton = section.querySelector<HTMLButtonElement>('[data-action="show-all-layers"]')!
  const hideOthersButton = section.querySelector<HTMLButtonElement>('[data-action="hide-other-layers"]')!
  const emptyEl = section.querySelector<HTMLParagraphElement>('[data-role="layers-empty"]')!
  const listEl = section.querySelector<HTMLUListElement>('[data-role="layers-list"]')!

  let allLayers: LayerSnapshot[] = []
  let hasDocument = false
  let isBusy = false
  let filterQuery = ''
  let renderedKeys: string[] = []
  const rowMap = new Map<string, LayerRowRefs>()

  let pendingColorLayer: string | null = null
  let pendingColorHex: string | null = null
  let colorRafId: number | null = null

  const cancelPendingColor = (): void => {
    if (colorRafId !== null) {
      window.cancelAnimationFrame(colorRafId)
      colorRafId = null
    }
    pendingColorLayer = null
    pendingColorHex = null
  }

  const flushPendingColor = (): void => {
    colorRafId = null
    if (pendingColorLayer !== null && pendingColorHex !== null) {
      const layerName = pendingColorLayer
      const hex = pendingColorHex
      pendingColorLayer = null
      pendingColorHex = null
      options.onChangeColor(layerName, hex)
    }
  }

  const scheduleColorChange = (layerName: string, hexColor: string): void => {
    pendingColorLayer = layerName
    pendingColorHex = hexColor
    if (colorRafId === null) {
      colorRafId = window.requestAnimationFrame(flushPendingColor)
    }
  }

  const updateControlsDisabled = (): void => {
    const controlsDisabled = !hasDocument || isBusy
    filterInput.disabled = controlsDisabled

    const hasLayers = allLayers.length > 0
    const allOn = hasLayers && allLayers.every((layer) => layer.isOn)
    showAllButton.disabled = controlsDisabled || !hasLayers || allOn
    hideOthersButton.disabled = controlsDisabled || allLayers.length <= 1

    for (const refs of rowMap.values()) {
      refs.checkbox.disabled = controlsDisabled
      refs.colorInput.disabled = controlsDisabled
    }
  }

  const updateRowElement = (refs: LayerRowRefs, layer: LayerSnapshot): void => {
    const controlsDisabled = !hasDocument || isBusy
    refs.row.classList.toggle('layer-row--off', !layer.isOn)
    refs.row.classList.toggle('layer-row--current', layer.isCurrent)

    refs.checkbox.checked = layer.isOn
    refs.checkbox.disabled = controlsDisabled

    if (refs.colorInput.value.toLowerCase() !== layer.hexColor.toLowerCase()) {
      refs.colorInput.value = layer.hexColor
    }
    refs.colorInput.disabled = controlsDisabled

    refs.nameEl.textContent = layer.name
    refs.nameEl.title = layer.name
    refs.currentBadge.classList.toggle('layer-row__current--hidden', !layer.isCurrent)
  }

  const createRowElement = (layer: LayerSnapshot): LayerRowRefs => {
    const row = document.createElement('li')
    row.className = 'layer-row'
    row.dataset.layerName = layer.name

    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.className = 'layer-row__checkbox'
    checkbox.dataset.role = 'layer-toggle'
    checkbox.setAttribute('aria-label', `Alternar visibilidade da camada ${layer.name}`)
    checkbox.title = `Ligar/desligar camada ${layer.name}`

    const colorInput = document.createElement('input')
    colorInput.type = 'color'
    colorInput.className = 'layer-row__color'
    colorInput.dataset.role = 'layer-color'
    colorInput.setAttribute('aria-label', `Alterar cor da camada ${layer.name}`)
    colorInput.title = `Cor da camada ${layer.name}`

    const labelGroup = document.createElement('div')
    labelGroup.className = 'layer-row__meta'

    const nameEl = document.createElement('span')
    nameEl.className = 'layer-row__name'

    const currentBadge = document.createElement('span')
    currentBadge.className = 'layer-row__current layer-row__current--hidden'
    currentBadge.textContent = 'Atual'
    currentBadge.title = 'Camada atual (CLAYER)'

    labelGroup.append(nameEl, currentBadge)
    row.append(checkbox, colorInput, labelGroup)

    checkbox.addEventListener('change', () => {
      if (isBusy) {
        return
      }
      options.onToggleVisibility(layer.name, checkbox.checked)
    })

    colorInput.addEventListener('input', () => {
      if (isBusy) {
        return
      }
      scheduleColorChange(layer.name, colorInput.value)
    })

    colorInput.addEventListener('change', () => {
      if (isBusy) {
        return
      }
      cancelPendingColor()
      options.onChangeColor(layer.name, colorInput.value)
    })

    const refs: LayerRowRefs = {
      row,
      checkbox,
      colorInput,
      nameEl,
      currentBadge
    }

    updateRowElement(refs, layer)
    return refs
  }

  const renderList = (): void => {
    const totalCount = allLayers.length
    const visibleCount = allLayers.filter((layer) => layer.isOn).length

    badgeEl.textContent = hasDocument && totalCount > 0 ? `${visibleCount}/${totalCount}` : String(totalCount)

    if (!hasDocument || totalCount === 0) {
      rowMap.clear()
      renderedKeys = []
      listEl.replaceChildren()
      listEl.classList.add('layers-list--hidden')
      emptyEl.textContent = hasDocument
        ? 'Nenhuma camada encontrada neste desenho.'
        : 'Abra um arquivo .dwg ou .dxf para gerenciar as camadas do desenho.'
      emptyEl.classList.remove('layers-dock__empty--hidden')
      updateControlsDisabled()
      return
    }

    const normalizedQuery = filterQuery.trim().toLowerCase()
    const filteredLayers = normalizedQuery
      ? allLayers.filter((layer) => layer.name.toLowerCase().includes(normalizedQuery))
      : allLayers

    if (filteredLayers.length === 0) {
      rowMap.clear()
      renderedKeys = []
      listEl.replaceChildren()
      listEl.classList.add('layers-list--hidden')
      emptyEl.textContent = `Nenhuma camada corresponde a "${filterQuery.trim()}".`
      emptyEl.classList.remove('layers-dock__empty--hidden')
      updateControlsDisabled()
      return
    }

    emptyEl.classList.add('layers-dock__empty--hidden')
    listEl.classList.remove('layers-list--hidden')

    const nextKeys = filteredLayers.map((layer) => layer.name)
    const canPatchInPlace =
      nextKeys.length === renderedKeys.length &&
      nextKeys.every((key, index) => key === renderedKeys[index] && rowMap.has(key))

    if (canPatchInPlace) {
      for (const layer of filteredLayers) {
        const refs = rowMap.get(layer.name)
        if (refs) {
          updateRowElement(refs, layer)
        }
      }
    } else {
      rowMap.clear()
      const fragment = document.createDocumentFragment()
      for (const layer of filteredLayers) {
        const refs = createRowElement(layer)
        rowMap.set(layer.name, refs)
        fragment.appendChild(refs.row)
      }
      listEl.replaceChildren(fragment)
      renderedKeys = nextKeys
    }

    updateControlsDisabled()
  }

  const setLayers = (snapshot: LayersStateSnapshot): void => {
    allLayers = snapshot.layers
    renderList()
  }

  const setStateFlags = (flags: LayersDockStateFlags): void => {
    const documentChanged = flags.hasDocument !== hasDocument
    hasDocument = flags.hasDocument
    isBusy = flags.isBusy

    if (!hasDocument && documentChanged) {
      allLayers = []
      filterQuery = ''
      filterInput.value = ''
      renderList()
      return
    }

    if (documentChanged) {
      renderList()
    } else {
      updateControlsDisabled()
    }
  }

  const resetFilter = (): void => {
    cancelPendingColor()
    if (filterQuery === '' && filterInput.value === '') {
      return
    }
    filterQuery = ''
    filterInput.value = ''
    renderList()
  }

  const clear = (): void => {
    cancelPendingColor()
    allLayers = []
    filterQuery = ''
    filterInput.value = ''
    renderList()
  }

  const handleFilterInput = (): void => {
    filterQuery = filterInput.value
    renderList()
  }

  const handleShowAllClick = (): void => {
    if (showAllButton.disabled) {
      return
    }
    options.onShowAll()
  }

  const handleHideOthersClick = (): void => {
    if (hideOthersButton.disabled) {
      return
    }
    options.onHideOthers()
  }

  const handleCollapseClick = (): void => {
    options.onCollapseToggle?.()
  }

  filterInput.addEventListener('input', handleFilterInput)
  showAllButton.addEventListener('click', handleShowAllClick)
  hideOthersButton.addEventListener('click', handleHideOthersClick)
  collapseButton.addEventListener('click', handleCollapseClick)

  const dispose = (): void => {
    cancelPendingColor()
    filterInput.removeEventListener('input', handleFilterInput)
    showAllButton.removeEventListener('click', handleShowAllClick)
    hideOthersButton.removeEventListener('click', handleHideOthersClick)
    collapseButton.removeEventListener('click', handleCollapseClick)
    rowMap.clear()
    section.remove()
  }

  return {
    element: section,
    setLayers,
    setStateFlags,
    resetFilter,
    clear,
    dispose
  }
}
