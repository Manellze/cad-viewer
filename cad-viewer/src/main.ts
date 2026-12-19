import './styles/tokens.css'
import './styles/reset.css'
import './styles/layout.css'

import { ApiError, onApiUnauthorized, setAuthToken } from './api/client'
import { can, setPermissionSession } from './auth/permissions'
import {
  downloadRevisionAsFile,
  fetchAuthMe,
  fetchMyAnnotations,
  formatRevisionStatusLabel,
  logoutPlatform,
  type ActiveRevisionContext,
  type AuthMeResponse
} from './api/revisionsApi'
import {
  classifyCadError,
  createCadError,
  type CadViewerError
} from './cad/cadError'
import {
  is3dModelFileName,
  validateCadFile
} from './cad/fileValidation'
import {
  formatMaxFileLimitLabel,
  getEffectiveMaxFileSizeBytes,
  getPerformanceSettings,
  shouldUseHighPerformanceMode,
  subscribePerformanceSettings
} from './state/performanceSettings'
import {
  clearViewerResumeSnapshot,
  readViewerResumeSnapshot,
  saveViewerResumeSnapshot
} from './state/viewerResumeState'
import { ViewerEngine } from './cad/viewerEngine'
import {
  classifyPdfError,
  createPdfViewer,
  type PdfViewerController
} from './pdf/pdfViewer'
import {
  AppStore,
  INITIAL_APP_STATE,
  type ActiveTool,
  type NavigationMode
} from './state/appState'
import { createAppShell } from './ui/appShell'
import {
  createAnnotationsPanel,
  type AnnotationsPanelController
} from './ui/annotationsPanel'
import { createCanvasDropzone } from './ui/dropzone'
import { registerKeyboardShortcuts } from './ui/keyboardShortcuts'
import { createMeasurePanel, type MeasurePanelController } from './ui/measurePanel'
import { createQrModal, type QrModalController } from './ui/qrModal'
import { createShortcutsHelpModal, type ShortcutsHelpModalController } from './ui/shortcutsHelpModal'
import { createSnapOverlay, type SnapOverlayController } from './ui/snapOverlay'
import { createThemeManager, loadPersistedTheme, type ThemeManager } from './ui/themeManager'
import { isViewerRoute, openRevisionInViewerTab } from './viewerLauncher'
import { logDevPerfMetrics } from './utils/perfMetrics'

const RETURN_URL_STORAGE_KEY = 'ac-cad:return-url'

function saveReturnUrl(): void {
  try {
    const dest = window.location.pathname + window.location.search + window.location.hash
    if (dest && dest !== '/') {
      window.sessionStorage.setItem(RETURN_URL_STORAGE_KEY, dest)
    }
  } catch {
    // ignore
  }
}

function consumeReturnUrl(): string | null {
  try {
    const val = window.sessionStorage.getItem(RETURN_URL_STORAGE_KEY)
    if (val) window.sessionStorage.removeItem(RETURN_URL_STORAGE_KEY)
    return val
  } catch {
    return null
  }
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message
  }
  return 'Ocorreu um erro inesperado ao carregar o arquivo CAD.'
}

