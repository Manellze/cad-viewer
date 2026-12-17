import type {
  MultipleSelectionSnapshot,
  PropertyEntry,
  SelectionSnapshot,
  SingleSelectionSnapshot
} from '../cad/entityInspector'

export interface PropertiesPanelOptions {
  onClearSelection?: () => void
  onCollapseToggle?: () => void
}

export interface PropertiesPanelStateFlags {
  hasDocument: boolean
  isBusy: boolean
}

export interface PropertiesPanelController {
  element: HTMLElement
  setSelection: (snapshot: SelectionSnapshot) => void
  setStateFlags: (flags: PropertiesPanelStateFlags) => void
  clear: () => void
  dispose: () => void
}

function createPropertyRow(entry: PropertyEntry): HTMLDivElement {
  const row = document.createElement('div')
  row.className = entry.multiline ? 'prop-row prop-row--multiline' : 'prop-row'

  const label = document.createElement('span')
  label.className = 'prop-row__label'
  label.textContent = entry.label

  const valueWrap = document.createElement('span')
  valueWrap.className = entry.mono ? 'prop-row__value prop-row__value--mono' : 'prop-row__value'

  if (entry.swatchHex) {
    const swatch = document.createElement('span')
    swatch.className = 'prop-row__swatch'
    swatch.style.backgroundColor = entry.swatchHex
    swatch.setAttribute('aria-hidden', 'true')
    valueWrap.appendChild(swatch)
  }

  const valueText = document.createElement('span')
  valueText.className = entry.multiline ? 'prop-row__text-block' : 'prop-row__text'
  valueText.textContent = entry.value
  valueText.title = entry.value
  valueWrap.appendChild(valueText)

  row.append(label, valueWrap)
  return row
}

function renderSingleSelection(snapshot: SingleSelectionSnapshot): DocumentFragment {
  const fragment = document.createDocumentFragment()

  const summary = document.createElement('div')
  summary.className = 'props-entity-banner'

  const typeLabel = document.createElement('span')
  typeLabel.className = 'props-entity-banner__title'
  typeLabel.textContent = snapshot.typeName

  const dxfBadge = document.createElement('span')
  dxfBadge.className = 'panel-card__badge'
  dxfBadge.textContent = snapshot.dxfTypeName

  summary.append(typeLabel, dxfBadge)
  fragment.appendChild(summary)

  for (const section of snapshot.sections) {
    const card = document.createElement('section')
    card.className = 'panel-card props-section'

    const header = document.createElement('div')
    header.className = 'panel-card__header'

    const title = document.createElement('h3')
    title.className = 'panel-card__title'
    title.textContent = section.title

    header.appendChild(title)

    const list = document.createElement('div')
    list.className = 'props-list'
    for (const entry of section.entries) {
      list.appendChild(createPropertyRow(entry))
    }

    card.append(header, list)
    fragment.appendChild(card)
  }

  return fragment
}

function renderMultipleSelection(snapshot: MultipleSelectionSnapshot): DocumentFragment {
  const fragment = document.createDocumentFragment()

  const overviewCard = document.createElement('section')
  overviewCard.className = 'panel-card props-section'

  const overviewHeader = document.createElement('div')
  overviewHeader.className = 'panel-card__header'

  const overviewTitle = document.createElement('h3')
  overviewTitle.className = 'panel-card__title'
  overviewTitle.textContent = 'Resumo da seleção'

  const countBadge = document.createElement('span')
  countBadge.className = 'panel-card__badge'
  countBadge.textContent = String(snapshot.totalCount)

  overviewHeader.append(overviewTitle, countBadge)

  const overviewList = document.createElement('div')
  overviewList.className = 'props-list'
  overviewList.append(
    createPropertyRow({
      label: 'Entidades',
      value: `${snapshot.totalCount} selecionadas`,
      mono: true
    }),
    createPropertyRow({
      label: 'Camada',
      value: snapshot.sharedLayer ?? 'Múltiplas'
    })
  )

  overviewCard.append(overviewHeader, overviewList)
  fragment.appendChild(overviewCard)

  const breakdownCard = document.createElement('section')
  breakdownCard.className = 'panel-card props-section'

  const breakdownHeader = document.createElement('div')
  breakdownHeader.className = 'panel-card__header'

  const breakdownTitle = document.createElement('h3')
  breakdownTitle.className = 'panel-card__title'
  breakdownTitle.textContent = 'Por tipo'

  breakdownHeader.appendChild(breakdownTitle)

  const breakdownList = document.createElement('ul')
  breakdownList.className = 'props-breakdown'
  breakdownList.setAttribute('role', 'list')

  for (const item of snapshot.typeBreakdown) {
    const li = document.createElement('li')
    li.className = 'props-breakdown__item'

    const name = document.createElement('span')
    name.className = 'props-breakdown__type'
    name.textContent = item.typeName

    const count = document.createElement('span')
    count.className = 'panel-card__badge'
    count.textContent = String(item.count)

    li.append(name, count)
    breakdownList.appendChild(li)
  }

  breakdownCard.append(breakdownHeader, breakdownList)
  fragment.appendChild(breakdownCard)

  return fragment
}

