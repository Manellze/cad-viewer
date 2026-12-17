import type { AcDbObjectId } from '@mlightcad/data-model'
import {
  exportQuantitySurveyToCsv,
  type QuantityGroup,
  type QuantitySurveyResult
} from '../cad/quantitySurvey'

export interface QuantityPanelOptions {
  onSelectEntities?: (ids: readonly AcDbObjectId[], label: string) => void
  onVisibleOnlyChange?: (onlyVisibleLayers: boolean) => void
  onStatusMessage?: (message: string) => void
}

export interface QuantityPanelController {
  element: HTMLElement
  setSurvey: (survey: QuantitySurveyResult, documentName?: string) => void
  setStateFlags: (flags: { hasDocument: boolean; isBusy: boolean }) => void
  clearActiveSelection: () => void
  isVisibleOnly: () => boolean
  dispose: () => void
}

const EMPTY_SURVEY: QuantitySurveyResult = {
  totalEntities: 0,
  totalBlocks: 0,
  onlyVisibleLayers: true,
  blocks: [],
  entities: []
}

function downloadCsvFile(csvContent: string, fileName: string): void {
  const blob = new Blob([`\uFEFF${csvContent}`], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function buildCsvFileName(documentName: string): string {
  const base = documentName.replace(/\.(dwg|dxf)$/i, '').trim() || 'desenho'
  return `${base}-quantitativo.csv`
}

/**
 * Quantity survey ("Quantitativo") sidebar panel:
 * - Groups block insertions (`AcDbBlockReference`) and entity types with per-layer breakdown
 * - Filters by text (block name, entity type, or layer name)
 * - Toggles between visible layers only vs. entire drawing
 * - Clicking any group or layer chip highlights/selects the matching entities on the canvas
 * - Supports quick CSV copy and CSV file download
 */
export function createQuantityPanel(
  options: QuantityPanelOptions = {}
): QuantityPanelController {
  const section = document.createElement('section')
  section.className = 'panel-card panel-card--grow quantity-panel'
  section.dataset.role = 'quantity-panel'

  section.innerHTML = `
    <div class="panel-card__header">
      <h2 class="panel-card__title">Quantitativo</h2>
      <span class="panel-card__badge" data-role="quantity-total-badge">0</span>
    </div>

    <div class="quantity-panel__controls">
      <input
        type="search"
        class="layers-dock__filter"
        data-role="quantity-filter"
        placeholder="Filtrar blocos, entidades ou camadas..."
        aria-label="Filtrar quantitativo por nome ou camada"
        disabled
      />
      <label class="quantity-panel__toggle">
        <input
          type="checkbox"
          data-action="quantity-visible-only"
          checked
          disabled
        />
        <span>Somente camadas visíveis</span>
      </label>
      <div class="quantity-panel__actions">
        <button
          type="button"
          class="layers-dock__btn"
          data-action="quantity-copy-csv"
          disabled
          title="Copiar tabela do quantitativo em formato CSV"
        >
          Copiar CSV
        </button>
        <button
          type="button"
          class="layers-dock__btn"
          data-action="quantity-export-csv"
          disabled
          title="Baixar quantitativo em arquivo .csv"
        >
          Exportar CSV
        </button>
      </div>
    </div>

    <div class="quantity-panel__content" data-role="quantity-content">
      <p class="panel-placeholder">
        Abra um arquivo .dwg ou .dxf para visualizar o quantitativo de blocos e entidades.
      </p>
    </div>
  `

  const totalBadge = section.querySelector<HTMLSpanElement>('[data-role="quantity-total-badge"]')!
  const filterInput = section.querySelector<HTMLInputElement>('[data-role="quantity-filter"]')!
  const visibleOnlyCheckbox = section.querySelector<HTMLInputElement>(
    '[data-action="quantity-visible-only"]'
  )!
  const copyCsvButton = section.querySelector<HTMLButtonElement>('[data-action="quantity-copy-csv"]')!
  const exportCsvButton = section.querySelector<HTMLButtonElement>(
    '[data-action="quantity-export-csv"]'
  )!
  const contentEl = section.querySelector<HTMLDivElement>('[data-role="quantity-content"]')!

  let survey: QuantitySurveyResult = EMPTY_SURVEY
  let documentName = ''
  let hasDocument = false
  let isBusy = false
  let filterQuery = ''
  let activeKey: string | null = null

  const lookupBySelectionKey = new Map<
    string,
    { ids: readonly AcDbObjectId[]; label: string }
  >()

  const syncControlDisabled = (): void => {
    const disabled = !hasDocument || isBusy
    filterInput.disabled = disabled
    visibleOnlyCheckbox.disabled = disabled
    const noData = disabled || survey.totalEntities === 0
    copyCsvButton.disabled = noData
    exportCsvButton.disabled = noData
  }

  const filterGroups = (groups: readonly QuantityGroup[]): QuantityGroup[] => {
    const query = filterQuery.trim().toLowerCase()
    if (!query) {
      return [...groups]
    }
    const filtered: QuantityGroup[] = []
    for (const group of groups) {
      const groupMatches =
        group.name.toLowerCase().includes(query) ||
        group.rawType.toLowerCase().includes(query)

      if (groupMatches) {
        filtered.push(group)
        continue
      }

      const matchingLayers = group.byLayer.filter((layer) =>
        layer.layerName.toLowerCase().includes(query)
      )
      if (matchingLayers.length > 0) {
        const objectIds = matchingLayers.flatMap((layer) => layer.objectIds)
        filtered.push({
          ...group,
          count: objectIds.length,
          objectIds,
          byLayer: matchingLayers
        })
      }
    }
    return filtered
  }

  const renderGroupList = (
    title: string,
    groups: readonly QuantityGroup[],
    categoryAttr: 'block' | 'entity'
  ): HTMLElement => {
    const wrapper = document.createElement('div')
    wrapper.className = 'quantity-group-section'
    wrapper.dataset.quantitySection = categoryAttr

    const heading = document.createElement('div')
    heading.className = 'quantity-group-section__header'
    const totalCount = groups.reduce((acc, g) => acc + g.count, 0)
    const headingTitle = document.createElement('span')
    headingTitle.className = 'quantity-group-section__title'
    headingTitle.textContent = title
    const headingCount = document.createElement('span')
    headingCount.className = 'quantity-group-section__count'
    headingCount.textContent = String(totalCount)
    heading.append(headingTitle, headingCount)
    wrapper.appendChild(heading)

    const list = document.createElement('ul')
    list.className = 'quantity-list'

    for (const group of groups) {
      const li = document.createElement('li')
      li.className = 'quantity-item'
      li.dataset.role = 'quantity-item'
      li.dataset.quantityCategory = group.category
      li.dataset.quantityKey = group.key

      const groupSelectKey = `group:${group.key}`
      lookupBySelectionKey.set(groupSelectKey, {
        ids: group.objectIds,
        label: `${group.name} (${group.count})`
      })

      const mainBtn = document.createElement('button')
      mainBtn.type = 'button'
      mainBtn.className = `quantity-item__btn${activeKey === groupSelectKey ? ' quantity-item__btn--active' : ''}`
      mainBtn.dataset.action = 'quantity-select'
      mainBtn.dataset.selectKey = groupSelectKey
      mainBtn.title = `Destacar ${group.count} ocorrência(s) de ${group.name} no desenho`
      const nameSpan = document.createElement('span')
      nameSpan.className = 'quantity-item__name'
      nameSpan.textContent = group.name
      const typeSpan = document.createElement('span')
      typeSpan.className = 'quantity-item__type'
      typeSpan.textContent = group.rawType
      const countSpan = document.createElement('span')
      countSpan.className = 'quantity-item__count'
      countSpan.textContent = String(group.count)
      mainBtn.append(nameSpan, typeSpan, countSpan)
      li.appendChild(mainBtn)

      if (group.byLayer.length > 0) {
        const layersRow = document.createElement('div')
        layersRow.className = 'quantity-item__layers'
        for (const layer of group.byLayer) {
          const layerSelectKey = `layer:${group.key}:${layer.layerName}`
          lookupBySelectionKey.set(layerSelectKey, {
            ids: layer.objectIds,
            label: `${group.name} · camada ${layer.layerName} (${layer.count})`
          })
          const chip = document.createElement('button')
          chip.type = 'button'
          chip.className = `quantity-layer-chip${activeKey === layerSelectKey ? ' quantity-layer-chip--active' : ''}`
          chip.dataset.action = 'quantity-select'
          chip.dataset.selectKey = layerSelectKey
          chip.title = `Selecionar ${layer.count} em "${layer.layerName}"`
          chip.textContent = `${layer.layerName}: ${layer.count}`
          layersRow.appendChild(chip)
        }
        li.appendChild(layersRow)
      }

      list.appendChild(li)
    }

    wrapper.appendChild(list)
    return wrapper
  }

  const render = (): void => {
    syncControlDisabled()
    lookupBySelectionKey.clear()

    if (!hasDocument) {
      totalBadge.textContent = '0'
      contentEl.innerHTML = `
        <p class="panel-placeholder">
          Abra um arquivo .dwg ou .dxf para visualizar o quantitativo de blocos e entidades.
        </p>
      `
      return
    }

    totalBadge.textContent = String(survey.totalEntities)

    if (survey.totalEntities === 0) {
      contentEl.innerHTML = `
        <p class="panel-placeholder">
          Nenhuma entidade encontrada ${survey.onlyVisibleLayers ? 'nas camadas visíveis' : 'no desenho'}.
        </p>
      `
      return
    }

    const filteredBlocks = filterGroups(survey.blocks)
    const filteredEntities = filterGroups(survey.entities)

    if (filteredBlocks.length === 0 && filteredEntities.length === 0) {
      contentEl.innerHTML = `
        <p class="panel-placeholder">
          Nenhum bloco ou entidade corresponde ao filtro informado.
        </p>
      `
      return
    }

    const fragment = document.createDocumentFragment()
    if (filteredBlocks.length > 0) {
      fragment.appendChild(renderGroupList('Blocos', filteredBlocks, 'block'))
    }
    if (filteredEntities.length > 0) {
      fragment.appendChild(renderGroupList('Entidades', filteredEntities, 'entity'))
    }
    contentEl.replaceChildren(fragment)
  }

  const handleFilterInput = (): void => {
    filterQuery = filterInput.value
    render()
  }

  const handleVisibleOnlyChange = (): void => {
    options.onVisibleOnlyChange?.(visibleOnlyCheckbox.checked)
  }

  const handleContentClick = (event: MouseEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target) {
      return
    }
    const btn = target.closest<HTMLButtonElement>('[data-action="quantity-select"]')
    const key = btn?.dataset.selectKey
    if (!key) {
      return
    }
    const entry = lookupBySelectionKey.get(key)
    if (!entry) {
      return
    }
    activeKey = key
    options.onSelectEntities?.(entry.ids, entry.label)
    render()
  }

  const handleCopyCsv = async (): Promise<void> => {
    const csv = exportQuantitySurveyToCsv(survey, filterQuery)
    try {
      await navigator.clipboard.writeText(csv)
      options.onStatusMessage?.('Quantitativo copiado em formato CSV para a área de transferência.')
    } catch {
      options.onStatusMessage?.('Não foi possível acessar a área de transferência; use Exportar CSV.')
    }
  }

  const handleExportCsv = (): void => {
    const csv = exportQuantitySurveyToCsv(survey, filterQuery)
    const fileName = buildCsvFileName(documentName)
    downloadCsvFile(csv, fileName)
    options.onStatusMessage?.(`Quantitativo exportado: "${fileName}".`)
  }

  const onCopyClick = (): void => {
    void handleCopyCsv()
  }

  filterInput.addEventListener('input', handleFilterInput)
  visibleOnlyCheckbox.addEventListener('change', handleVisibleOnlyChange)
  contentEl.addEventListener('click', handleContentClick)
  copyCsvButton.addEventListener('click', onCopyClick)
  exportCsvButton.addEventListener('click', handleExportCsv)

  const setSurvey = (nextSurvey: QuantitySurveyResult, nextDocName?: string): void => {
    survey = nextSurvey
    if (typeof nextDocName === 'string') {
      documentName = nextDocName
    }
    visibleOnlyCheckbox.checked = nextSurvey.onlyVisibleLayers
    activeKey = null
    render()
  }

  const setStateFlags = (flags: { hasDocument: boolean; isBusy: boolean }): void => {
    hasDocument = flags.hasDocument
    isBusy = flags.isBusy
    if (!hasDocument) {
      survey = EMPTY_SURVEY
      documentName = ''
      filterQuery = ''
      filterInput.value = ''
      activeKey = null
    }
    render()
  }

  const clearActiveSelection = (): void => {
    if (activeKey === null) {
      return
    }
    activeKey = null
    render()
  }

  const dispose = (): void => {
    filterInput.removeEventListener('input', handleFilterInput)
    visibleOnlyCheckbox.removeEventListener('change', handleVisibleOnlyChange)
    contentEl.removeEventListener('click', handleContentClick)
    copyCsvButton.removeEventListener('click', onCopyClick)
    exportCsvButton.removeEventListener('click', handleExportCsv)
    section.remove()
  }

  render()

  return {
    element: section,
    setSurvey,
    setStateFlags,
    clearActiveSelection,
    isVisibleOnly: () => visibleOnlyCheckbox.checked,
    dispose
  }
}