function bootstrap(): void {
  const mountTarget = document.querySelector<HTMLDivElement>('#app')
  if (!mountTarget) {
    throw new Error('Elemento raiz #app não encontrado no DOM.')
  }

  const initialTheme = loadPersistedTheme('dark')
  const store = new AppStore({
    ...INITIAL_APP_STATE,
    theme: initialTheme
  })
  let engine: ViewerEngine | null = null
  let shellRef: ReturnType<typeof createAppShell> | null = null
  let snapOverlay: SnapOverlayController | null = null
  let measureTool: MeasurePanelController | null = null
  let pdfViewer: PdfViewerController | null = null
  let annotationsPanel: AnnotationsPanelController | null = null
  let qrModal: QrModalController | null = null
  let shortcutsHelpModal: ShortcutsHelpModalController | null = null
  let spacePanPrevMode: NavigationMode | null = null
  let zoomWindowActive = false
  let zoomWindowOverlayEl: HTMLDivElement | null = null
  let zoomWindowRectEl: HTMLDivElement | null = null
  let zoomWindowStartClient: { x: number; y: number } | null = null

  const cancelZoomWindow = (silent = false): void => {
    if (!zoomWindowActive) return
    zoomWindowActive = false
    zoomWindowStartClient = null
    if (zoomWindowOverlayEl) {
      zoomWindowOverlayEl.hidden = true
    }
    if (zoomWindowRectEl) {
      zoomWindowRectEl.hidden = true
    }
    if (!silent) {
      store.setState({ statusMessage: 'Zoom Janela cancelado.' })
    }
  }

  const startZoomWindow = (): void => {
    if (!engine || isLoading || !store.getState().document || !shellRef) return
    if (store.getState().document?.format === 'pdf') {
      store.setState({ statusMessage: 'Zoom Janela disponível para desenhos CAD (.dwg / .dxf).' })
      return
    }
    if (zoomWindowActive) {
      cancelZoomWindow()
      return
    }
    if (store.getState().activeTool !== 'none') {
      setActiveTool('none')
    }
    if (!zoomWindowOverlayEl) {
      zoomWindowOverlayEl = document.createElement('div')
      zoomWindowOverlayEl.className = 'zoom-window-overlay'
      zoomWindowOverlayEl.dataset.role = 'zoom-window-overlay'
      zoomWindowOverlayEl.hidden = true
      zoomWindowRectEl = document.createElement('div')
      zoomWindowRectEl.className = 'zoom-window-box'
      zoomWindowRectEl.hidden = true
      zoomWindowOverlayEl.appendChild(zoomWindowRectEl)
      shellRef.viewportElement.appendChild(zoomWindowOverlayEl)

      zoomWindowOverlayEl.addEventListener('pointerdown', (e) => {
        if (!zoomWindowActive || e.button !== 0 || !zoomWindowOverlayEl || !zoomWindowRectEl) return
        e.preventDefault()
        zoomWindowStartClient = { x: e.clientX, y: e.clientY }
        zoomWindowOverlayEl.setPointerCapture(e.pointerId)
        const bounds = zoomWindowOverlayEl.getBoundingClientRect()
        zoomWindowRectEl.style.left = `${e.clientX - bounds.left}px`
        zoomWindowRectEl.style.top = `${e.clientY - bounds.top}px`
        zoomWindowRectEl.style.width = '0px'
        zoomWindowRectEl.style.height = '0px'
        zoomWindowRectEl.hidden = false
      })

      zoomWindowOverlayEl.addEventListener('pointermove', (e) => {
        if (!zoomWindowActive || !zoomWindowStartClient || !zoomWindowOverlayEl || !zoomWindowRectEl) return
        const bounds = zoomWindowOverlayEl.getBoundingClientRect()
        const x1 = zoomWindowStartClient.x - bounds.left
        const y1 = zoomWindowStartClient.y - bounds.top
        const x2 = e.clientX - bounds.left
        const y2 = e.clientY - bounds.top
        zoomWindowRectEl.style.left = `${Math.min(x1, x2)}px`
        zoomWindowRectEl.style.top = `${Math.min(y1, y2)}px`
        zoomWindowRectEl.style.width = `${Math.abs(x2 - x1)}px`
        zoomWindowRectEl.style.height = `${Math.abs(y2 - y1)}px`
      })

      zoomWindowOverlayEl.addEventListener('pointerup', (e) => {
        if (!zoomWindowActive || !zoomWindowStartClient) return
        const start = zoomWindowStartClient
        const end = { x: e.clientX, y: e.clientY }
        const distPx = Math.hypot(end.x - start.x, end.y - start.y)
        cancelZoomWindow(true)
        if (distPx < 8) {
          engine?.zoomIn()
          store.setState({ statusMessage: 'Zoom aproximado no desenho.' })
          return
        }
        const p1 = engine?.clientToWorld(start.x, start.y)
        const p2 = engine?.clientToWorld(end.x, end.y)
        if (p1 && p2 && engine?.zoomToWorldBox(p1, p2)) {
          store.setState({ statusMessage: 'Zoom Janela aplicado à área selecionada.' })
        }
      })
    }
    zoomWindowActive = true
    zoomWindowOverlayEl.hidden = false
    store.setState({ statusMessage: 'Zoom Janela (W): arraste um retângulo no desenho (Esc para cancelar).' })
  }
  let themeManager: ThemeManager | null = null
  let isLoading = false

  const setActiveTool = (tool: ActiveTool, statusNote?: string): void => {
    if (!engine) {
      return
    }
    const nextTool: ActiveTool = store.getState().document ? tool : 'none'
    if (nextTool === 'measure') {
      annotationsPanel?.cancelPointPick()
    }
    engine.setActiveTool(nextTool)
    if (nextTool !== 'measure') {
      snapOverlay?.clear()
    }
    measureTool?.setActive(nextTool === 'measure')
    store.setState({
      activeTool: nextTool,
      ...(statusNote ? { statusMessage: statusNote } : {})
    })
  }

  const logTechnicalError = (
    scope: string,
    cadError: CadViewerError,
    fileName?: string
  ): void => {
    console.error(
      `[AC CAD Viewer] ${scope} [${cadError.category}]${fileName ? ` (${fileName})` : ''}:`,
      cadError.technicalDetail ?? cadError.message,
      cadError.originalCause ?? cadError
    )
  }

  /**
   * Single centralized CAD file loader shared by `<input type="file">` and canvas drag-and-drop.
   * Enforces concurrency lock (`isLoading`), upfront extension/size validation, real stage
   * progress updates, and guaranteed busy overlay cleanup before displaying errors.
   */
  const loadCadFile = async (
    file: File,
    revisionContext: ActiveRevisionContext | null = null
  ): Promise<void> => {
    if (!engine || !shellRef) {
      return
    }

    if (isLoading) {
      store.setState({
        notice: {
          kind: 'warning',
          title: 'Operação em andamento',
          message: `Aguarde o carregamento atual terminar antes de abrir "${file.name}".`
        }
      })
      return
    }

    if (is3dModelFileName(file.name)) {
      if (file.size <= 0) {
        store.setState({
          status: store.getState().document ? 'ready' : 'error',
          statusMessage: `O arquivo "${file.name}" está vazio (0 bytes) e não pode ser aberto.`,
          notice: {
            kind: 'error',
            title: 'Arquivo 3D inválido',
            message: `O arquivo "${file.name}" está vazio (0 bytes) e não pode ser aberto.`
          }
        })
        return
      }
      const maxAllowedBytes = getEffectiveMaxFileSizeBytes()
      if (file.size > maxAllowedBytes) {
        store.setState({
          status: store.getState().document ? 'ready' : 'error',
          statusMessage: `O arquivo "${file.name}" excede o limite configurado de ${formatMaxFileLimitLabel()}. Ajuste em ⚙ Desempenho.`,
          notice: {
            kind: 'error',
            title: 'Arquivo acima do limite configurado',
            message: `O arquivo "${file.name}" excede o limite de ${formatMaxFileLimitLabel()}. Abra ⚙ Desempenho na barra superior para elevar até 1 GB.`
          }
        })
        return
      }
      if (getPerformanceSettings().disposePreviousScene) {
        pdfViewer?.close()
        void engine.releaseWebglContext()
      }
      const useHighPerf = shouldUseHighPerformanceMode(file.size)
      try {
        await shellRef.openIfcFileInBim(file, revisionContext)
        store.setState({
          activeRevision: revisionContext,
          status: 'ready',
          notice: null,
          statusMessage: useHighPerf
            ? `Modelo 3D "${file.name}" aberto em Modo Alto Desempenho (LOD).`
            : `Modelo 3D "${file.name}" aberto no visualizador BIM/3D.`
        })
      } catch (err) {
        const msg = formatErrorMessage(err)
        shellRef.busyOverlay.hide()
        store.setState({
          status: 'error',
          statusMessage: `Erro ao abrir modelo 3D "${file.name}": ${msg}`,
          notice: {
            kind: 'error',
            title: 'Falha ao carregar modelo 3D / BIM',
            message: msg
          }
        })
      }
      return
    }

    const validation = validateCadFile(file)
    if (!validation.valid) {
      const cadError = createCadError(
        validation.category ?? 'CORRUPT_FILE',
        { fileName: file.name, openErrorMessage: validation.reason },
        new Error(validation.reason)
      )
      logTechnicalError('Validação de arquivo', cadError, file.name)
      shellRef.busyOverlay.hide()
      store.setState({
        status: store.getState().document ? 'ready' : 'error',
        statusMessage: `${cadError.title}: ${validation.reason}`,
        notice: {
          kind: validation.category === 'CORRUPT_FILE' ? 'error' : 'warning',
          title: cadError.title,
          message: validation.reason,
          guidance: cadError.guidance,
          showRetryAction: true,
          category: cadError.category
        }
      })
      return
    }

    // Exit active measurement tool cleanly before loading a new drawing.
    if (store.getState().activeTool !== 'none') {
      setActiveTool('none')
    }

    // ── Fluxo dedicado para arquivos PDF (carregamento lazy de pdfjs-dist) ──
    if (validation.format === 'pdf') {
      if (!pdfViewer) {
        return
      }
      isLoading = true
      const prevDoc = store.getState().document
      const prevWasPdf = prevDoc?.format === 'pdf'
      store.setState({
        status: 'loading',
        statusMessage: `Carregando PDF "${file.name}"...`,
        notice: null
      })

      try {
        shellRef.canvasContainer.hidden = true
        const pdfResult = await pdfViewer.openPdfFile(file)
        isLoading = false
        shellRef.layersDock.resetFilter()
        shellRef.layersDock.clear()
        shellRef.propertiesPanel.clear()
        shellRef.quantityPanel.setSurvey(
          {
            totalEntities: 0,
            totalBlocks: 0,
            onlyVisibleLayers: shellRef.quantityPanel.isVisibleOnly(),
            blocks: [],
            entities: []
          },
          pdfResult.fileName
        )
        snapOverlay?.clear()
        measureTool?.clear()
        measureTool?.resetScale()

        store.setState({
          status: 'ready',
          statusMessage: revisionContext
            ? `Revisão PDF ${revisionContext.documentCode} ${revisionContext.revLabel} (${formatRevisionStatusLabel(revisionContext.status)}) — ${pdfResult.pageCount} página(s).`
            : `PDF "${pdfResult.fileName}" carregado (${pdfResult.pageCount} página(s)).`,
          notice: null,
          activeTool: 'none',
          document: {
            name: pdfResult.fileName,
            sizeBytes: pdfResult.sizeBytes,
            format: 'pdf'
          },
          activeRevision: revisionContext,
          layerCount: 0
        })
        shellRef.platformPanel.setActiveRevisionId(revisionContext?.revisionId ?? null)
        void annotationsPanel?.setRevisionContext(revisionContext)
      } catch (error) {
        shellRef.busyOverlay.hide()
        isLoading = false
        const pdfErr = classifyPdfError(error, file.name)
        console.error(`[AC CAD Viewer] Falha ao abrir PDF (${file.name}):`, error)

        if (!prevWasPdf) {
          pdfViewer.close()
          shellRef.canvasContainer.hidden = false
        }
        const hasPreviousDocument = prevDoc !== null
        store.setState({
          status: hasPreviousDocument ? 'ready' : 'error',
          statusMessage: `${pdfErr.title}: ${pdfErr.message}`,
          notice: {
            kind: 'error',
            title: pdfErr.title,
            message: pdfErr.message,
            guidance: hasPreviousDocument
              ? `${pdfErr.guidance} O documento anterior foi mantido aberto.`
              : pdfErr.guidance,
            showRetryAction: true,
            category: 'CORRUPT_FILE'
          }
        })
      } finally {
        shellRef.busyOverlay.hide()
        isLoading = false
      }
      return
    }

    const prevWasPdfBeforeCad = store.getState().document?.format === 'pdf'
    if (prevWasPdfBeforeCad) {
      pdfViewer?.close()
      shellRef.canvasContainer.hidden = false
    }

    isLoading = true
    const formatLabel = validation.format.toUpperCase()
    const initialStage = engine.isInitialized()
      ? {
          stage: 'read-file' as const,
          message: `Lendo arquivo ${formatLabel}...`,
          percentage: 8
        }
      : {
          stage: 'init-wasm' as const,
          message:
            validation.format === 'dxf'
              ? 'Inicializando visualizador CAD e parser DXF nativo...'
              : 'Carregando motor WASM e Web Workers...',
          percentage: null
        }

    shellRef.busyOverlay.show({ name: file.name, sizeBytes: file.size }, initialStage)
    store.setState({
      status: 'loading',
      statusMessage: initialStage.message,
      notice: null
    })

    try {
      const result = await engine.openCadFile(file, {
        onProgress: (progress) => {
          shellRef?.busyOverlay.update(progress)
          store.setState({
            statusMessage: progress.message
          })
        }
      })

      shellRef.busyOverlay.hide()
      isLoading = false
      shellRef.layersDock.resetFilter()
      shellRef.propertiesPanel.clear()
      snapOverlay?.clear()
      measureTool?.clear()
      measureTool?.resetScale()
      store.setState({
        status: 'ready',
        statusMessage: revisionContext
          ? `Revisão ${revisionContext.documentCode} ${revisionContext.revLabel} (${formatRevisionStatusLabel(revisionContext.status)}) carregada.`
          : `Arquivo "${result.fileName}" (${result.format.toUpperCase()}) carregado com sucesso.`,
        notice: null,
        activeTool: 'none',
        document: {
          name: result.fileName,
          sizeBytes: result.sizeBytes,
          format: result.format
        },
        activeRevision: revisionContext,
        layerCount: result.layerCount
      })
      shellRef.platformPanel.setActiveRevisionId(revisionContext?.revisionId ?? null)
      void annotationsPanel?.setRevisionContext(revisionContext)
      shellRef.layersDock.setLayers(engine.getLayersSnapshot())
      shellRef.quantityPanel.setSurvey(
        engine.getQuantitySurvey({ onlyVisibleLayers: shellRef.quantityPanel.isVisibleOnly() }),
        result.fileName
      )
      shellRef.propertiesPanel.setSelection(engine.getSelectionSnapshot())
    } catch (error) {
      // Always end busy state BEFORE presenting the error banner.
      shellRef.busyOverlay.hide()
      isLoading = false

      const cadError = classifyCadError(error, {
        fileName: file.name,
        format: validation.format
      })
      logTechnicalError('Falha ao abrir arquivo CAD', cadError, file.name)

      const hasPreviousDocument = store.getState().document !== null
      store.setState({
        status: hasPreviousDocument ? 'ready' : 'error',
        statusMessage: `${cadError.title}: ${cadError.message}`,
        notice: {
          kind: 'error',
          title: cadError.title,
          message: cadError.message,
          guidance: hasPreviousDocument
            ? `${cadError.guidance} O desenho anterior foi mantido aberto.`
            : cadError.guidance,
          showRetryAction: true,
          category: cadError.category
        }
      })
      if (hasPreviousDocument) {
        if (prevWasPdfBeforeCad) {
          shellRef.canvasContainer.hidden = true
        } else {
          shellRef.layersDock.setLayers(engine.getLayersSnapshot())
          shellRef.propertiesPanel.setSelection(engine.getSelectionSnapshot())
        }
      }
    } finally {
      shellRef.busyOverlay.hide()
      isLoading = false
    }
  }

  const handleNavigationModeChange = (mode: NavigationMode): void => {
    if (isLoading) {
      return
    }
    if (store.getState().activeTool !== 'none') {
      setActiveTool('none')
    }
    engine?.setNavigationMode(mode)
    store.setState({ navigationMode: mode })
  }

  const handleToggleMeasure = (): void => {
    if (isLoading || !store.getState().document) {
      return
    }
    const isCurrentlyMeasuring = store.getState().activeTool === 'measure'
    if (isCurrentlyMeasuring) {
      setActiveTool('none', 'Modo de medição encerrado. Navegação e seleção restauradas.')
    } else {
      setActiveTool('measure')
    }
  }

  const handleZoomToFit = (): void => {
    if (shellRef?.getAppView() === 'bim') {
      shellRef.phase2Workspace.zoomToFitBim()
      store.setState({
        statusMessage: 'Modelo 3D BIM enquadrado na área visível (Zoom to Fit).',
        notice: null
      })
      return
    }

    if (!engine || isLoading || !store.getState().document) {
      return
    }

    const framed = engine.zoomToFit()
    if (framed) {
      store.setState({
        statusMessage: 'Desenho enquadrado na área visível (Zoom to Fit).',
        notice: null
      })
    } else {
      store.setState({
        statusMessage: 'Não foi possível enquadrar: o desenho não possui limites geométricos válidos.',
        notice: {
          kind: 'warning',
          message: 'O desenho atual não possui geometria válida para enquadramento.'
        }
      })
    }
  }

  const handleExportSvg = async (): Promise<void> => {
    const currentDoc = store.getState().document
    if (!engine || isLoading || !currentDoc) {
      return
    }

    isLoading = true
    store.setState({
      status: 'loading',
      statusMessage: 'Carregando plugin SVG e exportando desenho...',
      notice: null
    })

    try {
      const fileName = await engine.exportSvg(currentDoc.name)
      store.setState({
        status: 'ready',
        statusMessage: `SVG exportado com sucesso: "${fileName}".`,
        notice: null
      })
    } catch (error) {
      const message = formatErrorMessage(error)
      console.error('[AC CAD Viewer] Falha ao exportar SVG:', error)
      store.setState({
        status: 'ready',
        statusMessage: `Erro ao exportar SVG: ${message}`,
        notice: {
          kind: 'error',
          message: `Falha ao exportar SVG: ${message}`
        }
      })
    } finally {
      isLoading = false
    }
  }

  const handleExportPng = async (): Promise<void> => {
    const currentDoc = store.getState().document
    if (!engine || isLoading || !currentDoc) {
      return
    }

    isLoading = true
    store.setState({
      status: 'loading',
      statusMessage: 'Capturando viewport atual em PNG...',
      notice: null
    })

    try {
      const fileName = await engine.exportPng(currentDoc.name)
      store.setState({
        status: 'ready',
        statusMessage: `PNG exportado com sucesso: "${fileName}".`,
        notice: null
      })
    } catch (error) {
      const message = formatErrorMessage(error)
      console.error('[AC CAD Viewer] Falha ao exportar PNG:', error)
      store.setState({
        status: 'ready',
        statusMessage: `Erro ao exportar PNG: ${message}`,
        notice: {
          kind: 'error',
          message: `Falha ao exportar PNG: ${message}`
        }
      })
    } finally {
      isLoading = false
    }
  }

  const handleToggleLayerVisibility = (layerName: string, isOn: boolean): void => {
    if (!engine || isLoading || !store.getState().document) {
      return
    }
    const updated = engine.setLayerVisibility(layerName, isOn)
    if (!updated) {
      shellRef?.layersDock.setLayers(engine.getLayersSnapshot())
    }
  }

  const handleChangeLayerColor = (layerName: string, hexColor: string): void => {
    if (!engine || isLoading || !store.getState().document) {
      return
    }
    const updated = engine.setLayerColor(layerName, hexColor)
    if (!updated) {
      shellRef?.layersDock.setLayers(engine.getLayersSnapshot())
    }
  }

  const handleShowAllLayers = (): void => {
    if (!engine || isLoading || !store.getState().document) {
      return
    }
    engine.showAllLayers()
    shellRef?.layersDock.setLayers(engine.getLayersSnapshot())
  }

  const handleHideOtherLayers = (): void => {
    if (!engine || isLoading || !store.getState().document) {
      return
    }
    engine.hideOtherLayers()
    shellRef?.layersDock.setLayers(engine.getLayersSnapshot())
  }

  const handleClearSelection = (): void => {
    if (!engine || isLoading) {
      return
    }
    engine.clearSelection()
  }

  const handleToggleTheme = (): void => {
    const nextTheme = themeManager?.toggleTheme()
    if (!nextTheme) {
      return
    }
    store.setState({
      theme: nextTheme,
      statusMessage: `Tema ${nextTheme === 'light' ? 'claro' : 'escuro'} ativado.`
    })
  }

  let lastOpenedSource:
    | { kind: 'revision'; context: ActiveRevisionContext; file?: File }
    | { kind: 'file'; file: File }
    | null = null

  const openServerRevision = async (context: ActiveRevisionContext): Promise<void> => {
    if (!shellRef || isLoading) {
      return
    }
    lastOpenedSource = { kind: 'revision', context }
    isLoading = true
    shellRef.busyOverlay.show(
      { name: context.fileName, sizeBytes: 0 },
      {
        stage: 'read-file',
        message: `Baixando ${context.documentCode} ${context.revLabel} do servidor...`,
        percentage: 10
      }
    )
    store.setState({
      status: 'loading',
      statusMessage: `Baixando revisão ${context.revLabel} do servidor...`,
      notice: null
    })

    let downloadedFile: File | null = null
    const revStart = performance.now()
    let fetchMs = 0
    try {
      const fetchStart = performance.now()
      downloadedFile = await downloadRevisionAsFile(context.revisionId, context.fileName, {
        timeoutMs: 30_000,
        onProgress: (loadedBytes, totalBytes) => {
          const loadedMb = (loadedBytes / (1024 * 1024)).toFixed(1)
          const pct =
            totalBytes && totalBytes > 0
              ? Math.min(95, Math.max(12, Math.round(10 + (loadedBytes / totalBytes) * 85)))
              : null
          shellRef?.busyOverlay.update({
            stage: 'read-file',
            message: totalBytes
              ? `Baixando ${context.documentCode} ${context.revLabel} (${loadedMb} / ${(totalBytes / (1024 * 1024)).toFixed(1)} MB)...`
              : `Baixando ${context.documentCode} ${context.revLabel} (${loadedMb} MB)...`,
            percentage: pct
          })
        }
      })
      fetchMs = performance.now() - fetchStart
      // Não fixa referência extra do File em memória (ETag/304 + lastValidDrawing cobrem recarga)
      lastOpenedSource = { kind: 'revision', context }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return
      }
      const msg =
        error instanceof ApiError
          ? error.message
          : formatErrorMessage(error)
      store.setState({
        status: store.getState().document ? 'ready' : 'error',
        statusMessage: `Erro ao abrir revisão ${context.revLabel}: ${msg}`,
        notice: {
          kind: 'error',
          title: 'Falha ao carregar revisão do servidor',
          message: msg
        }
      })
      return
    } finally {
      shellRef.busyOverlay.hide()
      isLoading = false
    }

    if (downloadedFile) {
      const fileToLoad = downloadedFile
      downloadedFile = null
      const lowerLoaded = fileToLoad.name.toLowerCase()
      if (
        lowerLoaded.endsWith('.ifc') ||
        lowerLoaded.endsWith('.glb') ||
        lowerLoaded.endsWith('.gltf')
      ) {
        try {
          await shellRef.openIfcFileInBim(fileToLoad, context)
          store.setState({
            activeRevision: context,
            status: 'ready',
            notice: null,
            statusMessage: `Modelo 3D ${context.documentCode} ${context.revLabel} aberto no visualizador BIM/3D.`
          })
          shellRef.platformPanel.setActiveRevisionId(context.revisionId)
          logDevPerfMetrics('Viewer openServerRevision (BIM 3D)', {
            file: fileToLoad.name,
            sizeKb: Math.round(fileToLoad.size / 1024),
            fetchMs,
            totalMs: performance.now() - revStart
          })
        } catch (err) {
          const msg = formatErrorMessage(err)
          shellRef.busyOverlay.hide()
          store.setState({
            status: 'error',
            statusMessage: `Erro ao abrir modelo 3D ${context.revLabel}: ${msg}`,
            notice: {
              kind: 'error',
              title: 'Falha ao carregar modelo BIM 3D',
              message: msg
            }
          })
        }
        return
      }
      await loadCadFile(fileToLoad, context)
      if (store.getState().document?.format !== 'pdf') {
        engine?.zoomToFit()
      }
      logDevPerfMetrics('Viewer openServerRevision', {
        file: fileToLoad.name,
        sizeKb: Math.round(fileToLoad.size / 1024),
        fetchMs,
        totalMs: performance.now() - revStart
      })
    }
  }

  const handleEscapeShortcut = (): void => {
    if (isLoading) {
      return
    }

    if (shortcutsHelpModal?.isOpen()) {
      shortcutsHelpModal.close()
      return
    }

    if (zoomWindowActive) {
      cancelZoomWindow()
      return
    }

    if (qrModal?.isOpen()) {
      qrModal.close()
      return
    }

    if (annotationsPanel?.isPickingPoint()) {
      annotationsPanel.cancelPointPick()
      store.setState({ statusMessage: 'Captura de ponto para apontamento cancelada.' })
      return
    }

    if (store.getState().activeTool === 'measure') {
      if (measureTool?.isCalibrating()) {
        measureTool.cancelCalibration()
        return
      }
      if (measureTool?.hasDraft()) {
        measureTool.cancelDraft()
        return
      }
      setActiveTool('none', 'Modo de medição encerrado. Navegação e seleção restauradas.')
      return
    }

    if (engine && engine.getSelectionSnapshot().kind !== 'empty') {
      engine.clearSelection()
      shellRef?.quantityPanel.clearActiveSelection()
      store.setState({
        statusMessage: 'Seleção limpa.'
      })
    }
  }

  const shell = createAppShell(mountTarget, store, {
    onFileSelected: (file) => {
      void loadCadFile(file)
    },
    onDismissNotice: () => {
      store.setState({ notice: null })
    },
    onNavigationModeChange: handleNavigationModeChange,
    onToggleMeasure: handleToggleMeasure,
    onZoomToFit: handleZoomToFit,
    onExportSvg: () => {
      void handleExportSvg()
    },
    onExportPng: () => {
      void handleExportPng()
    },
    onToggleTheme: handleToggleTheme,
    onToggleLayerVisibility: handleToggleLayerVisibility,
    onChangeLayerColor: handleChangeLayerColor,
    onShowAllLayers: handleShowAllLayers,
    onHideOtherLayers: handleHideOtherLayers,
    onClearSelection: handleClearSelection,
    onSelectQuantityEntities: (ids, label) => {
      if (!engine || isLoading) {
        return
      }
      if (store.getState().activeTool === 'measure') {
        setActiveTool('none')
      }
      const selected = engine.selectObjectIds(ids)
      store.setState({
        statusMessage:
          selected > 0
            ? `Quantitativo: ${selected} entidade(s) destacada(s) — ${label}.`
            : `Nenhuma entidade disponível para destacar em ${label}.`
      })
    },
    onQuantityVisibleOnlyChange: (onlyVisibleLayers) => {
      if (!engine || !shellRef) {
        return
      }
      const docName = store.getState().document?.name ?? ''
      shellRef.quantityPanel.setSurvey(
        engine.getQuantitySurvey({ onlyVisibleLayers }),
        docName
      )
    },
    onQuantityStatusMessage: (message) => {
      store.setState({ statusMessage: message })
    },
    onOpenServerRevision: (context) => openServerRevision(context),
    onOpenQrModal: (context) => {
      const target = context ?? store.getState().activeRevision
      if (target) {
        void qrModal?.open(target)
      } else {
        qrModal?.openQuickLookup(shellRef?.getActiveObraCode() ?? null)
      }
    },
    onOpenCurrentRevision: () => {
      const rev = store.getState().activeRevision
      if (rev?.currentRevisionId) {
        void shellRef?.platformPanel.openRevisionById(rev.documentId, rev.currentRevisionId)
      }
    },
    onAuthenticated: async (auth: AuthMeResponse) => {
      setPermissionSession(auth)
      shellRef?.setCurrentUser(auth.user)
      shellRef?.setAdminVisible(can('manage_users'))
      shellRef?.phase2Workspace.setAuthenticated(true)
      shellRef?.hideLoginScreen()
      void shellRef?.platformPanel.setAuthenticatedUser(auth.user)
      void fetchMyAnnotations()
        .then((res) => shellRef?.setPendingCount(res.pendingCount))
        .catch(() => {})

      const savedReturn = consumeReturnUrl()
      if (savedReturn && savedReturn !== window.location.pathname + window.location.search) {
        window.location.assign(savedReturn)
        return
      }

      if (isViewerRoute()) {
        await handleViewerRouteBootstrap()
      } else {
        shellRef?.setAppView('projects')
      }

      store.setState({
        statusMessage: `Sessão iniciada como ${auth.user.name} (${auth.user.role}).`,
        notice: null
      })
    },
    onLogout: async () => {
      try {
        await logoutPlatform()
      } catch {
        // Garante saída limpa mesmo se o backend estiver inacessível
        setAuthToken(null)
      }
      setPermissionSession(null)
      shellRef?.setCurrentUser(null)
      shellRef?.setAdminVisible(false)
      shellRef?.setPendingCount(0)
      shellRef?.phase2Workspace.setAuthenticated(false)
      void shellRef?.platformPanel.setAuthenticatedUser(null)
      void annotationsPanel?.setRevisionContext(null)
      qrModal?.close()
      store.setState({ activeRevision: null, notice: null })
      shellRef?.showLoginScreen('Você saiu da sua conta. Faça login para continuar.')
    },
    onOpenRevisionFromPhase2: (documentId, revisionId) => {
      void shellRef?.platformPanel.openRevisionById(documentId, revisionId)
    },
    onOpenAnnotationTarget: (target) => {
      if (!isViewerRoute()) {
        openRevisionInViewerTab({
          documentId: target.documentId,
          revisionId: target.revisionId,
          annotationId: target.annotationId,
          anchorX: target.anchorX,
          anchorY: target.anchorY,
          layerName: target.layerName
        })
        return
      }
      void focusAnnotationInCurrentViewer(target)
    },
    onViewerCreateAnnotation: () => {
      shellRef?.setInspectorTab('annotations')
      store.setState({ inspectorOpen: true })
    },
    onViewerToggleHelp: () => {
      shortcutsHelpModal?.toggle()
    },
    onViewerDownloadActive: () => {
      const rev = store.getState().activeRevision
      if (!rev) return
      void downloadRevisionAsFile(rev.revisionId, rev.fileName).then((file) => {
        const url = URL.createObjectURL(file)
        const a = document.createElement('a')
        a.href = url
        a.download = file.name
        document.body.appendChild(a)
        a.click()
        a.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      })
    },
    onAppViewChange: (view) => {
      // Libera o contexto WebGL do @mlightcad antes de montar Comparativo ou BIM na mesma aba
      if (view === 'compare' || view === 'bim') {
        void engine?.releaseWebglContext()
      }
    },
    onReloadCanvas: () => {
      if (!engine || !shellRef || isLoading) return
      isLoading = true
      const activeDocName =
        store.getState().document?.name ??
        (lastOpenedSource?.kind === 'revision'
          ? lastOpenedSource.context.fileName
          : lastOpenedSource?.file.name) ??
        'Desenho CAD'
      shellRef.busyOverlay.show(
        { name: activeDocName, sizeBytes: 0 },
        { stage: 'init-wasm', message: 'Recriando contexto WebGL e reaplicando o desenho...', percentage: null }
      )
      store.setState({ status: 'loading', notice: null, statusMessage: 'Recarregando canvas WebGL...' })

      void (async () => {
        try {
          const restored = await engine!.reloadCanvas()
          if (restored) {
            store.setState({
              status: 'ready',
              document: {
                name: restored.fileName,
                sizeBytes: restored.sizeBytes,
                format: restored.format
              },
              layerCount: restored.layerCount,
              notice: null,
              statusMessage: `Canvas WebGL restaurado — ${restored.fileName}.`
            })
            return
          }
          if (lastOpenedSource?.kind === 'revision') {
            isLoading = false
            shellRef?.busyOverlay.hide()
            if (lastOpenedSource.file) {
              await loadCadFile(lastOpenedSource.file, lastOpenedSource.context)
            } else {
              await openServerRevision(lastOpenedSource.context)
            }
            return
          }
          if (lastOpenedSource?.kind === 'file') {
            isLoading = false
            shellRef?.busyOverlay.hide()
            await loadCadFile(lastOpenedSource.file)
            return
          }
          store.setState({
            status: 'idle',
            notice: null,
            statusMessage: 'Contexto WebGL reinicializado.'
          })
        } catch (err) {
          const cadError = classifyCadError(err, { fileName: activeDocName })
          logTechnicalError('Falha ao recarregar canvas WebGL', cadError)
          store.setState({
            status: 'error',
            statusMessage: `${cadError.title}: ${cadError.message}`,
            notice: {
              kind: 'error',
              title: cadError.title,
              message: cadError.message,
              guidance: cadError.guidance,
              showRetryAction: true,
              category: 'WEBGL_CONTEXT_LOST'
            }
          })
        } finally {
          isLoading = false
          shellRef?.busyOverlay.hide()
        }
      })()
    },
    onPlatformStatusMessage: (message) => {
      store.setState({ statusMessage: message })
    }
  })
  shellRef = shell

  engine = new ViewerEngine(shell.canvasContainer)
  engine.setNavigationMode(store.getState().navigationMode)

  themeManager = createThemeManager({
    host: shell.canvasContainer,
    initialTheme,
    onThemeApplied: (theme) => {
      engine?.setTheme(theme)
      shell.phase2Workspace.setBimTheme(theme)
    }
  })

  subscribePerformanceSettings((perf) => {
    const activeDocSize = store.getState().document?.sizeBytes ?? 0
    shell.phase2Workspace.setBimPerformanceMode(shouldUseHighPerformanceMode(activeDocSize))
    store.setState({
      statusMessage: `Desempenho atualizado: limite ${formatMaxFileLimitLabel(perf.maxFileSizeMb)} · perfil ${perf.renderProfile === 'auto' ? 'Automático (> 50 MB)' : perf.renderProfile === 'performance' ? 'Alto Desempenho' : 'Alta Precisão'}.`
    })
  })

  snapOverlay = createSnapOverlay({
    viewportElement: shell.viewportElement,
    engine
  })

  const measurementScale = engine.getMeasurementScaleStore()

  measureTool = createMeasurePanel({
    viewportElement: shell.viewportElement,
    canvasContainer: shell.canvasContainer,
    engine,
    snapOverlay,
    scaleStore: measurementScale,
    onRequestExit: () => {
      setActiveTool('none', 'Modo de medição encerrado. Navegação e seleção restauradas.')
    },
    onStatusChange: (message) => {
      store.setState({ statusMessage: message })
    }
  })

  pdfViewer = createPdfViewer({
    viewportElement: shell.viewportElement,
    busyOverlay: shell.busyOverlay,
    scaleStore: measurementScale,
    onStatusMessage: (message) => {
      store.setState({ statusMessage: message })
    },
    onPagePointCaptured: (pt) => {
      annotationsPanel?.captureExternalPoint(pt.x, pt.y, pt.layerTag)
    },
    onPageChange: () => {
      annotationsPanel?.refreshPins()
    }
  })

  annotationsPanel = createAnnotationsPanel({
    viewportElement: shell.viewportElement,
    canvasContainer: shell.canvasContainer,
    engine,
    pdfViewer,
    onRequestExitMeasure: () => {
      if (store.getState().activeTool === 'measure') {
        setActiveTool('none')
      }
    },
    onAnnotationsChanged: () => {
      void fetchMyAnnotations()
        .then((res) => shellRef?.setPendingCount(res.pendingCount))
        .catch(() => {})
    },
    onStatusMessage: (message) => {
      store.setState({ statusMessage: message })
    }
  })
  shell.inspectorAnnotationsHost.appendChild(annotationsPanel.element)

  qrModal = createQrModal(shell.root, {
    onResult: (checkedContext, result) => {
      const active = store.getState().activeRevision
      if (!active || active.revisionId !== checkedContext.revisionId) {
        return
      }
      const nextStatus = result.checkedRevision?.status ?? active.status
      const nextCurrentId = result.currentRevision?.id ?? active.currentRevisionId
      const nextCurrentLabel = result.currentRevision?.revLabel ?? active.currentRevLabel
      if (
        nextStatus !== active.status ||
        nextCurrentId !== active.currentRevisionId ||
        nextCurrentLabel !== active.currentRevLabel
      ) {
        store.setState({
          activeRevision: {
            ...active,
            status: nextStatus,
            currentRevisionId: nextCurrentId,
            currentRevLabel: nextCurrentLabel
          }
        })
      }
    }
  })

  const focusAnnotationInCurrentViewer = async (target: {
    documentId: string
    revisionId: string
    annotationId: string
    anchorX: number | null
    anchorY: number | null
    layerName: string | null
  }): Promise<void> => {
    if (!shellRef) return
    shellRef.setAppView('viewer')
    shellRef.setInspectorTab('annotations')
    store.setState({ inspectorOpen: true })
    await shellRef.platformPanel.openRevisionById(target.documentId, target.revisionId)

    const currentFmt = store.getState().document?.format
    if (target.layerName?.startsWith('BIM3D:')) {
      const restored = shellRef.phase2Workspace.applyBimCameraSnapshot(target.layerName)
      if (restored) {
        store.setState({
          statusMessage: 'Vista 3D do apontamento restaurada no Passeio 1ª Pessoa.'
        })
        return
      }
    }
    if (currentFmt === 'pdf' && pdfViewer?.isActive()) {
      const pageMatch = target.layerName?.match(/^PDF:P(\d+)$/)
      const pageNum = pageMatch ? Number.parseInt(pageMatch[1], 10) : 1
      await pdfViewer.goToPage(pageNum)
    } else if (
      (currentFmt === 'dwg' || currentFmt === 'dxf') &&
      typeof target.anchorX === 'number' &&
      typeof target.anchorY === 'number'
    ) {
      engine?.focusWorldPoint(target.anchorX, target.anchorY)
    }

    annotationsPanel?.focusAnnotation(target.annotationId)
    store.setState({
      statusMessage:
        typeof target.anchorX === 'number' && typeof target.anchorY === 'number'
          ? `Apontamento localizado no desenho (X: ${target.anchorX.toFixed(2)}, Y: ${target.anchorY.toFixed(2)}).`
          : 'Revisão do apontamento aberta no visualizador.'
    })
  }

  const handleViewerRouteBootstrap = async (): Promise<void> => {
    const waitForNextPaint = (): Promise<void> =>
      new Promise((resolve) => window.requestAnimationFrame(() => resolve()))

    const params = new URLSearchParams(window.location.search)
    if (params.get('compare') === '1') {
      shell.setAppView('compare')
      await waitForNextPaint()
      await shell.phase2Workspace.openComparePreset({
        obraId: params.get('obraId'),
        documentId: params.get('documentId'),
        baseRevisionId: params.get('base'),
        targetRevisionId: params.get('target')
      })
      return
    }
    const documentId = params.get('documentId')
    const revisionId = params.get('revisionId')
    if (documentId && revisionId) {
      const annotationId = params.get('annotationId')
      const rawX = params.get('anchorX')
      const rawY = params.get('anchorY')
      const layerName = params.get('layerName')
      if (annotationId) {
        shell.setAppView('viewer')
        await waitForNextPaint()
        await focusAnnotationInCurrentViewer({
          documentId,
          revisionId,
          annotationId,
          anchorX: rawX !== null ? Number(rawX) : null,
          anchorY: rawY !== null ? Number(rawY) : null,
          layerName
        })
      } else {
        shell.setAppView('viewer')
        await waitForNextPaint()
        await shell.platformPanel.openRevisionById(documentId, revisionId)
      }
      return
    }
    shell.setAppView('viewer')
  }

  const unsubscribeUnauthorized = onApiUnauthorized(() => {
    clearViewerResumeSnapshot()
    saveReturnUrl()
    setAuthToken(null)
    setPermissionSession(null)
    shell.setCurrentUser(null)
    shell.setAdminVisible(false)
    shell.setPendingCount(0)
    shell.phase2Workspace.setAuthenticated(false)
    void shell.platformPanel.setAuthenticatedUser(null)
    void annotationsPanel?.setRevisionContext(null)
    qrModal?.close()
    store.setState({
      activeRevision: null,
      notice: null
    })
    shell.showLoginScreen('Sessão encerrada ou expirada. Faça login novamente.')
  })

  // Restauração inicial da sessão via Cookie HttpOnly em GET /api/auth/me (exibe Tela de Login se não autenticado)
  void (async () => {
    try {
      const me = await fetchAuthMe({ suppressUnauthorizedEvent: true })
      setPermissionSession(me)
      shell.setCurrentUser(me.user)
      shell.setAdminVisible(can('manage_users'))
      shell.phase2Workspace.setAuthenticated(true)
      shell.hideLoginScreen()
      await shell.platformPanel.setAuthenticatedUser(me.user)
      void fetchMyAnnotations()
        .then((res) => shell.setPendingCount(res.pendingCount))
        .catch(() => {})
      if (isViewerRoute()) {
        await handleViewerRouteBootstrap()
      } else {
        const resumeSnap = readViewerResumeSnapshot()
        if (resumeSnap?.revisionContext) {
          await openServerRevision(resumeSnap.revisionContext)
        } else {
          shell.setAppView('projects')
        }
      }
    } catch {
      saveReturnUrl()
      setAuthToken(null)
      setPermissionSession(null)
      shell.showLoginScreen()
    }
  })()

  const handlePersistCadOnSuspend = (): void => {
    if (!shellRef) return
    const currentView = shellRef.getAppView()
    const activeRev = store.getState().activeRevision
    if (currentView === 'viewer' && activeRev) {
      saveViewerResumeSnapshot({
        kind: 'cad',
        revisionContext: activeRev,
        obraId: activeRev.obraId,
        fileName: activeRev.fileName,
        camera: null
      })
    }
  }
  const handleVisibilityPersist = (): void => {
    if (document.hidden) {
      handlePersistCadOnSuspend()
    }
  }
  document.addEventListener('visibilitychange', handleVisibilityPersist)
  window.addEventListener('pagehide', handlePersistCadOnSuspend)

  const unsubscribeScale = engine.onMeasurementScaleChange((scale) => {
    shell.coordHud.setScale(scale)
    shell.statusbar.setScale(
      measurementScale.formatScaleBadge(),
      !measurementScale.isDefault()
    )
  })

  shortcutsHelpModal = createShortcutsHelpModal(shell.root)

  const handleToggleMeasureByMode = (targetMode: 'distance' | 'area'): void => {
    if (isLoading || !store.getState().document) return
    cancelZoomWindow(true)
    const isCurrentlyMeasuring = store.getState().activeTool === 'measure'
    if (isCurrentlyMeasuring && measureTool?.getMode() === targetMode) {
      setActiveTool('none', 'Modo de medição encerrado. Navegação e seleção restauradas.')
      return
    }
    measureTool?.setMode(targetMode)
    if (!isCurrentlyMeasuring) {
      setActiveTool('measure')
    }
    store.setState({
      statusMessage:
        targetMode === 'distance'
          ? 'Medir Distância (D) ativo. Clique em P1 e P2 (Backspace desfaz, Esc sai).'
          : 'Medir Área (A) ativo. Marque os vértices e pressione Enter para fechar (Backspace desfaz, Esc sai).'
    })
  }

  const keyboardShortcuts = registerKeyboardShortcuts({
    onOpenFile: () => {
      shell.openFilePicker()
    },
    onSelectMode: () => {
      cancelZoomWindow(true)
      handleNavigationModeChange('selection')
      store.setState({ statusMessage: 'Modo Seleção / Inspeção (V) ativado.' })
    },
    onPanMode: () => {
      cancelZoomWindow(true)
      handleNavigationModeChange('pan')
      store.setState({ statusMessage: 'Modo Pan (H) ativado.' })
    },
    onSpacePanStart: () => {
      if (store.getState().activeTool === 'measure' || zoomWindowActive) return
      const currentMode = store.getState().navigationMode
      if (currentMode !== 'pan') {
        spacePanPrevMode = currentMode
        engine?.setNavigationMode('pan')
        store.setState({ navigationMode: 'pan', statusMessage: 'Pan temporário (Espaço)...' })
      }
    },
    onSpacePanEnd: () => {
      if (spacePanPrevMode !== null) {
        const restore = spacePanPrevMode
        spacePanPrevMode = null
        engine?.setNavigationMode(restore)
        store.setState({ navigationMode: restore })
      }
    },
    onZoomToFit: handleZoomToFit,
    onZoomWindow: startZoomWindow,
    onZoomIn: () => {
      if (engine?.zoomIn()) {
        store.setState({ statusMessage: 'Zoom In (+).' })
      }
    },
    onZoomOut: () => {
      if (engine?.zoomOut()) {
        store.setState({ statusMessage: 'Zoom Out (-).' })
      }
    },
    onToggleMeasureDistance: () => handleToggleMeasureByMode('distance'),
    onToggleMeasureArea: () => handleToggleMeasureByMode('area'),
    onToggleSnap: () => {
      if (!engine) return
      const next = !engine.isSnapEnabled()
      engine.setSnapEnabled(next)
      measureTool?.syncSnapIndicator()
      if (!next) {
        snapOverlay?.clear()
        shell.coordHud.setSnapKind(null)
      }
      store.setState({
        statusMessage: next ? 'OSNAP / Snap (S) ativado.' : 'OSNAP / Snap (S) desativado.'
      })
    },
    onToggleOrtho: () => {
      if (!measureTool) return
      const next = measureTool.toggleOrtho()
      store.setState({
        statusMessage: next ? 'Modo Ortho 0° / 90° (F8 / O) ativado.' : 'Modo Ortho desativado.'
      })
    },
    onToggleLayers: () => {
      const { sidebarOpen } = store.getState()
      if (!sidebarOpen) {
        shell.setSidebarTab('layers')
        store.setState({ sidebarOpen: true, statusMessage: 'Painel de Camadas (L) aberto.' })
      } else {
        store.setState({ sidebarOpen: false, statusMessage: 'Painel de Camadas (L) ocultado.' })
      }
    },
    onToggleCompare: () => {
      const currentView = shell.getAppView()
      if (currentView === 'compare') {
        shell.setAppView('viewer')
        store.setState({ statusMessage: 'Retornado ao Visualizador CAD.' })
      } else {
        shell.setAppView('compare')
      }
    },
    onCreateAnnotation: () => {
      shell.setInspectorTab('annotations')
      store.setState({ inspectorOpen: true })
      const textarea = shell.inspectorAnnotationsHost.querySelector<HTMLTextAreaElement>(
        '[data-role="annotation-body"]'
      )
      window.requestAnimationFrame(() => {
        textarea?.focus()
      })
      store.setState({ statusMessage: 'Painel de Apontamentos (M) pronto para novo registro.' })
    },
    onToggleHelp: () => {
      shortcutsHelpModal?.toggle()
    },
    onEscape: handleEscapeShortcut,
    onEnter: () => {
      if (store.getState().activeTool !== 'measure' || measureTool?.isCalibrating()) {
        return false
      }
      return measureTool?.finishDraft() ?? false
    },
    onBackspace: () => {
      if (store.getState().activeTool !== 'measure' || measureTool?.isCalibrating()) {
        return false
      }
      return measureTool?.removeLastDraftPoint() ?? false
    },
    onEscapeInInput: (activeEl) => {
      if (activeEl.closest('[data-role="calibrate-form"]') && measureTool?.isCalibrating()) {
        measureTool.cancelCalibration()
      }
    },
    isViewerActive: () => shell.getAppView() === 'viewer',
    hasOpenDocument: () => store.getState().document !== null,
    isBusy: () => isLoading
  })

  const unsubscribeCoords = engine.onCoordinatesChange((coords) => {
    shell.coordHud.setCoordinates(coords)
  })

  const unsubscribeSnap = engine.onSnapChange((result) => {
    const isBusy = isLoading || store.getState().document === null
    if (isBusy || !result || !result.snapped || !result.snap) {
      shell.coordHud.setSnapKind(null)
      if (!measureTool?.isActive()) {
        snapOverlay?.clear()
      }
      return
    }
    shell.coordHud.setSnapKind(result.type ?? null)
    if (!measureTool?.isActive()) {
      snapOverlay?.setSnap(result.snap)
    }
  })

  const unsubscribeLayers = engine.onLayersChange((snapshot) => {
    shell.layersDock.setLayers(snapshot)
    if (store.getState().document) {
      shell.quantityPanel.setSurvey(
        engine!.getQuantitySurvey({ onlyVisibleLayers: shell.quantityPanel.isVisibleOnly() }),
        store.getState().document?.name ?? ''
      )
    }
    if (store.getState().layerCount !== snapshot.layers.length) {
      store.setState({ layerCount: snapshot.layers.length })
    }
  })

  const unsubscribeSelection = engine.onSelectionChange((snapshot) => {
    shell.propertiesPanel.setSelection(snapshot)
  })

  const unsubscribeEngineError = engine.onError((cadError) => {
    shell.busyOverlay.hide()
    isLoading = false
    logTechnicalError('Erro de runtime no visualizador', cadError)
    store.setState({
      status: cadError.category === 'WEBGL_CONTEXT_LOST' ? 'error' : store.getState().document ? 'ready' : 'error',
      statusMessage: `${cadError.title}: ${cadError.message}`,
      notice: {
        kind: 'error',
        title: cadError.title,
        message: cadError.message,
        guidance: cadError.guidance,
        showRetryAction: cadError.category !== 'WEBGL_CONTEXT_LOST',
        category: cadError.category
      }
    })
  })

  const unsubscribeContextRestored = engine.onContextRestored(() => {
    const currentState = store.getState()
    const isWebglNotice = currentState.notice?.category === 'WEBGL_CONTEXT_LOST'
    store.setState({
      status: currentState.document ? 'ready' : 'idle',
      statusMessage: 'Contexto gráfico WebGL restaurado.',
      ...(isWebglNotice ? { notice: null } : {})
    })
  })

  const dropzone = createCanvasDropzone(shell.viewportElement, {
    onFileDrop: (file) => {
      void loadCadFile(file)
    },
    onInvalidDrop: (reason) => {
      const cadError = createCadError(
        'CORRUPT_FILE',
        { openErrorMessage: reason },
        new Error(reason)
      )
      logTechnicalError('Arquivo inválido no Drag & Drop', cadError)
      store.setState({
        statusMessage: reason,
        notice: {
          kind: 'warning',
          title: cadError.title,
          message: reason,
          guidance: cadError.guidance,
          showRetryAction: true,
          category: cadError.category
        }
      })
    },
    isDisabled: () => isLoading
  })

  window.addEventListener('beforeunload', () => {
    keyboardShortcuts.dispose()
    unsubscribeUnauthorized()
    unsubscribeScale()
    unsubscribeCoords()
    unsubscribeSnap()
    unsubscribeLayers()
    unsubscribeSelection()
    unsubscribeEngineError()
    unsubscribeContextRestored()
    measureTool?.dispose()
    pdfViewer?.dispose()
    annotationsPanel?.dispose()
    qrModal?.dispose()
    shortcutsHelpModal?.dispose()
    zoomWindowOverlayEl?.remove()
    snapOverlay?.dispose()
    dropzone.dispose()
    void engine?.dispose()
    shell.dispose()
  })
}

bootstrap()