/**
 * Right-hand inspector dock displaying properties and geometric metrics of the active
 * CAD selection (single entity, grouped multi-selection summary, or empty state).
 */
export function createPropertiesPanel(
  options: PropertiesPanelOptions = {}
): PropertiesPanelController {
  const aside = document.createElement('aside')
  aside.className = 'inspector-dock'
  aside.dataset.role = 'properties-panel'
  aside.setAttribute('aria-label', 'Propriedades da seleção')

  aside.innerHTML = `
    <div class="inspector-dock__header">
      <div class="inspector-dock__title-group">
        <h2 class="panel-card__title">Propriedades</h2>
        <span class="panel-card__badge" data-role="props-badge">—</span>
      </div>
      <button
        type="button"
        class="layers-dock__collapse-btn"
        data-action="collapse-properties-panel"
        title="Recolher painel de propriedades"
        aria-label="Recolher painel de propriedades"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <polyline points="9 18 15 12 9 6"></polyline>
        </svg>
      </button>
    </div>

    <div class="inspector-dock__body" data-role="props-body">
      <div class="panel-card props-empty" data-role="props-empty">
        <p class="panel-empty" data-role="props-empty-text">
          Abra um arquivo .dwg ou .dxf para inspecionar entidades.
        </p>
      </div>
      <div class="props-content props-content--hidden" data-role="props-content"></div>
    </div>

    <div class="inspector-dock__footer inspector-dock__footer--hidden" data-role="props-footer">
      <button
        type="button"
        class="layers-dock__action-btn inspector-dock__clear-btn"
        data-action="clear-selection"
      >
        Limpar seleção
      </button>
    </div>
  `

  const badgeEl = aside.querySelector<HTMLSpanElement>('[data-role="props-badge"]')!
  const collapseButton = aside.querySelector<HTMLButtonElement>('[data-action="collapse-properties-panel"]')!
  const emptyCard = aside.querySelector<HTMLDivElement>('[data-role="props-empty"]')!
  const emptyText = aside.querySelector<HTMLParagraphElement>('[data-role="props-empty-text"]')!
  const contentEl = aside.querySelector<HTMLDivElement>('[data-role="props-content"]')!
  const footerEl = aside.querySelector<HTMLDivElement>('[data-role="props-footer"]')!
  const clearButton = aside.querySelector<HTMLButtonElement>('[data-action="clear-selection"]')!

  let hasDocument = false
  let isBusy = false
  let selection: SelectionSnapshot = { kind: 'empty' }

  const render = (): void => {
    clearButton.disabled = isBusy || !hasDocument || selection.kind === 'empty'

    if (!hasDocument || selection.kind === 'empty') {
      badgeEl.textContent = hasDocument ? '0' : '—'
      contentEl.replaceChildren()
      contentEl.classList.add('props-content--hidden')
      footerEl.classList.add('inspector-dock__footer--hidden')
      emptyCard.classList.remove('props-empty--hidden')
      emptyText.textContent = hasDocument
        ? 'Clique em uma entidade no desenho para visualizar suas propriedades e métricas.'
        : 'Abra um arquivo .dwg ou .dxf para inspecionar entidades.'
      return
    }

    emptyCard.classList.add('props-empty--hidden')
    contentEl.classList.remove('props-content--hidden')
    footerEl.classList.remove('inspector-dock__footer--hidden')

    if (selection.kind === 'single') {
      badgeEl.textContent = '1'
      contentEl.replaceChildren(renderSingleSelection(selection))
      return
    }

    badgeEl.textContent = String(selection.totalCount)
    contentEl.replaceChildren(renderMultipleSelection(selection))
  }

  const setSelection = (snapshot: SelectionSnapshot): void => {
    selection = snapshot
    render()
  }

  const setStateFlags = (flags: PropertiesPanelStateFlags): void => {
    const documentChanged = flags.hasDocument !== hasDocument
    hasDocument = flags.hasDocument
    isBusy = flags.isBusy

    if (!hasDocument && documentChanged) {
      selection = { kind: 'empty' }
    }
    render()
  }

  const clear = (): void => {
    selection = { kind: 'empty' }
    render()
  }

  const handleClearClick = (): void => {
    if (clearButton.disabled) {
      return
    }
    options.onClearSelection?.()
  }

  const handleCollapseClick = (): void => {
    options.onCollapseToggle?.()
  }

  clearButton.addEventListener('click', handleClearClick)
  collapseButton.addEventListener('click', handleCollapseClick)

  render()

  const dispose = (): void => {
    clearButton.removeEventListener('click', handleClearClick)
    collapseButton.removeEventListener('click', handleCollapseClick)
    aside.remove()
  }

  return {
    element: aside,
    setSelection,
    setStateFlags,
    clear,
    dispose
  }
}
