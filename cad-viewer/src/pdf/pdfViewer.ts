import {
  createMeasurementScale,
  type MeasurementScaleStore,
  type MeasurementUnit
} from '../cad/measurementScale'
import type { BusyOverlayController } from '../ui/busyOverlay'

type PdfJsModule = typeof import('pdfjs-dist')
type PdfDocumentProxy = Awaited<ReturnType<PdfJsModule['getDocument']>['promise']>

export interface PdfOpenResult {
  fileName: string
  sizeBytes: number
  pageCount: number
}

export interface PdfPointCapture {
  x: number
  y: number
  page: number
  layerTag: string
}

export interface PdfViewerOptions {
  viewportElement: HTMLElement
  busyOverlay: BusyOverlayController
  scaleStore?: MeasurementScaleStore
  onStatusMessage?: (message: string) => void
  onPagePointCaptured?: (point: PdfPointCapture) => void
  onPageChange?: (page: number, totalPages: number) => void
}

export interface PdfViewerController {
  element: HTMLElement
  openPdfFile: (file: File) => Promise<PdfOpenResult>
  close: () => void
  isActive: () => boolean
  getCurrentPage: () => number
  getPageCount: () => number
  goToPage: (page: number) => Promise<void>
  setAnnotationPickMode: (picking: boolean) => void
  pageToContainer: (x: number, y: number, page: number) => { x: number; y: number } | null
  dispose: () => void
}

let pdfJsPromise: Promise<PdfJsModule> | null = null

const PDF_WORKER_URL = '/pdf/pdf.worker.min.js'

/**
 * Loads `pdfjs-dist` strictly on demand so the initial CAD bundle stays lean.
 * Points `GlobalWorkerOptions.workerSrc` to the local `.js` copy in `public/pdf/`
 * so Nginx/Apache always deliver `application/javascript` (never blocked by `nosniff`
 * on `.mjs` MIME mismatches in Alpine containers).
 */
export async function loadPdfJsLazy(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = import('pdfjs-dist')
      .then((mod) => {
        mod.GlobalWorkerOptions.workerSrc = PDF_WORKER_URL
        return mod
      })
      .catch((err) => {
        pdfJsPromise = null
        throw err
      })
  }
  return pdfJsPromise
}

export function classifyPdfError(error: unknown, fileName: string): {
  title: string
  message: string
  guidance: string
} {
  const name = error instanceof Error ? error.name : ''
  const raw = error instanceof Error ? error.message : String(error ?? '')

  if (name === 'PasswordException' || /password/i.test(raw)) {
    return {
      title: 'PDF protegido por senha',
      message: `O arquivo "${fileName}" exige senha e não pode ser aberto diretamente.`,
      guidance: 'Remova a proteção de senha do PDF ou selecione outro arquivo.'
    }
  }
  if (/worker|mime|dynamically imported module/i.test(raw)) {
    return {
      title: 'Falha ao inicializar motor PDF (Worker)',
      message: `Não foi possível carregar o worker do PDF.js para abrir "${fileName}" (${raw}).`,
      guidance: 'Recarregue a página limpando o cache ou verifique o MIME application/javascript para arquivos .mjs no servidor.'
    }
  }
  if (name === 'InvalidPDFException' || /invalid pdf|corrupt|missing/i.test(raw)) {
    return {
      title: 'Arquivo PDF corrompido ou inválido',
      message: `Não foi possível ler a estrutura interna de "${fileName}".`,
      guidance: 'Verifique se o arquivo é um PDF válido e não está truncado.'
    }
  }
  return {
    title: 'Falha ao abrir PDF',
    message: raw || `Erro inesperado ao renderizar "${fileName}".`,
    guidance: 'Tente novamente ou abra outro arquivo PDF/DWG/DXF.'
  }
}

function isMeasurementUnit(value: string): value is MeasurementUnit {
  return value === 'unit' || value === 'mm' || value === 'cm' || value === 'm'
}

/**
 * Client-side PDF viewer mounted inside the main viewport when a `.pdf` file is open:
 * - Lazy-loaded `pdfjs-dist` rendering with page navigation, zoom, and pan
 * - Guaranteed `busyOverlay.hide()` in `finally`
 * - Integrated 2-point scale calibration & distance measurement using `MeasurementScaleStore`
 * - Page-aware `(x, y)` coordinate capture for Phase 1 `@mention` annotations
 */
export function createPdfViewer(options: PdfViewerOptions): PdfViewerController {
  const { viewportElement, busyOverlay } = options
  const scaleStore = options.scaleStore ?? createMeasurementScale()

  const host = document.createElement('div')
  host.className = 'pdf-viewer'
  host.dataset.role = 'pdf-viewer'
  host.hidden = true

  host.innerHTML = `
    <div class="pdf-toolbar" data-role="pdf-toolbar">
      <div class="pdf-toolbar__group">
        <button type="button" class="layers-dock__btn" data-action="pdf-prev" title="Página anterior">‹</button>
        <span class="pdf-toolbar__page" data-role="pdf-page-label">Página 1 / 1</span>
        <button type="button" class="layers-dock__btn" data-action="pdf-next" title="Próxima página">›</button>
      </div>
      <div class="pdf-toolbar__group">
        <button type="button" class="layers-dock__btn" data-action="pdf-zoom-out" title="Afastar zoom">−</button>
        <span class="pdf-toolbar__zoom" data-role="pdf-zoom-label">100%</span>
        <button type="button" class="layers-dock__btn" data-action="pdf-zoom-in" title="Aproximar zoom">+</button>
        <button type="button" class="layers-dock__btn" data-action="pdf-zoom-reset" title="Zoom 100%">Ajustar</button>
      </div>
      <div class="pdf-toolbar__group">
        <button type="button" class="layers-dock__btn" data-action="pdf-measure" aria-pressed="false">Medir PDF</button>
        <button type="button" class="layers-dock__btn" data-action="pdf-calibrate" aria-pressed="false">Calibrar escala</button>
        <select class="measure-scale__select" data-action="pdf-unit" aria-label="Unidade de medição PDF">
          <option value="unit">unit</option>
          <option value="mm">mm</option>
          <option value="cm">cm</option>
          <option value="m">m</option>
        </select>
        <span class="measure-scale__badge" data-role="pdf-scale-badge">Escala: 1.0000x (unit)</span>
        <button type="button" class="layers-dock__btn" data-action="pdf-reset-scale" disabled>Reset 1:1</button>
      </div>
      <form class="pdf-cal-form" data-role="pdf-cal-form" hidden novalidate>
        <span class="p2-mono" data-role="pdf-cal-ref">Ref: —</span>
        <input type="number" step="any" min="0" class="measure-calibrate-form__input" data-role="pdf-cal-input" placeholder="Dist. real" />
        <select class="measure-scale__select" data-role="pdf-cal-unit">
          <option value="m" selected>m</option>
          <option value="cm">cm</option>
          <option value="mm">mm</option>
        </select>
        <button type="submit" class="measure-banner__btn measure-banner__btn--apply">Aplicar</button>
        <button type="button" class="layers-dock__btn" data-action="pdf-cal-cancel">Cancelar</button>
      </form>
    </div>
    <div class="pdf-stage" data-role="pdf-stage">
      <div class="pdf-page-wrap" data-role="pdf-page-wrap">
        <canvas class="pdf-canvas" data-role="pdf-canvas"></canvas>
        <svg class="pdf-overlay-svg" data-role="pdf-overlay-svg"></svg>
      </div>
    </div>
  `

  viewportElement.appendChild(host)

  const prevBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-prev"]')!
  const nextBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-next"]')!
  const pageLabel = host.querySelector<HTMLSpanElement>('[data-role="pdf-page-label"]')!
  const zoomOutBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-zoom-out"]')!
  const zoomInBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-zoom-in"]')!
  const zoomResetBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-zoom-reset"]')!
  const zoomLabel = host.querySelector<HTMLSpanElement>('[data-role="pdf-zoom-label"]')!
  const measureBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-measure"]')!
  const calibrateBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-calibrate"]')!
  const unitSelect = host.querySelector<HTMLSelectElement>('[data-action="pdf-unit"]')!
  const scaleBadge = host.querySelector<HTMLSpanElement>('[data-role="pdf-scale-badge"]')!
  const resetScaleBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-reset-scale"]')!
  const calForm = host.querySelector<HTMLFormElement>('[data-role="pdf-cal-form"]')!
  const calRefEl = host.querySelector<HTMLSpanElement>('[data-role="pdf-cal-ref"]')!
  const calInput = host.querySelector<HTMLInputElement>('[data-role="pdf-cal-input"]')!
  const calUnitSelect = host.querySelector<HTMLSelectElement>('[data-role="pdf-cal-unit"]')!
  const calCancelBtn = host.querySelector<HTMLButtonElement>('[data-action="pdf-cal-cancel"]')!
  const stageEl = host.querySelector<HTMLDivElement>('[data-role="pdf-stage"]')!
  const pageWrapEl = host.querySelector<HTMLDivElement>('[data-role="pdf-page-wrap"]')!
  const canvas = host.querySelector<HTMLCanvasElement>('[data-role="pdf-canvas"]')!
  const overlaySvg = host.querySelector<SVGSVGElement>('[data-role="pdf-overlay-svg"]')!

  let pdfDoc: PdfDocumentProxy | null = null
  let active = false
  let currentPage = 1
  let pageCount = 0
  let zoom = 1.0
  let baseViewportWidth = 1
  let baseViewportHeight = 1

  let toolMode: 'pan' | 'measure' | 'calibrate' | 'annotation-pick' = 'pan'
  let measurePts: Array<{ x: number; y: number }> = []
  let calPts: Array<{ x: number; y: number }> = []

  // Drag pan state for stage scrolling
  let isPanning = false
  let panStartX = 0
  let panStartY = 0
  let panScrollLeft = 0
  let panScrollTop = 0

  const syncToolbar = (): void => {
    pageLabel.textContent = `Página ${currentPage} / ${Math.max(1, pageCount)}`
    prevBtn.disabled = !pdfDoc || currentPage <= 1
    nextBtn.disabled = !pdfDoc || currentPage >= pageCount
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`
    measureBtn.setAttribute('aria-pressed', String(toolMode === 'measure'))
    measureBtn.classList.toggle('measure-banner__btn--active', toolMode === 'measure')
    calibrateBtn.setAttribute('aria-pressed', String(toolMode === 'calibrate'))
    calibrateBtn.classList.toggle('measure-banner__btn--active', toolMode === 'calibrate')
    unitSelect.value = scaleStore.getState().unit
    scaleBadge.textContent = scaleStore.formatScaleBadge()
    scaleBadge.classList.toggle('measure-scale__badge--calibrated', !scaleStore.isDefault())
    resetScaleBtn.disabled = scaleStore.isDefault()
    stageEl.classList.toggle(
      'canvas-container--picking-point',
      toolMode === 'measure' || toolMode === 'calibrate' || toolMode === 'annotation-pick'
    )
  }

  const renderMeasurementSvg = (): void => {
    const pts = toolMode === 'calibrate' || calPts.length > 0 ? calPts : measurePts
    const isCal = toolMode === 'calibrate' || calPts.length > 0
    if (pts.length === 0) {
      overlaySvg.innerHTML = ''
      return
    }
    const sx = (p: { x: number; y: number }) => (p.x * zoom).toFixed(2)
    const sy = (p: { x: number; y: number }) => (p.y * zoom).toFixed(2)

    const stroke = isCal ? '#e879f9' : '#38bdf8'
    let markup = ''
    if (pts.length >= 2) {
      const distRaw = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)
      const label = isCal
        ? `Ref: ${distRaw.toFixed(1)} pt`
        : scaleStore.formatDistance(distRaw)
      const mx = ((pts[0].x + pts[1].x) * 0.5 * zoom).toFixed(1)
      const my = ((pts[0].y + pts[1].y) * 0.5 * zoom - 10).toFixed(1)
      markup += `<line x1="${sx(pts[0])}" y1="${sy(pts[0])}" x2="${sx(pts[1])}" y2="${sy(pts[1])}" stroke="${stroke}" stroke-width="2.2" />`
      markup += `<rect x="${Number(mx) - 46}" y="${Number(my) - 14}" width="92" height="20" rx="4" fill="rgba(15,23,42,0.9)" stroke="${stroke}" />`
      markup += `<text x="${mx}" y="${my}" fill="#f8fafc" font-size="11" font-family="monospace" text-anchor="middle" dominant-baseline="middle">${label}</text>`
    }
    for (const pt of pts) {
      markup += `<circle cx="${sx(pt)}" cy="${sy(pt)}" r="4.5" fill="${stroke}" stroke="#ffffff" stroke-width="1.5" />`
    }
    overlaySvg.innerHTML = markup
  }

  const renderCurrentPage = async (): Promise<void> => {
    if (!pdfDoc) return
    const page = await pdfDoc.getPage(currentPage)
    const baseVp = page.getViewport({ scale: 1.0 })
    baseViewportWidth = baseVp.width
    baseViewportHeight = baseVp.height

    const viewport = page.getViewport({ scale: zoom })
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, Math.floor(viewport.width * dpr))
    canvas.height = Math.max(1, Math.floor(viewport.height * dpr))
    canvas.style.width = `${viewport.width}px`
    canvas.style.height = `${viewport.height}px`

    pageWrapEl.style.width = `${viewport.width}px`
    pageWrapEl.style.height = `${viewport.height}px`
    overlaySvg.setAttribute('width', String(viewport.width))
    overlaySvg.setAttribute('height', String(viewport.height))
    overlaySvg.setAttribute('viewBox', `0 0 ${viewport.width} ${viewport.height}`)

    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    await page.render({ canvasContext: ctx, viewport, canvas }).promise

    renderMeasurementSvg()
    syncToolbar()
    options.onPageChange?.(currentPage, pageCount)
  }

  const openPdfFile = async (file: File): Promise<PdfOpenResult> => {
    busyOverlay.show(
      { name: file.name, sizeBytes: file.size },
      { stage: 'read-file', message: 'Carregando motor PDF sob demanda...', percentage: 20 }
    )
    try {
      const pdfjs = await loadPdfJsLazy()
      busyOverlay.update({
        stage: 'parse-convert',
        message: `Lendo páginas de "${file.name}"...`,
        percentage: 55
      })
      const buffer = await file.arrayBuffer()
      if (buffer.byteLength === 0) {
        throw new Error('O arquivo PDF está vazio.')
      }

      if (pdfDoc) {
        const disposable = pdfDoc as unknown as { destroy?: () => Promise<void> }
        await disposable.destroy?.().catch(() => {})
        pdfDoc = null
      }

      const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buffer) })
      pdfDoc = await loadingTask.promise
      pageCount = pdfDoc.numPages
      currentPage = 1
      zoom = 1.0
      measurePts = []
      calPts = []
      calForm.hidden = true
      toolMode = 'pan'
      active = true
      host.hidden = false

      busyOverlay.update({
        stage: 'render',
        message: 'Renderizando página 1 do PDF...',
        percentage: 85
      })
      await renderCurrentPage()

      return {
        fileName: file.name,
        sizeBytes: file.size,
        pageCount
      }
    } finally {
      busyOverlay.hide()
    }
  }

  const close = (): void => {
    active = false
    host.hidden = true
    measurePts = []
    calPts = []
    calForm.hidden = true
    toolMode = 'pan'
    if (pdfDoc) {
      const disposable = pdfDoc as unknown as { destroy?: () => Promise<void> }
      void disposable.destroy?.().catch(() => {})
      pdfDoc = null
    }
    pageCount = 0
    currentPage = 1
    overlaySvg.innerHTML = ''
  }

  const clientToPageCoords = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const x = (clientX - rect.left) / zoom
    const y = (clientY - rect.top) / zoom
    if (x < 0 || y < 0 || x > baseViewportWidth || y > baseViewportHeight) {
      return null
    }
    return { x, y }
  }

  const pageToContainer = (
    x: number,
    y: number,
    page: number
  ): { x: number; y: number } | null => {
    if (!active || page !== currentPage) return null
    const vpRect = viewportElement.getBoundingClientRect()
    const canvasRect = canvas.getBoundingClientRect()
    return {
      x: canvasRect.left - vpRect.left + x * zoom,
      y: canvasRect.top - vpRect.top + y * zoom
    }
  }

  const handleStageMouseDown = (event: MouseEvent): void => {
    if (!active || event.button !== 0) return
    if (toolMode === 'pan') {
      isPanning = true
      panStartX = event.clientX
      panStartY = event.clientY
      panScrollLeft = stageEl.scrollLeft
      panScrollTop = stageEl.scrollTop
      return
    }

    const pt = clientToPageCoords(event.clientX, event.clientY)
    if (!pt) return

    if (toolMode === 'annotation-pick') {
      toolMode = 'pan'
      syncToolbar()
      options.onPagePointCaptured?.({
        x: pt.x,
        y: pt.y,
        page: currentPage,
        layerTag: `PDF:P${currentPage}`
      })
      return
    }

    if (toolMode === 'measure') {
      if (measurePts.length >= 2) {
        measurePts = [pt]
      } else {
        measurePts = [...measurePts, pt]
      }
      renderMeasurementSvg()
      if (measurePts.length === 2) {
        const raw = Math.hypot(
          measurePts[1].x - measurePts[0].x,
          measurePts[1].y - measurePts[0].y
        )
        options.onStatusMessage?.(
          `Medição PDF (Pág. ${currentPage}): ${scaleStore.formatDistance(raw)}.`
        )
      }
      return
    }

    if (toolMode === 'calibrate') {
      if (calPts.length >= 2) {
        calPts = [pt]
        calForm.hidden = true
      } else {
        calPts = [...calPts, pt]
      }
      renderMeasurementSvg()
      if (calPts.length === 2) {
        const raw = Math.hypot(calPts[1].x - calPts[0].x, calPts[1].y - calPts[0].y)
        if (raw <= 1e-6) {
          options.onStatusMessage?.('Escolha dois pontos distintos na página PDF para calibrar.')
          calPts = [calPts[0]]
          return
        }
        calRefEl.textContent = `Ref: ${raw.toFixed(1)} pt`
        calForm.hidden = false
        calInput.focus()
      }
    }
  }

  const handleStageMouseMove = (event: MouseEvent): void => {
    if (!isPanning) return
    stageEl.scrollLeft = panScrollLeft - (event.clientX - panStartX)
    stageEl.scrollTop = panScrollTop - (event.clientY - panStartY)
  }

  const handleStageMouseUp = (): void => {
    isPanning = false
  }

  const handleWheel = (event: WheelEvent): void => {
    if (!active || !event.ctrlKey) return
    event.preventDefault()
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15
    zoom = Math.max(0.35, Math.min(4.0, zoom * factor))
    void renderCurrentPage()
  }

  const onPrev = (): void => {
    if (currentPage > 1) {
      currentPage -= 1
      measurePts = []
      calPts = []
      calForm.hidden = true
      void renderCurrentPage()
    }
  }
  const onNext = (): void => {
    if (currentPage < pageCount) {
      currentPage += 1
      measurePts = []
      calPts = []
      calForm.hidden = true
      void renderCurrentPage()
    }
  }
  const onZoomIn = (): void => {
    zoom = Math.min(4.0, zoom * 1.2)
    void renderCurrentPage()
  }
  const onZoomOut = (): void => {
    zoom = Math.max(0.35, zoom / 1.2)
    void renderCurrentPage()
  }
  const onZoomReset = (): void => {
    zoom = 1.0
    void renderCurrentPage()
  }
  const onToggleMeasure = (): void => {
    calForm.hidden = true
    calPts = []
    toolMode = toolMode === 'measure' ? 'pan' : 'measure'
    if (toolMode === 'measure') {
      measurePts = []
      options.onStatusMessage?.('Medição PDF ativa: clique em P1 e P2 na página.')
    }
    renderMeasurementSvg()
    syncToolbar()
  }
  const onToggleCalibrate = (): void => {
    measurePts = []
    calPts = []
    calForm.hidden = true
    toolMode = toolMode === 'calibrate' ? 'pan' : 'calibrate'
    if (toolMode === 'calibrate') {
      options.onStatusMessage?.('Calibração PDF: clique nos pontos A e B de medida conhecida.')
    }
    renderMeasurementSvg()
    syncToolbar()
  }
  const onUnitChange = (): void => {
    if (isMeasurementUnit(unitSelect.value)) {
      scaleStore.setUnit(unitSelect.value)
      renderMeasurementSvg()
      syncToolbar()
    }
  }
  const onResetScale = (): void => {
    scaleStore.reset()
    renderMeasurementSvg()
    syncToolbar()
    options.onStatusMessage?.('Escala PDF resetada para 1:1 (unit).')
  }
  const onCalSubmit = (event: SubmitEvent): void => {
    event.preventDefault()
    if (calPts.length < 2) return
    const raw = Math.hypot(calPts[1].x - calPts[0].x, calPts[1].y - calPts[0].y)
    const known = Number(calInput.value.replace(',', '.'))
    const unit = isMeasurementUnit(calUnitSelect.value) ? calUnitSelect.value : 'm'
    const res = scaleStore.calibrateFromDistance(raw, known, unit)
    if (!res.ok) {
      options.onStatusMessage?.(res.reason)
      return
    }
    calForm.hidden = true
    calInput.value = ''
    calPts = []
    toolMode = 'measure'
    renderMeasurementSvg()
    syncToolbar()
    options.onStatusMessage?.(`Escala PDF calibrada: ${scaleStore.formatScaleBadge()}.`)
  }
  const onCalCancel = (): void => {
    calForm.hidden = true
    calPts = []
    toolMode = 'pan'
    renderMeasurementSvg()
    syncToolbar()
  }

  const unsubscribeScale = scaleStore.subscribe(() => {
    if (active) {
      renderMeasurementSvg()
      syncToolbar()
    }
  })

  prevBtn.addEventListener('click', onPrev)
  nextBtn.addEventListener('click', onNext)
  zoomInBtn.addEventListener('click', onZoomIn)
  zoomOutBtn.addEventListener('click', onZoomOut)
  zoomResetBtn.addEventListener('click', onZoomReset)
  measureBtn.addEventListener('click', onToggleMeasure)
  calibrateBtn.addEventListener('click', onToggleCalibrate)
  unitSelect.addEventListener('change', onUnitChange)
  resetScaleBtn.addEventListener('click', onResetScale)
  calForm.addEventListener('submit', onCalSubmit)
  calCancelBtn.addEventListener('click', onCalCancel)
  stageEl.addEventListener('mousedown', handleStageMouseDown)
  window.addEventListener('mousemove', handleStageMouseMove)
  window.addEventListener('mouseup', handleStageMouseUp)
  stageEl.addEventListener('wheel', handleWheel, { passive: false })

  return {
    element: host,
    openPdfFile,
    close,
    isActive: () => active,
    getCurrentPage: () => currentPage,
    getPageCount: () => pageCount,
    goToPage: async (page: number) => {
      if (!pdfDoc || !active) return
      const clamped = Math.max(1, Math.min(pageCount, Math.round(page)))
      if (clamped !== currentPage) {
        currentPage = clamped
        await renderCurrentPage()
      }
    },
    setAnnotationPickMode: (picking) => {
      toolMode = picking ? 'annotation-pick' : 'pan'
      syncToolbar()
    },
    pageToContainer,
    dispose: () => {
      unsubscribeScale()
      prevBtn.removeEventListener('click', onPrev)
      nextBtn.removeEventListener('click', onNext)
      zoomInBtn.removeEventListener('click', onZoomIn)
      zoomOutBtn.removeEventListener('click', onZoomOut)
      zoomResetBtn.removeEventListener('click', onZoomReset)
      measureBtn.removeEventListener('click', onToggleMeasure)
      calibrateBtn.removeEventListener('click', onToggleCalibrate)
      unitSelect.removeEventListener('change', onUnitChange)
      resetScaleBtn.removeEventListener('click', onResetScale)
      calForm.removeEventListener('submit', onCalSubmit)
      calCancelBtn.removeEventListener('click', onCalCancel)
      stageEl.removeEventListener('mousedown', handleStageMouseDown)
      window.removeEventListener('mousemove', handleStageMouseMove)
      window.removeEventListener('mouseup', handleStageMouseUp)
      stageEl.removeEventListener('wheel', handleWheel)
      close()
      host.remove()
    }
  }
}
