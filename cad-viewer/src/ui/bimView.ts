/**
 * bimView.ts — Interface da Fase 4: Visualizador BIM/IFC (Vistas, Cortes,
 * Quantitativo IFC com Destaque/Isolamento, Geração de Tarefas no Kanban e
 * Apoio de IA para Levantamento de Orçamento com Revisão Humana).
 */

import { getAuthToken } from '../api/client'
import { createKanbanTask, type KanbanPriority } from '../api/phase2Api'
import {
  createRevisionAnnotation,
  listObraMembers,
  listRevisionAnnotations,
  updateAnnotationStatus,
  type ActiveRevisionContext,
  type AnnotationItem,
  type DisciplineItem,
  type DocumentItem,
  type ObraMemberItem
} from '../api/revisionsApi'
import { can, getPermissionDeniedReason, getPermissionUser } from '../auth/permissions'
import {
  getPerformanceSettings,
  shouldUseHighPerformanceMode
} from '../state/performanceSettings'
import {
  clearViewerResumeSnapshot,
  readViewerResumeSnapshot,
  saveViewerResumeSnapshot
} from '../state/viewerResumeState'
import {
  createBimViewer,
  encodeBimCameraSnapshot,
  parseBimCameraSnapshot,
  resolvePinPointFromSnapshot,
  type BimAnnotationPin,
  type BimCameraPersistState,
  type BimElementEstimatedMetrics,
  type BimEyeHeightPreset,
  type BimMeasureMode,
  type BimMeasureState,
  type BimViewPreset,
  type BimViewerController,
  type BimWalkCameraSnapshot,
  type ClipAxis,
  type ClipPlaneState
} from '../bim/bimViewer'
import {
  MATERIAL_CATEGORIES,
  buildTakeoffCsv,
  computeMaterialConsumption,
  createDefaultMaterialParams,
  formatPtNumber,
  getMaterialCategoryMeta,
  type MaterialCalcParams,
  type MaterialServiceType,
  type MaterialTakeoffEntry
} from '../bim/materialCalculator'
import {
  NETWORK_EQUIPMENT_CATALOG,
  buildNetworkMarkupsCsv,
  buildNextNetworkLabel,
  createNetworkMarkupId,
  getNetworkEquipmentMeta,
  parseNetworkMarkupsJson,
  sanitizeExportFileSlug,
  serializeNetworkMarkupsJson,
  type BimNetworkEquipmentType,
  type BimNetworkMarkupItem
} from '../bim/networkMarkupTypes'
import {
  parseIfcFile,
  type IfcQuantityGroup,
  type ParsedIfcModel
} from '../bim/ifcParser'
import {
  exportBudgetItemsToCsv,
  exportBudgetItemsToJson,
  recordBudgetReviewAudit,
  requestBudgetStructuring,
  type EditableBudgetItem
} from '../budget/budgetAssistant'

export interface BimViewOptions {
  container: HTMLElement
  showBusy: (
    title: string,
    detail?: string,
    meta?: {
      stage?: 'init-wasm' | 'read-file' | 'parse-convert' | 'render' | 'complete'
      percentage?: number | null
      sizeBytes?: number
    }
  ) => void
  hideBusy: () => void
  onBackToProjects?: () => void
  onToggleFullscreen?: () => void
  onExitFullscreen?: () => void
  onStatusMessage?: (message: string) => void
}

export interface BimViewController {
  setContext: (ctx: {
    obraId: string | null
    obraLabel?: string
    disciplines?: DisciplineItem[]
    documents?: DocumentItem[]
  }) => void
  loadIfcFile: (file: File, revisionContext?: ActiveRevisionContext | null) => Promise<void>
  applyCameraSnapshotFromLayerName: (layerName: string | null | undefined) => boolean
  restoreCameraState: (state: BimCameraPersistState) => void
  setCanvasTheme: (theme: 'dark' | 'light') => void
  setPerformanceMode: (highPerformance: boolean) => void
  zoomToFit: () => void
  dispose: () => void
}

type SideTab = 'quantities' | 'properties' | 'annotations' | 'budget'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fmtMetric(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return '—'
  return `${val.toFixed(2)} ${unit}`
}

export function createBimView(options: BimViewOptions): BimViewController {
  const { container, showBusy, hideBusy, onStatusMessage } = options

  let activeObraId: string | null = null
  let activeObraLabel = ''
  let disciplines: DisciplineItem[] = []
  let documents: DocumentItem[] = []

  let model: ParsedIfcModel | null = null
  let activeRevision: ActiveRevisionContext | null = null
  let annotations: AnnotationItem[] = []
  let localSessionAnnotations: AnnotationItem[] = []
  let obraMembers: ObraMemberItem[] = []
  let annotationsLoading = false
  let annotationDraftPrefill = ''
  let pendingCameraSnapshot: BimWalkCameraSnapshot | null = null
  let modalCameraSnapshot: BimWalkCameraSnapshot | null = null
  let modalMentionIds: string[] = []
  let activePinId: string | null = null
  let currentXrayActive = false
  let currentEyeHeight: BimEyeHeightPreset = 1.7
  let currentNoclip = false
  let touchTeleportArmed = false
  let bimSheetOpen = false
  let activeToolSheet: 'none' | 'views' | 'clip' = 'none'
  let measureState: BimMeasureState = {
    mode: 'off',
    points: [],
    segmentLengthsM: [],
    totalDistanceM: 0,
    liveSegmentM: null,
    areaClosed: false,
    areaM2: null,
    perimeterM: null
  }
  let activeModelNotice = ''
  let infoToastTimer: number | null = null
  let sideTab: SideTab = 'quantities'
  let storeyFilter = ''
  let searchFilter = ''
  let activeGroupKey: string | null = null
  let isIsolated = false
  let selectedExpressId: number | null = null

  let clipState: ClipPlaneState = {
    enabled: false,
    axis: 'y',
    positionRatio: 0.65,
    inverted: false
  }

  // Estado do Orçamento IA (revisão humana)
  let budgetNotice = ''
  let budgetMode = ''
  let budgetItems: EditableBudgetItem[] = []

  // Estado do Levantamento de Materiais por Clique no 3D
  let matCardOpen = false
  let matService: MaterialServiceType = 'paint'
  let matParams: MaterialCalcParams = createDefaultMaterialParams()
  let matAreaM2 = 0
  let matVolumeM3 = 0
  let matLengthM = 0
  let matMeasureSource: 'qto' | 'box3' | 'manual' = 'manual'
  let matElementLabel = ''
  let matElementClass = ''
  let matElementStorey = 'Sem pavimento'
  let matDimsLabel = ''
  let matCart: MaterialTakeoffEntry[] = []

  // Estado das Marcações 3D de Infraestrutura de Rede / TI
  let netCardOpen = false
  let netPlacementActive = false
  let netActiveType: BimNetworkEquipmentType = 'wifi_ap'
  let netDefaultShowCoverage = false
  let netDefaultRadiusM = 8
  let netItems: BimNetworkMarkupItem[] = []
  let netSelectedId: string | null = null

  container.innerHTML = ''
  const root = document.createElement('div')
  root.className = 'bim-view'
  container.appendChild(root)

  root.innerHTML = `
    <div class="bim-topbar">
      <div class="bim-topbar__left">
        <button type="button" class="layers-dock__btn platform-btn--accent" data-action="bim-back-projects">← Voltar para Gestão de Projetos</button>
        <label class="compare-btn compare-btn--primary bim-upload-label">
          <span>Abrir arquivo 3D</span>
          <input type="file" accept=".ifc,.glb,.gltf" class="sr-only" data-role="ifc-file-input" />
        </label>
        <button type="button" class="compare-btn bim-topbar-fs-btn" data-action="bim-topbar-fullscreen" aria-label="Tela Cheia">⛶ Tela Cheia</button>
        <span class="bim-file-meta" data-role="ifc-file-meta">Nenhum modelo IFC carregado</span>
      </div>

      <div class="bim-topbar__views" role="group" aria-label="Vistas 3D">
        <button type="button" class="compare-btn" data-bim-view="perspective">Perspectiva</button>
        <button type="button" class="compare-btn" data-bim-view="top">Topo</button>
        <button type="button" class="compare-btn" data-bim-view="front">Frontal</button>
        <button type="button" class="compare-btn" data-bim-view="side">Lateral</button>
        <button type="button" class="compare-btn" data-bim-view="fit">Enquadrar</button>
        <button
          type="button"
          class="compare-btn bim-walk-toggle-btn"
          data-action="bim-toggle-walk"
          aria-pressed="false"
          disabled
          title="Alternar entre Órbita 3D e Passeio Virtual em 1ª Pessoa (altura 1,70 m)"
        >
          🚶 Passeio 1ª Pessoa
        </button>
        <button
          type="button"
          class="compare-btn bim-measure-toggle-btn"
          data-action="bim-toggle-measure"
          aria-pressed="false"
          disabled
          title="Medição 3D multipontos estilo DWG — Distância e Área (tecla M)"
        >
          📏 Medir
        </button>
        <button
          type="button"
          class="compare-btn bim-net-toggle-btn"
          data-action="bim-toggle-net"
          aria-pressed="false"
          disabled
          title="Marcações 3D de Infraestrutura de Rede / TI (Wi-Fi AP, RJ45, Rack, CFTV, Tomada)"
        >
          📡 Rede / TI
        </button>
        <div class="bim-fs-dropdown bim-export-dropdown" data-role="bim-top-export-wrap">
          <button
            type="button"
            class="compare-btn bim-export-trigger-btn"
            data-action="bim-top-export-trigger"
            aria-expanded="false"
            disabled
            title="Exportar ou importar pontuações / marcações 3D (PNG, CSV, JSON)"
          >
            ↓ Exportar ▾
          </button>
          <div class="bim-fs-popover bim-export-menu" data-role="bim-top-export-menu" hidden>
            <button type="button" class="bim-fs-menu-item" data-bim-net-export="png">📷 Exportar Vista (PNG)</button>
            <button type="button" class="bim-fs-menu-item" data-bim-net-export="csv">📊 Exportar Lista (CSV)</button>
            <button type="button" class="bim-fs-menu-item" data-bim-net-export="json">💾 Exportar Projeto (.json)</button>
            <button type="button" class="bim-fs-menu-item" data-bim-net-export="import">📂 Importar (.json)</button>
          </div>
        </div>
        <button
          type="button"
          class="compare-btn bim-info-icon-btn"
          data-action="bim-show-notice"
          hidden
          title="Ver aviso do modelo IFC"
          aria-label="Ver aviso do modelo IFC"
        >
          ℹ
        </button>
      </div>

      <div class="bim-topbar__clip" role="group" aria-label="Plano de corte">
        <label class="compare-toggle">
          <input type="checkbox" data-role="clip-enabled" />
          <span>Corte</span>
        </label>
        <select class="compare-select bim-axis-select" data-role="clip-axis" aria-label="Eixo de corte">
          <option value="y" selected>Eixo Y (Planta)</option>
          <option value="x">Eixo X (Corte X)</option>
          <option value="z">Eixo Z (Corte Z)</option>
        </select>
        <input type="range" min="0" max="100" value="65" class="bim-clip-slider" data-role="clip-pos" aria-label="Posição do corte" />
        <button type="button" class="compare-btn" data-action="clip-invert" title="Inverter direção do corte">Inverter</button>
      </div>
    </div>

    <div class="compare-error" data-role="bim-error" hidden></div>

    <div class="bim-workspace">
      <div class="bim-viewport-card">
        <div class="bim-viewport-stage">
          <div class="bim-viewport-host" data-role="bim-3d-host">
            <div class="bim-empty-3d" data-role="bim-empty-3d">
              <h3>Visualizador BIM / IFC (3D)</h3>
              <p>Clique em <strong>Abrir arquivo 3D</strong> para visualizar o modelo 3D, aplicar vistas, passeio virtual em 1ª pessoa e cortes, extrair quantitativos e estruturar itens de orçamento.</p>
            </div>
          </div>

          <!-- Toast discreto não-bloqueante para avisos Qto_* e ações BIM -->
          <div class="bim-floating-toast" data-role="bim-info" role="status" aria-live="polite" hidden>
            <span class="bim-floating-toast__icon" aria-hidden="true">ℹ</span>
            <span class="bim-floating-toast__text" data-role="bim-info-text"></span>
            <button type="button" class="bim-floating-toast__close" data-action="bim-dismiss-info" aria-label="Fechar aviso">×</button>
          </div>

          <!-- Toolbar Flutuante Compacta no Topo (Modo Tela Cheia 100vw x 100vh) -->
          <div class="bim-fs-pill" data-role="bim-fs-pill" role="toolbar" aria-label="Controles rápidos 3D em Tela Cheia">
            <button
              type="button"
              class="bim-fs-btn bim-fs-btn--mode"
              data-action="bim-fs-toggle-walk"
              aria-pressed="false"
              disabled
              title="Alternar entre Órbita 3D e Passeio 1ª Pessoa"
            >
              🚶 1ª Pessoa
            </button>

            <span class="bim-fs-sep" aria-hidden="true"></span>

            <div class="bim-fs-dropdown" data-role="bim-fs-views-wrap">
              <button type="button" class="bim-fs-btn" data-action="bim-fs-views-trigger" aria-expanded="false">
                Vistas ▾
              </button>
              <div class="bim-fs-popover bim-fs-popover--views" data-role="bim-fs-views-menu" hidden>
                <button type="button" class="bim-fs-menu-item" data-bim-view="perspective">Perspectiva</button>
                <button type="button" class="bim-fs-menu-item" data-bim-view="top">Topo</button>
                <button type="button" class="bim-fs-menu-item" data-bim-view="front">Frontal</button>
                <button type="button" class="bim-fs-menu-item" data-bim-view="side">Lateral</button>
                <button type="button" class="bim-fs-menu-item" data-bim-view="fit">Enquadrar</button>
              </div>
            </div>

            <div class="bim-fs-dropdown" data-role="bim-fs-clip-wrap">
              <button type="button" class="bim-fs-btn" data-action="bim-fs-clip-trigger" aria-expanded="false">
                ✂ Corte
              </button>
              <div class="bim-fs-popover bim-fs-popover--clip" data-role="bim-fs-clip-menu" hidden>
                <label class="bim-fs-clip-check">
                  <input type="checkbox" data-role="fs-clip-enabled" />
                  <span>Ativar plano de corte</span>
                </label>
                <select class="bim-fs-select" data-role="fs-clip-axis" aria-label="Eixo de corte">
                  <option value="y" selected>Eixo Y (Planta)</option>
                  <option value="x">Eixo X (Corte X)</option>
                  <option value="z">Eixo Z (Corte Z)</option>
                </select>
                <input type="range" min="0" max="100" value="65" class="bim-clip-slider bim-fs-slider" data-role="fs-clip-pos" aria-label="Posição do corte" />
                <button type="button" class="bim-fs-btn bim-fs-btn--full" data-action="fs-clip-invert">Inverter direção</button>
              </div>
            </div>

            <button
              type="button"
              class="bim-fs-btn"
              data-action="bim-fs-toggle-measure"
              aria-pressed="false"
              disabled
              title="Medição 3D multipontos — Distância e Área (tecla M)"
            >
              📏 Medir
            </button>

            <button
              type="button"
              class="bim-fs-btn"
              data-action="bim-fs-toggle-net"
              aria-pressed="false"
              disabled
              title="Marcações 3D de Infraestrutura de Rede / TI"
            >
              📡 Rede/TI
            </button>

            <div class="bim-fs-dropdown bim-export-dropdown" data-role="bim-fs-export-wrap">
              <button
                type="button"
                class="bim-fs-btn"
                data-action="bim-fs-export-trigger"
                aria-expanded="false"
                disabled
                title="Exportar ou importar pontuações 3D (PNG, CSV, JSON)"
              >
                ↓ Exportar ▾
              </button>
              <div class="bim-fs-popover bim-export-menu" data-role="bim-fs-export-menu" hidden>
                <button type="button" class="bim-fs-menu-item" data-bim-net-export="png">📷 Exportar Vista (PNG)</button>
                <button type="button" class="bim-fs-menu-item" data-bim-net-export="csv">📊 Exportar Lista (CSV)</button>
                <button type="button" class="bim-fs-menu-item" data-bim-net-export="json">💾 Exportar (.json)</button>
                <button type="button" class="bim-fs-menu-item" data-bim-net-export="import">📂 Importar (.json)</button>
              </div>
            </div>

            <button
              type="button"
              class="bim-fs-btn bim-fs-btn--info"
              data-action="bim-fs-info-btn"
              hidden
              title="Exibir aviso do modelo IFC"
              aria-label="Aviso do modelo IFC"
            >
              ℹ
            </button>

            <span class="bim-fs-sep" aria-hidden="true"></span>

            <button
              type="button"
              class="bim-fs-btn bim-fs-btn--exit"
              data-action="bim-fs-exit"
              title="Sair da Tela Cheia (Esc)"
            >
              🗗 Sair da Tela Cheia
            </button>
          </div>

          <!-- HUD Flutuante Compacto de Medição 3D (estilo DWG: Distância & Área) -->
          <div class="bim-measure-hud" data-role="bim-measure-hud" role="region" aria-label="Medição 3D multipontos" hidden>
            <div class="bim-measure-hud__top">
              <div class="bim-measure-modes" role="group" aria-label="Modo de medição 3D">
                <button type="button" class="bim-measure-mode-btn is-active" data-measure-mode="distance" aria-pressed="true" title="Medir distância entre 2 pontos (P1 → P2)">
                  Distância
                </button>
                <button type="button" class="bim-measure-mode-btn" data-measure-mode="area" aria-pressed="false" title="Medir área e perímetro de polígono 3D (3+ pontos)">
                  Área
                </button>
              </div>
              <div class="bim-measure-actions">
                <button type="button" class="bim-hud-btn bim-hud-btn--accent" data-action="bim-measure-close-area" hidden title="Fechar polígono e calcular Área/Perímetro (Enter ou duplo clique)">
                  ✓ Fechar Área
                </button>
                <button type="button" class="bim-hud-btn" data-action="bim-measure-undo" disabled title="Desfazer último ponto (Backspace ou Ctrl+Z)">
                  ↩ Desfazer
                </button>
                <button type="button" class="bim-hud-btn" data-action="bim-measure-clear" disabled title="Limpar pontos da medição">
                  Limpar
                </button>
                <button type="button" class="bim-ann-modal__close" data-action="bim-measure-exit" title="Sair do modo medição (Esc)" aria-label="Encerrar medição">×</button>
              </div>
            </div>
            <div class="bim-measure-hud__readout" data-role="bim-measure-readout"></div>
            <div class="bim-measure-hud__segments" data-role="bim-measure-segments" hidden></div>
          </div>

          <!-- Modal Compacto Flutuante de Apontamento 3D (funciona também em Tela Cheia) -->
          <div class="bim-ann-modal" data-role="bim-ann-modal" role="dialog" aria-modal="false" aria-label="Registrar Apontamento 3D" hidden>
            <div class="bim-ann-modal__head">
              <span class="bim-ann-modal__title">📍 APONTAMENTO 3D</span>
              <span class="bim-ann-modal__badge" data-role="bim-ann-modal-badge">—</span>
              <button type="button" class="bim-ann-modal__close" data-action="bim-ann-modal-close" aria-label="Fechar">×</button>
            </div>
            <form class="bim-ann-modal__form" data-role="bim-ann-modal-form">
              <div class="bim-ann-modal__coords" data-role="bim-ann-modal-coords"></div>
              <textarea
                class="bim-ann-modal__textarea"
                data-role="bim-ann-modal-text"
                rows="3"
                placeholder="Descreva a interferência ou apontamento (ex.: choque de tubulação com viga)..."
                required
              ></textarea>
              <div class="bim-ann-modal__mention-row" data-role="bim-ann-modal-mention-row" hidden>
                <select class="bim-fs-select bim-ann-modal__mention-select" data-role="bim-ann-modal-mention" aria-label="Mencionar usuário">
                  <option value="">+ Mencionar @usuário (opcional)...</option>
                </select>
                <div class="bim-ann-modal__chips" data-role="bim-ann-modal-chips"></div>
              </div>
              <div class="bim-ann-modal__error" data-role="bim-ann-modal-error" hidden></div>
              <div class="bim-ann-modal__footer">
                <button type="button" class="bim-hud-btn" data-action="bim-ann-modal-close">Cancelar</button>
                <button type="submit" class="bim-hud-btn bim-hud-btn--accent" data-role="bim-ann-modal-submit">Salvar Apontamento</button>
              </div>
            </form>
          </div>

          <!-- Popover Compacto ao Clicar em um Pino 3D (#1, #2...) -->
          <div class="bim-pin-popover" data-role="bim-pin-popover" role="dialog" aria-label="Detalhes do Apontamento 3D" hidden></div>

          <!-- Cards Flutuantes Recolhíveis no Canto Direito: Materiais & Infraestrutura Rede / TI -->
          <div class="bim-mat-dock" data-role="bim-mat-dock" hidden>
            <div class="bim-floating-pills-row">
              <button
                type="button"
                class="bim-mat-toggle-pill"
                data-action="bim-net-toggle"
                aria-expanded="false"
                title="Abrir Marcações 3D de Infraestrutura de Rede / TI"
              >
                <span>📡</span>
                <span data-role="bim-net-pill-label">Rede / TI</span>
                <span class="bim-mat-pill-badge" data-role="bim-net-pill-badge" hidden>0</span>
              </button>
              <button
                type="button"
                class="bim-mat-toggle-pill"
                data-action="bim-mat-toggle"
                aria-expanded="false"
                title="Abrir calculadora rápida de materiais (Pintura, Massa Corrida e Revestimento)"
              >
                <span>📐</span>
                <span data-role="bim-mat-pill-label">Materiais</span>
                <span class="bim-mat-pill-badge" data-role="bim-mat-pill-badge" hidden>0</span>
              </button>
            </div>
            <div class="bim-mat-card" data-role="bim-mat-card" hidden></div>
            <div class="bim-mat-card bim-net-card" data-role="bim-net-card" hidden></div>
            <input type="file" accept=".json,application/json" class="sr-only" data-role="bim-net-import-input" />
          </div>

          <!-- HUD Compacto Único do Passeio 1ª Pessoa (centralizado no rodapé) -->
          <div class="bim-walk-hud" data-role="bim-walk-hud" hidden>
            <div class="bim-walk-hud__top">
              <span class="bim-walk-hud__elev" data-role="bim-walk-elev" title="Elevação atual em relação à base do modelo">Cota: +1,70 m</span>

              <div class="bim-eye-group" role="group" aria-label="Altura de visão">
                <button type="button" class="bim-hud-btn is-active" data-eye-height="1.7" title="Em pé / Padrão (tecla 1)">1,70</button>
                <button type="button" class="bim-hud-btn" data-eye-height="1.15" title="Cadeirante / NBR 9050 (tecla 2)">1,15</button>
                <button type="button" class="bim-hud-btn" data-eye-height="0.85" title="Inspeção baixa / Agachado (tecla C ou 3)">0,85</button>
              </div>

              <button type="button" class="bim-hud-btn" data-action="bim-walk-toggle-measure" aria-pressed="false" title="Medição 3D multipontos — Distância e Área (tecla M)">
                📏 Medir (M)
              </button>

              <button type="button" class="bim-hud-btn" data-action="bim-toggle-xray" aria-pressed="false" title="Modo Raio-X — reduz opacidade de paredes/estruturas (tecla X)">
                👁 Raio-X (X)
              </button>

              <button type="button" class="bim-hud-btn bim-hud-btn--accent" data-action="bim-annotate-here" title="Capturar posição (X, Y, Z) e alvo 3D para apontamento (tecla N)">
                📍 Apontamento (N)
              </button>

              <button type="button" class="bim-hud-btn bim-touch-only-btn" data-action="bim-touch-teleport" aria-pressed="false" title="Toque no piso para teleportar (ou dê 2 toques no piso)">
                🎯 Teleporte
              </button>

              <label class="bim-walk-hud__noclip" title="Atravessar Paredes (Noclip) — desativa colisão e gravidade">
                <input type="checkbox" data-role="bim-noclip" />
                <span>Noclip</span>
              </label>

              <div class="bim-shortcuts-wrap" data-role="bim-shortcuts-wrap">
                <button type="button" class="bim-hud-btn bim-hud-btn--help" data-action="bim-walk-shortcuts" aria-expanded="false" title="Ver comandos do Passeio 1ª Pessoa">
                  ? Atalhos
                </button>
                <div class="bim-shortcuts-popover" data-role="bim-shortcuts-popover" role="tooltip">
                  <div><strong>WASD / Setas</strong> Andar</div>
                  <div><strong>Shift</strong> Correr</div>
                  <div><strong>Q / E</strong> Subir / Descer</div>
                  <div><strong>Arrastar</strong> Olhar ao redor</div>
                  <div><strong>1 / 2 / C</strong> Alturas (1,70 / 1,15 / 0,85 m)</div>
                  <div><strong>M</strong> Medir 3D (Distância / Área)</div>
                  <div><strong>Backspace / Ctrl+Z</strong> Desfazer ponto</div>
                  <div><strong>X</strong> Raio-X</div>
                  <div><strong>N</strong> Apontamento Aqui</div>
                  <div><strong>2× Clique piso</strong> Teleportar (ou fechar área)</div>
                  <div><strong>Esc</strong> Sair da medição / Órbita 3D</div>
                </div>
              </div>

              <button type="button" class="bim-walk-hud__exit" data-action="bim-exit-walk" title="Voltar para modo Órbita 3D (Esc)">
                Órbita
              </button>
            </div>
          </div>

          <!-- Camada de Controles Touch 1ª Pessoa (Joystick Analógico Esquerdo + Controles Direitos) -->
          <div class="bim-touch-walk-layer" data-role="bim-touch-walk-layer" hidden aria-label="Controles de navegação 1ª pessoa por toque">
            <div class="bim-touch-joystick" data-role="bim-touch-joystick" role="application" aria-label="Joystick virtual para caminhar">
              <div class="bim-touch-joystick__ring" aria-hidden="true">
                <span class="bim-touch-joystick__dir bim-touch-joystick__dir--n">▲</span>
                <span class="bim-touch-joystick__dir bim-touch-joystick__dir--s">▼</span>
                <span class="bim-touch-joystick__dir bim-touch-joystick__dir--w">◀</span>
                <span class="bim-touch-joystick__dir bim-touch-joystick__dir--e">▶</span>
              </div>
              <div class="bim-touch-joystick__knob" data-role="bim-touch-joystick-knob"></div>
            </div>

            <div class="bim-touch-right-controls">
              <span class="bim-touch-elev-badge" data-role="bim-touch-elev">+1,70 m</span>
              <button type="button" class="bim-touch-ctrl-btn" data-touch-walk="up" aria-label="Subir (E)">↑</button>
              <button type="button" class="bim-touch-ctrl-btn" data-touch-walk="down" aria-label="Descer (Q)">↓</button>
              <button type="button" class="bim-touch-ctrl-btn bim-touch-ctrl-btn--height" data-action="bim-touch-cycle-height" title="Alternar altura dos olhos (1,70 / 1,15 / 0,85 m)">1,70m</button>
              <button type="button" class="bim-touch-ctrl-btn bim-touch-ctrl-btn--noclip" data-action="bim-touch-noclip" aria-pressed="false" title="Atravessar paredes (Noclip)">Noclip</button>
            </div>
          </div>

          <!-- Dock Flutuante Rolável de Toque para 3D (< 1024px) -->
          <div class="bim-touch-dock p2-no-print" data-role="bim-touch-dock" role="toolbar" aria-label="Ferramentas rápidas 3D">
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="walk" disabled aria-pressed="false" aria-label="Alternar 1ª Pessoa e Órbita">
              <span data-role="touch-walk-icon" aria-hidden="true">🚶</span>
              <span data-role="touch-walk-label">1ª Pessoa</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="views" aria-expanded="false" aria-label="Vistas 3D">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path>
              </svg>
              <span>Vistas</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="clip" aria-expanded="false" aria-label="Plano de Corte">
              <span aria-hidden="true">✂</span>
              <span>Corte</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="distance" disabled aria-pressed="false" aria-label="Medir Distância">
              <span aria-hidden="true">📏</span>
              <span>Distância</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="area" disabled aria-pressed="false" aria-label="Medir Área">
              <span aria-hidden="true">⬠</span>
              <span>Área</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="xray" disabled aria-pressed="false" aria-label="Modo Raio-X">
              <span aria-hidden="true">👁</span>
              <span>Raio-X</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="network" disabled aria-pressed="false" aria-label="Marcações 3D de Rede e TI">
              <span aria-hidden="true">📡</span>
              <span>Rede/TI</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="annotations" aria-label="Apontamentos 3D">
              <span aria-hidden="true">📍</span>
              <span>Apont.</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="layers" aria-label="Camadas, Propriedades e Quantitativo">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
                <polyline points="2 17 12 22 22 17"></polyline>
                <polyline points="2 12 12 17 22 12"></polyline>
              </svg>
              <span>Camadas</span>
            </button>
            <button type="button" class="viewer-touch-dock__btn" data-touch-bim="fullscreen" aria-label="Tela Cheia" aria-pressed="false">
              <span data-role="touch-fs-icon" aria-hidden="true">⛶</span>
              <span data-role="touch-fs-label">Tela Cheia</span>
            </button>
          </div>
        </div>
        <div class="bim-selection-bar" data-role="bim-selection-bar">
          <span data-role="bim-selection-text">Clique em um elemento 3D ou grupo de quantitativo para inspecionar.</span>
          <button type="button" class="compare-btn" data-action="bim-show-all" hidden>Mostrar todos</button>
        </div>
      </div>

      <div class="bim-sheet-backdrop" data-role="bim-sheet-backdrop" hidden></div>

      <!-- Bottom Sheet dedicado para Vistas e Plano de Corte (< 1024px) -->
      <div class="bim-tool-sheet p2-no-print" data-role="bim-tool-sheet" role="dialog" aria-label="Ferramenta 3D" hidden>
        <div class="mobile-sheet-bar" data-role="bim-tool-sheet-handle">
          <span class="mobile-sheet-bar__pill" aria-hidden="true"></span>
          <div class="mobile-sheet-bar__row">
            <span class="mobile-sheet-bar__title" data-role="bim-tool-sheet-title">VISTAS 3D</span>
            <button type="button" class="mobile-sheet-bar__close" data-action="bim-close-tool-sheet" aria-label="Fechar">×</button>
          </div>
        </div>
        <div class="bim-tool-sheet__body" data-role="bim-tool-sheet-views" hidden>
          <div class="bim-tool-sheet__views-grid">
            <button type="button" class="bim-tool-sheet__btn" data-bim-view="perspective">Perspectiva</button>
            <button type="button" class="bim-tool-sheet__btn" data-bim-view="top">Planta / Topo</button>
            <button type="button" class="bim-tool-sheet__btn" data-bim-view="front">Frontal</button>
            <button type="button" class="bim-tool-sheet__btn" data-bim-view="side">Lateral</button>
            <button type="button" class="bim-tool-sheet__btn bim-tool-sheet__btn--wide" data-bim-view="fit">⛶ Enquadrar Modelo Inteiro</button>
          </div>
        </div>
        <div class="bim-tool-sheet__body" data-role="bim-tool-sheet-clip" hidden>
          <label class="bim-tool-sheet__check">
            <input type="checkbox" data-role="touch-clip-enabled" />
            <span>Ativar plano de corte no modelo 3D</span>
          </label>
          <label class="bim-tool-sheet__field">
            <span>Eixo do Corte</span>
            <select class="bim-fs-select" data-role="touch-clip-axis" aria-label="Eixo de corte">
              <option value="y" selected>Eixo Y (Planta / Pavimentos)</option>
              <option value="x">Eixo X (Corte Longitudinal)</option>
              <option value="z">Eixo Z (Corte Transversal)</option>
            </select>
          </label>
          <label class="bim-tool-sheet__field">
            <span>Posição do Corte (<strong data-role="touch-clip-pos-val">65%</strong>)</span>
            <input type="range" min="0" max="100" value="65" class="bim-clip-slider bim-touch-slider" data-role="touch-clip-pos" aria-label="Posição do corte" />
          </label>
          <button type="button" class="bim-tool-sheet__btn bim-tool-sheet__btn--wide" data-action="touch-clip-invert">
            ⇄ Inverter direção do corte
          </button>
        </div>
      </div>

      <aside class="bim-sidepanel" data-role="bim-sidepanel">
        <div class="mobile-sheet-bar" data-role="bim-sidepanel-handle">
          <span class="mobile-sheet-bar__pill" aria-hidden="true"></span>
          <div class="mobile-sheet-bar__row">
            <span class="mobile-sheet-bar__title">PAINEL BIM 3D</span>
            <button type="button" class="mobile-sheet-bar__close" data-action="bim-close-sheet" aria-label="Fechar painel BIM">×</button>
          </div>
        </div>
        <div class="bim-side-tabs" role="tablist">
          <button type="button" class="compare-tab is-active" data-bim-tab="quantities" role="tab">Quantitativo</button>
          <button type="button" class="compare-tab" data-bim-tab="properties" role="tab">Propriedades</button>
          <button type="button" class="compare-tab" data-bim-tab="annotations" role="tab">Apontamentos</button>
          <button type="button" class="compare-tab" data-bim-tab="budget" role="tab">Orçamento IA</button>
        </div>
        <div class="bim-side-content" data-role="bim-side-content"></div>
      </aside>
    </div>
  `

  const fileInput = root.querySelector<HTMLInputElement>('[data-role="ifc-file-input"]')!
  root.querySelector<HTMLButtonElement>('[data-action="bim-back-projects"]')?.addEventListener('click', () => {
    clearViewerResumeSnapshot()
    options.onBackToProjects?.()
  })
  const fileMetaEl = root.querySelector<HTMLSpanElement>('[data-role="ifc-file-meta"]')!
  const errorEl = root.querySelector<HTMLDivElement>('[data-role="bim-error"]')!
  const infoEl = root.querySelector<HTMLDivElement>('[data-role="bim-info"]')!
  const infoTextEl = root.querySelector<HTMLSpanElement>('[data-role="bim-info-text"]')!
  const dismissInfoBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-dismiss-info"]')!
  const topInfoIconBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-show-notice"]')!
  const host3d = root.querySelector<HTMLDivElement>('[data-role="bim-3d-host"]')!
  const selectionTextEl = root.querySelector<HTMLSpanElement>('[data-role="bim-selection-text"]')!
  const showAllBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-show-all"]')!
  const sideContentEl = root.querySelector<HTMLDivElement>('[data-role="bim-side-content"]')!
  const clipEnabledEl = root.querySelector<HTMLInputElement>('[data-role="clip-enabled"]')!
  const clipAxisEl = root.querySelector<HTMLSelectElement>('[data-role="clip-axis"]')!
  const clipPosEl = root.querySelector<HTMLInputElement>('[data-role="clip-pos"]')!
  const clipInvertBtn = root.querySelector<HTMLButtonElement>('[data-action="clip-invert"]')!
  const walkToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-toggle-walk"]')!
  const measureToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-toggle-measure"]')!
  const netTopToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-toggle-net"]')!
  const walkHudEl = root.querySelector<HTMLDivElement>('[data-role="bim-walk-hud"]')!
  const walkElevEl = root.querySelector<HTMLSpanElement>('[data-role="bim-walk-elev"]')!
  const walkNoclipEl = root.querySelector<HTMLInputElement>('[data-role="bim-noclip"]')!
  const walkExitBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-exit-walk"]')!
  const walkMeasureToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-walk-toggle-measure"]')!
  const xrayToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-toggle-xray"]')!
  const annotateHereBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-annotate-here"]')!
  const touchTeleportBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-touch-teleport"]')!
  const touchWalkLayerEl = root.querySelector<HTMLDivElement>('[data-role="bim-touch-walk-layer"]')!
  const touchJoystickEl = root.querySelector<HTMLDivElement>('[data-role="bim-touch-joystick"]')!
  const touchJoystickKnobEl = root.querySelector<HTMLDivElement>('[data-role="bim-touch-joystick-knob"]')!
  const touchElevEl = root.querySelector<HTMLSpanElement>('[data-role="bim-touch-elev"]')!
  const touchCycleHeightBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-touch-cycle-height"]')!
  const touchNoclipBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-touch-noclip"]')!
  const touchWalkBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="walk"]')!
  const touchWalkIconEl = root.querySelector<HTMLSpanElement>('[data-role="touch-walk-icon"]')!
  const touchWalkLabelEl = root.querySelector<HTMLSpanElement>('[data-role="touch-walk-label"]')!
  const touchViewsBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="views"]')!
  const touchClipBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="clip"]')!
  const touchDistanceBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="distance"]')!
  const touchAreaBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="area"]')!
  const touchXrayBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="xray"]')!
  const touchNetworkBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="network"]')!
  const touchAnnBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="annotations"]')!
  const touchLayersBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="layers"]')!
  const touchFsBtn = root.querySelector<HTMLButtonElement>('[data-touch-bim="fullscreen"]')!
  const touchFsIconEl = root.querySelector<HTMLSpanElement>('[data-role="touch-fs-icon"]')!
  const touchFsLabelEl = root.querySelector<HTMLSpanElement>('[data-role="touch-fs-label"]')!
  const topbarFsBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-topbar-fullscreen"]')!
  const bimToolSheetEl = root.querySelector<HTMLDivElement>('[data-role="bim-tool-sheet"]')!
  const bimToolSheetHandleEl = root.querySelector<HTMLDivElement>('[data-role="bim-tool-sheet-handle"]')!
  const bimToolSheetTitleEl = root.querySelector<HTMLSpanElement>('[data-role="bim-tool-sheet-title"]')!
  const bimToolSheetViewsEl = root.querySelector<HTMLDivElement>('[data-role="bim-tool-sheet-views"]')!
  const bimToolSheetClipEl = root.querySelector<HTMLDivElement>('[data-role="bim-tool-sheet-clip"]')!
  const bimCloseToolSheetBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-close-tool-sheet"]')!
  const touchClipEnabledEl = root.querySelector<HTMLInputElement>('[data-role="touch-clip-enabled"]')!
  const touchClipAxisEl = root.querySelector<HTMLSelectElement>('[data-role="touch-clip-axis"]')!
  const touchClipPosEl = root.querySelector<HTMLInputElement>('[data-role="touch-clip-pos"]')!
  const touchClipPosValEl = root.querySelector<HTMLElement>('[data-role="touch-clip-pos-val"]')!
  const touchClipInvertBtn = root.querySelector<HTMLButtonElement>('[data-action="touch-clip-invert"]')!
  const bimSidepanelEl = root.querySelector<HTMLElement>('[data-role="bim-sidepanel"]')!
  const bimSidepanelHandleEl = root.querySelector<HTMLDivElement>('[data-role="bim-sidepanel-handle"]')!
  const bimSheetBackdropEl = root.querySelector<HTMLDivElement>('[data-role="bim-sheet-backdrop"]')!
  const bimCloseSheetBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-close-sheet"]')!
  const eyeHeightBtns = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-eye-height]'))

  const isTouchBimDevice = (): boolean =>
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0 ||
    window.matchMedia('(max-width: 1023px)').matches

  const syncTouchBimClass = (): void => {
    root.classList.toggle('is-bim-touch', isTouchBimDevice())
  }
  syncTouchBimClass()
  window.addEventListener('resize', syncTouchBimClass)
  const shortcutsWrapEl = root.querySelector<HTMLDivElement>('[data-role="bim-shortcuts-wrap"]')!
  const shortcutsBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-walk-shortcuts"]')!

  // Controles do HUD Flutuante de Medição 3D (estilo DWG)
  const measureHudEl = root.querySelector<HTMLDivElement>('[data-role="bim-measure-hud"]')!
  const measureReadoutEl = root.querySelector<HTMLDivElement>('[data-role="bim-measure-readout"]')!
  const measureSegmentsEl = root.querySelector<HTMLDivElement>('[data-role="bim-measure-segments"]')!
  const measureModeBtns = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-measure-mode]'))
  const measureCloseAreaBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-measure-close-area"]')!
  const measureUndoBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-measure-undo"]')!
  const measureClearBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-measure-clear"]')!
  const measureExitBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-measure-exit"]')!

  // Controles da Toolbar Flutuante de Tela Cheia
  const fsWalkToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-toggle-walk"]')!
  const fsMeasureToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-toggle-measure"]')!
  const fsNetToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-toggle-net"]')!
  const topExportTriggerBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-top-export-trigger"]')!
  const topExportMenuEl = root.querySelector<HTMLDivElement>('[data-role="bim-top-export-menu"]')!
  const fsExportTriggerBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-export-trigger"]')!
  const fsExportMenuEl = root.querySelector<HTMLDivElement>('[data-role="bim-fs-export-menu"]')!
  const fsViewsTriggerBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-views-trigger"]')!
  const fsViewsMenuEl = root.querySelector<HTMLDivElement>('[data-role="bim-fs-views-menu"]')!
  const fsClipTriggerBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-clip-trigger"]')!
  const fsClipMenuEl = root.querySelector<HTMLDivElement>('[data-role="bim-fs-clip-menu"]')!
  const fsClipEnabledEl = root.querySelector<HTMLInputElement>('[data-role="fs-clip-enabled"]')!
  const fsClipAxisEl = root.querySelector<HTMLSelectElement>('[data-role="fs-clip-axis"]')!
  const fsClipPosEl = root.querySelector<HTMLInputElement>('[data-role="fs-clip-pos"]')!
  const fsClipInvertBtn = root.querySelector<HTMLButtonElement>('[data-action="fs-clip-invert"]')!
  const fsInfoBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-info-btn"]')!
  const fsExitBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-fs-exit"]')!

  // Modal flutuante de criação e popover de pinos 3D
  const viewportStageEl = root.querySelector<HTMLDivElement>('.bim-viewport-stage')!
  const annModalEl = root.querySelector<HTMLDivElement>('[data-role="bim-ann-modal"]')!
  const annModalBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="bim-ann-modal-badge"]')!
  const annModalCoordsEl = root.querySelector<HTMLDivElement>('[data-role="bim-ann-modal-coords"]')!
  const annModalFormEl = root.querySelector<HTMLFormElement>('[data-role="bim-ann-modal-form"]')!
  const annModalTextEl = root.querySelector<HTMLTextAreaElement>('[data-role="bim-ann-modal-text"]')!
  const annModalMentionRowEl = root.querySelector<HTMLDivElement>('[data-role="bim-ann-modal-mention-row"]')!
  const annModalMentionSelectEl = root.querySelector<HTMLSelectElement>('[data-role="bim-ann-modal-mention"]')!
  const annModalChipsEl = root.querySelector<HTMLDivElement>('[data-role="bim-ann-modal-chips"]')!
  const annModalErrorEl = root.querySelector<HTMLDivElement>('[data-role="bim-ann-modal-error"]')!
  const annModalSubmitBtn = root.querySelector<HTMLButtonElement>('[data-role="bim-ann-modal-submit"]')!
  const pinPopoverEl = root.querySelector<HTMLDivElement>('[data-role="bim-pin-popover"]')!
  const matDockEl = root.querySelector<HTMLDivElement>('[data-role="bim-mat-dock"]')!
  const matToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-mat-toggle"]')!
  const matPillLabelEl = root.querySelector<HTMLSpanElement>('[data-role="bim-mat-pill-label"]')!
  const matPillBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="bim-mat-pill-badge"]')!
  const matCardEl = root.querySelector<HTMLDivElement>('[data-role="bim-mat-card"]')!
  const netToggleBtn = root.querySelector<HTMLButtonElement>('[data-action="bim-net-toggle"]')!
  const netPillBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="bim-net-pill-badge"]')!
  const netCardEl = root.querySelector<HTMLDivElement>('[data-role="bim-net-card"]')!
  const netImportInputEl = root.querySelector<HTMLInputElement>('[data-role="bim-net-import-input"]')!

  const setError = (msg: string): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg
  }

  const hideInfoToast = (): void => {
    if (infoToastTimer !== null) {
      window.clearTimeout(infoToastTimer)
      infoToastTimer = null
    }
    infoEl.hidden = true
  }

  const setInfo = (msg: string, optionsInfo?: { persistentHint?: boolean; durationMs?: number }): void => {
    if (infoToastTimer !== null) {
      window.clearTimeout(infoToastTimer)
      infoToastTimer = null
    }
    if (optionsInfo?.persistentHint) {
      activeModelNotice = msg
      const hasNotice = Boolean(msg)
      topInfoIconBtn.hidden = !hasNotice
      fsInfoBtn.hidden = !hasNotice
      topInfoIconBtn.title = msg || 'Ver aviso do modelo IFC'
      fsInfoBtn.title = msg || 'Aviso do modelo IFC'
    }
    if (!msg) {
      infoEl.hidden = true
      infoTextEl.textContent = ''
      return
    }
    infoTextEl.textContent = msg
    infoEl.hidden = false
    infoToastTimer = window.setTimeout(() => {
      infoToastTimer = null
      infoEl.hidden = true
    }, optionsInfo?.durationMs ?? 6500)
  }

  const closeFsPopovers = (): void => {
    fsViewsMenuEl.hidden = true
    fsViewsTriggerBtn.setAttribute('aria-expanded', 'false')
    fsClipMenuEl.hidden = true
    fsClipTriggerBtn.setAttribute('aria-expanded', 'false')
    topExportMenuEl.hidden = true
    topExportTriggerBtn.setAttribute('aria-expanded', 'false')
    fsExportMenuEl.hidden = true
    fsExportTriggerBtn.setAttribute('aria-expanded', 'false')
    shortcutsWrapEl.classList.remove('is-open')
    shortcutsBtn.setAttribute('aria-expanded', 'false')
  }

  const syncSheetBackdrop = (): void => {
    const isTouchLayout = window.matchMedia('(max-width: 1023px)').matches
    const hasBottomSheet =
      bimSheetOpen ||
      activeToolSheet !== 'none' ||
      (isTouchLayout && (matCardOpen || netCardOpen))
    const hasOverlayPanel = hasBottomSheet || matCardOpen || netCardOpen || !annModalEl.hidden
    bimSheetBackdropEl.hidden = !hasBottomSheet
    root.classList.toggle('is-bim-sheet-open', hasOverlayPanel)
    if (hasOverlayPanel) {
      touchJoystickEl.classList.remove('is-active')
      touchJoystickKnobEl.style.transform = 'translate3d(0, 0, 0)'
      bimViewer?.setTouchWalkInput({ forward: 0, right: 0, vertical: 0 })
    }
  }

  const closeFloatingRightCards = (): void => {
    if (matCardOpen) {
      matCardOpen = false
      matCardEl.hidden = true
      matToggleBtn.classList.remove('is-open')
      matToggleBtn.setAttribute('aria-expanded', 'false')
    }
    if (netCardOpen) {
      netCardOpen = false
      netCardEl.hidden = true
      netToggleBtn.classList.toggle('is-open', netPlacementActive)
      netToggleBtn.setAttribute('aria-expanded', 'false')
      netTopToggleBtn.classList.toggle('is-active', netPlacementActive)
      fsNetToggleBtn.classList.toggle('is-active', netPlacementActive)
      touchNetworkBtn.classList.toggle('is-active', netPlacementActive)
    }
  }

  const setToolSheet = (mode: 'none' | 'views' | 'clip'): void => {
    activeToolSheet = mode
    if (mode !== 'none') {
      closeFloatingRightCards()
    }
    if (mode !== 'none' && bimSheetOpen) {
      bimSheetOpen = false
      bimSidepanelEl.classList.remove('is-sheet-open')
      bimSidepanelEl.style.transform = ''
    }
    bimToolSheetEl.hidden = mode === 'none'
    bimToolSheetEl.classList.toggle('is-sheet-open', mode !== 'none')
    bimToolSheetEl.style.transform = ''
    bimToolSheetViewsEl.hidden = mode !== 'views'
    bimToolSheetClipEl.hidden = mode !== 'clip'
    bimToolSheetTitleEl.textContent = mode === 'clip' ? 'PLANO DE CORTE 3D' : 'VISTAS 3D'
    touchViewsBtn.classList.toggle('is-active', mode === 'views')
    touchViewsBtn.setAttribute('aria-expanded', String(mode === 'views'))
    touchClipBtn.classList.toggle('is-active', mode === 'clip' || clipState.enabled)
    touchClipBtn.setAttribute('aria-expanded', String(mode === 'clip'))
    touchLayersBtn.classList.toggle('is-active', bimSheetOpen && sideTab !== 'annotations')
    touchAnnBtn.classList.toggle('is-active', bimSheetOpen && sideTab === 'annotations')
    syncSheetBackdrop()
  }

  const setBimSheetOpen = (open: boolean, targetTab?: SideTab): void => {
    if (open) {
      closeFloatingRightCards()
    }
    if (open && activeToolSheet !== 'none') {
      setToolSheet('none')
    }
    if (targetTab) {
      sideTab = targetTab
      renderSidePanel()
    }
    bimSheetOpen = open
    bimSidepanelEl.classList.toggle('is-sheet-open', open)
    bimSidepanelEl.style.transform = ''
    touchLayersBtn.classList.toggle('is-active', open && sideTab !== 'annotations')
    touchAnnBtn.classList.toggle('is-active', open && sideTab === 'annotations')
    syncSheetBackdrop()
  }

  const closeAllBimSheets = (): void => {
    closeFloatingRightCards()
    setBimSheetOpen(false)
    setToolSheet('none')
  }

  const getAllActiveAnnotations = (): AnnotationItem[] =>
    activeRevision ? annotations : localSessionAnnotations

  const getAnnotationNumberMap = (list: readonly AnnotationItem[]): Map<string, number> => {
    const map = new Map<string, number>()
    const ordered = [...list].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    )
    ordered.forEach((item, index) => {
      map.set(item.id, index + 1)
    })
    return map
  }

  const syncAnnotationPins = (): void => {
    const list = getAllActiveAnnotations()
    const numMap = getAnnotationNumberMap(list)
    const pins: BimAnnotationPin[] = []
    for (const ann of list) {
      const snap = parseBimCameraSnapshot(ann.layer_name)
      if (!snap) continue
      const pt = resolvePinPointFromSnapshot(snap)
      pins.push({
        id: ann.id,
        number: numMap.get(ann.id) ?? 1,
        x: pt.x,
        y: pt.y,
        z: pt.z,
        status: ann.status
      })
    }
    bimViewer.setAnnotationPins(pins)
  }

  const closePinPopover = (): void => {
    activePinId = null
    pinPopoverEl.hidden = true
    pinPopoverEl.innerHTML = ''
  }

  const closeAnnModal = (): void => {
    modalCameraSnapshot = null
    modalMentionIds = []
    annModalEl.hidden = true
    annModalErrorEl.hidden = true
    annModalErrorEl.textContent = ''
    syncSheetBackdrop()
  }

  const renderModalMentionChips = (): void => {
    const frag = document.createDocumentFragment()
    for (const uid of modalMentionIds) {
      const member = obraMembers.find((m) => m.id === uid)
      if (!member) continue
      const chip = document.createElement('span')
      chip.className = 'bim-ann-modal__chip'
      const label = document.createElement('span')
      label.textContent = `@${member.name}`
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.textContent = '×'
      btn.setAttribute('aria-label', `Remover menção ${member.name}`)
      btn.addEventListener('click', () => {
        modalMentionIds = modalMentionIds.filter((id) => id !== uid)
        renderModalMentionChips()
      })
      chip.append(label, btn)
      frag.appendChild(chip)
    }
    annModalChipsEl.replaceChildren(frag)
  }

  const openFloatingAnnotationModal = (): void => {
    if (!model) return
    closeFsPopovers()
    closePinPopover()

    const snap = bimViewer.getWalkCameraSnapshot()
    modalCameraSnapshot = snap
    modalMentionIds = []
    annModalErrorEl.hidden = true
    annModalErrorEl.textContent = ''

    const hasServerContext = Boolean(activeRevision && getAuthToken())
    const canWriteServer = hasServerContext && can('write_annotation')
    annModalBadgeEl.textContent = hasServerContext
      ? `${activeRevision!.documentCode} ${activeRevision!.revLabel}`
      : 'Sessão local'

    const eyeStr = snap.eyeHeightM.toFixed(2).replace('.', ',')
    annModalCoordsEl.textContent = `Câmera: X ${snap.x.toFixed(2)} · Y ${snap.y.toFixed(2)} · Z ${snap.z.toFixed(2)} • Olhos ${eyeStr} m`
    annModalTextEl.value = ''

    // Menções opcionais quando houver obra/revisão vinculada
    const targetObraId = activeRevision?.obraId ?? activeObraId
    if (canWriteServer && targetObraId) {
      annModalMentionRowEl.hidden = false
      if (obraMembers.length === 0) {
        void listObraMembers(targetObraId)
          .then((loaded) => {
            obraMembers = loaded
            annModalMentionSelectEl.innerHTML = [
              '<option value="">+ Mencionar @usuário (opcional)...</option>',
              ...obraMembers.map(
                (m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (${escapeHtml(m.effectiveRole)})</option>`
              )
            ].join('')
          })
          .catch(() => {})
      }
    } else {
      annModalMentionRowEl.hidden = true
    }

    renderModalMentionChips()
    annModalSubmitBtn.disabled = hasServerContext && !canWriteServer
    annModalSubmitBtn.textContent = hasServerContext
      ? canWriteServer
        ? 'Salvar Apontamento 3D'
        : 'Sem permissão'
      : 'Fixar Pino 3D (Local)'

    annModalEl.hidden = false
    syncSheetBackdrop()
    window.requestAnimationFrame(() => {
      annModalTextEl.focus()
      annModalTextEl.setSelectionRange(annModalTextEl.value.length, annModalTextEl.value.length)
    })
  }

  const openPinPopover = (pinId: string, screenPos?: { clientX: number; clientY: number }): void => {
    const list = getAllActiveAnnotations()
    const ann = list.find((a) => a.id === pinId)
    if (!ann) {
      closePinPopover()
      return
    }
    closeFsPopovers()
    closeAnnModal()

    activePinId = pinId
    const num = getAnnotationNumberMap(list).get(ann.id) ?? 1
    const isResolved = ann.status === 'resolved'
    const statusLabel = isResolved
      ? 'RESOLVIDO'
      : ann.status === 'in_progress'
        ? 'EM ANDAMENTO'
        : 'ABERTO'
    const canResolve = !activeRevision || can('write_annotation')
    const snap = parseBimCameraSnapshot(ann.layer_name)

    pinPopoverEl.innerHTML = `
      <div class="bim-pin-popover__head">
        <span class="bim-pin-popover__num${isResolved ? ' is-resolved' : ''}">#${num}</span>
        <strong class="bim-pin-popover__author">${escapeHtml(ann.author_name || 'Usuário')}</strong>
        <span class="bim-ann-status bim-ann-status--${escapeHtml(ann.status)}">${statusLabel}</span>
        <button type="button" class="bim-ann-modal__close" data-action="bim-pin-close" aria-label="Fechar">×</button>
      </div>
      <p class="bim-pin-popover__body">${escapeHtml(ann.body)}</p>
      <div class="bim-pin-popover__actions">
        ${
          snap
            ? `<button type="button" class="bim-hud-btn" data-action="bim-pin-goto">🎯 Ir para ângulo 3D</button>`
            : ''
        }
        ${
          canResolve
            ? `<button type="button" class="bim-hud-btn ${isResolved ? '' : 'bim-hud-btn--accent'}" data-action="bim-pin-toggle-status">${isResolved ? 'Reabrir' : '✓ Resolver'}</button>`
            : ''
        }
      </div>
    `

    // Posiciona próximo ao clique do pino sem vazar para fora do palco 3D
    const stageRect = viewportStageEl.getBoundingClientRect()
    const popWidth = 300
    const popHeight = 165
    let leftPx = Math.max(14, (stageRect.width - popWidth) / 2)
    let topPx = Math.max(64, (stageRect.height - popHeight) / 2)
    if (screenPos && stageRect.width > 0 && stageRect.height > 0) {
      leftPx = Math.min(
        Math.max(14, screenPos.clientX - stageRect.left + 14),
        Math.max(14, stageRect.width - popWidth - 14)
      )
      topPx = Math.min(
        Math.max(64, screenPos.clientY - stageRect.top - 24),
        Math.max(64, stageRect.height - popHeight - 76)
      )
    }
    pinPopoverEl.style.left = `${Math.round(leftPx)}px`
    pinPopoverEl.style.top = `${Math.round(topPx)}px`
    pinPopoverEl.hidden = false

    pinPopoverEl.querySelector('[data-action="bim-pin-close"]')?.addEventListener('click', closePinPopover)
    pinPopoverEl.querySelector('[data-action="bim-pin-goto"]')?.addEventListener('click', () => {
      if (!snap) return
      bimViewer.applyWalkCameraSnapshot(snap, true)
      onStatusMessage?.(`Teleporte suave para o apontamento #${num}.`)
    })
    const toggleBtn = pinPopoverEl.querySelector<HTMLButtonElement>('[data-action="bim-pin-toggle-status"]')
    toggleBtn?.addEventListener('click', () => {
      const nextStatus: 'open' | 'resolved' = isResolved ? 'open' : 'resolved'
      if (!activeRevision) {
        localSessionAnnotations = localSessionAnnotations.map((item) =>
          item.id === ann.id ? { ...item, status: nextStatus } : item
        )
        syncAnnotationPins()
        if (sideTab === 'annotations') renderSidePanel()
        openPinPopover(ann.id, screenPos)
        return
      }
      toggleBtn.disabled = true
      void (async () => {
        try {
          await updateAnnotationStatus(ann.id, nextStatus)
          await refreshRevisionAnnotations()
          setInfo(nextStatus === 'resolved' ? `Apontamento #${num} marcado como resolvido.` : `Apontamento #${num} reaberto.`)
          if (activePinId === ann.id) {
            openPinPopover(ann.id, screenPos)
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao atualizar status do apontamento.')
          toggleBtn.disabled = false
        }
      })()
    })
  }

  const formatResultQty = (qty: number, unit: string): string => {
    const decimals = unit === 'un' ? 0 : unit === 'm³' ? 3 : 2
    return `${formatPtNumber(qty, decimals)} ${unit}`
  }

  const getCurrentMeasures = () => ({
    areaM2: matAreaM2,
    volumeM3: matVolumeM3,
    lengthM: matLengthM
  })

  const updateMaterialPill = (): void => {
    matDockEl.hidden = !model
    if (matCart.length > 0) {
      matPillBadgeEl.hidden = false
      matPillBadgeEl.textContent = String(matCart.length)
    } else {
      matPillBadgeEl.hidden = true
    }
    const catMeta = getMaterialCategoryMeta(matService)
    const activeVal =
      catMeta.baseMeasure === 'volume'
        ? matVolumeM3
        : catMeta.baseMeasure === 'length'
          ? matLengthM
          : matAreaM2
    const activeUnit =
      catMeta.baseMeasure === 'volume' ? 'm³' : catMeta.baseMeasure === 'length' ? 'm' : 'm²'
    matPillLabelEl.textContent =
      activeVal > 0 && !matCardOpen
        ? `Materiais · ${formatPtNumber(activeVal, catMeta.baseMeasure === 'volume' ? 2 : 1)} ${activeUnit}`
        : 'Materiais'
    matToggleBtn.classList.toggle('is-active', matCardOpen)
    matToggleBtn.setAttribute('aria-expanded', String(matCardOpen))
  }

  const updateMaterialResultDom = (): void => {
    const calc = computeMaterialConsumption(matService, getCurrentMeasures(), matParams)
    const qtyEl = matCardEl.querySelector<HTMLElement>('[data-role="mat-res-qty"]')
    const commEl = matCardEl.querySelector<HTMLElement>('[data-role="mat-res-comm"]')
    const secEl = matCardEl.querySelector<HTMLElement>('[data-role="mat-res-sec"]')
    const detailEl = matCardEl.querySelector<HTMLElement>('[data-role="mat-res-detail"]')
    const addBtn = matCardEl.querySelector<HTMLButtonElement>('[data-action="mat-add-cart"]')
    if (qtyEl) qtyEl.textContent = formatResultQty(calc.quantity, calc.unit)
    if (commEl) commEl.textContent = calc.commercialLabel
    if (secEl) {
      secEl.textContent = calc.secondarySummary
      secEl.hidden = !calc.secondarySummary
    }
    if (detailEl) detailEl.textContent = calc.detailText
    if (addBtn) addBtn.disabled = calc.baseValue <= 0
  }

  const renderMaterialCard = (): void => {
    updateMaterialPill()
    matCardEl.hidden = !matCardOpen || !model
    if (!matCardOpen || !model) return

    const catMeta = getMaterialCategoryMeta(matService)
    const calc = computeMaterialConsumption(matService, getCurrentMeasures(), matParams)
    const sourceBadge =
      matMeasureSource === 'qto'
        ? 'Qto_*'
        : matMeasureSource === 'box3'
          ? 'Box3 3D'
          : 'Manual'

    let serviceFieldsHtml = ''
    if (matService === 'paint') {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>Demãos</span>
          <input type="number" min="1" max="10" step="1" data-mat-param="paint.coats" value="${matParams.paint.coats}" />
        </label>
        <label class="bim-mat-field">
          <span>Rend. (m²/L)</span>
          <input type="number" min="1" max="50" step="0.5" data-mat-param="paint.yieldM2PerLiter" value="${matParams.paint.yieldM2PerLiter}" />
        </label>
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="100" step="1" data-mat-param="paint.wastePercent" value="${matParams.paint.wastePercent}" />
        </label>
      `
    } else if (matService === 'putty') {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>Demãos</span>
          <input type="number" min="1" max="10" step="1" data-mat-param="putty.coats" value="${matParams.putty.coats}" />
        </label>
        <label class="bim-mat-field">
          <span>kg/m² · demão</span>
          <input type="number" min="0.1" max="10" step="0.05" data-mat-param="putty.kgPerM2PerCoat" value="${matParams.putty.kgPerM2PerCoat}" />
        </label>
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="100" step="1" data-mat-param="putty.wastePercent" value="${matParams.putty.wastePercent}" />
        </label>
      `
    } else if (matService === 'masonry') {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>Blocos / m²</span>
          <input type="number" min="1" max="80" step="0.5" data-mat-param="masonry.blocksPerM2" value="${matParams.masonry.blocksPerM2}" />
        </label>
        <label class="bim-mat-field">
          <span>Argamassa (kg/m²)</span>
          <input type="number" min="1" max="60" step="0.5" data-mat-param="masonry.mortarKgPerM2" value="${matParams.masonry.mortarKgPerM2}" />
        </label>
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="100" step="1" data-mat-param="masonry.wastePercent" value="${matParams.masonry.wastePercent}" />
        </label>
      `
    } else if (matService === 'plaster') {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>Espessura (cm)</span>
          <input type="number" min="0.3" max="10" step="0.1" data-mat-param="plaster.thicknessCm" value="${matParams.plaster.thicknessCm}" />
        </label>
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="100" step="1" data-mat-param="plaster.wastePercent" value="${matParams.plaster.wastePercent}" />
        </label>
        <label class="bim-mat-field">
          <span>Cimento (kg/m³)</span>
          <input type="number" min="100" max="500" step="10" data-mat-param="plaster.cementKgPerM3" value="${matParams.plaster.cementKgPerM3}" />
        </label>
      `
    } else if (matService === 'tile') {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>m² / caixa</span>
          <input type="number" min="0.2" max="20" step="0.05" data-mat-param="tile.m2PerBox" value="${matParams.tile.m2PerBox}" />
        </label>
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="100" step="1" data-mat-param="tile.wastePercent" value="${matParams.tile.wastePercent}" />
        </label>
        <label class="bim-mat-field">
          <span>Arg. colante (kg/m²)</span>
          <input type="number" min="1" max="15" step="0.5" data-mat-param="tile.adhesiveKgPerM2" value="${matParams.tile.adhesiveKgPerM2}" />
        </label>
        <label class="bim-mat-field">
          <span>Rejunte (kg/m²)</span>
          <input type="number" min="0.05" max="5" step="0.05" data-mat-param="tile.groutKgPerM2" value="${matParams.tile.groutKgPerM2}" />
        </label>
      `
    } else if (matService === 'concrete') {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="50" step="1" data-mat-param="concrete.wastePercent" value="${matParams.concrete.wastePercent}" />
        </label>
        <label class="bim-mat-field">
          <span>Cim. obra (kg/m³)</span>
          <input type="number" min="200" max="500" step="10" data-mat-param="concrete.cementKgPerM3" value="${matParams.concrete.cementKgPerM3}" />
        </label>
      `
    } else {
      serviceFieldsHtml = `
        <label class="bim-mat-field">
          <span>Perda (%)</span>
          <input type="number" min="0" max="100" step="1" data-mat-param="linear.wastePercent" value="${matParams.linear.wastePercent}" />
        </label>
        <label class="bim-mat-field">
          <span>Barra / peça (m)</span>
          <input type="number" min="0.2" max="12" step="0.1" data-mat-param="linear.pieceLengthM" value="${matParams.linear.pieceLengthM}" />
        </label>
      `
    }

    const categoryOptionsHtml = MATERIAL_CATEGORIES.map(
      (c) => `<option value="${c.id}"${c.id === matService ? ' selected' : ''}>${escapeHtml(c.label)}</option>`
    ).join('')

    // Consolidação do carrinho agrupada por categoria
    const cartSummaryHtml = MATERIAL_CATEGORIES.map((cat) => {
      const group = matCart.filter((item) => item.service === cat.id)
      if (group.length === 0) return ''
      const totalArea = group.reduce((sum, item) => sum + item.areaM2, 0)
      const totalVol = group.reduce((sum, item) => sum + item.volumeM3, 0)
      const totalLen = group.reduce((sum, item) => sum + item.lengthM, 0)
      const totalCalc = computeMaterialConsumption(
        cat.id,
        { areaM2: totalArea, volumeM3: totalVol, lengthM: totalLen },
        matParams
      )
      const baseSummary =
        totalCalc.baseMeasure === 'volume'
          ? `${formatPtNumber(totalVol, 3)} m³`
          : totalCalc.baseMeasure === 'length'
            ? `${formatPtNumber(totalLen, 2)} m`
            : `${formatPtNumber(totalArea, 2)} m²`
      return `
        <div class="bim-mat-total-row">
          <div class="bim-mat-total-row__top">
            <span>${escapeHtml(cat.shortLabel)} (${group.length})</span>
            <strong>${baseSummary} → ${formatResultQty(totalCalc.quantity, totalCalc.unit)}</strong>
          </div>
          <div class="bim-mat-total-row__comm">${escapeHtml(totalCalc.commercialLabel)}</div>
          ${totalCalc.secondarySummary ? `<div class="bim-mat-total-row__sec">${escapeHtml(totalCalc.secondarySummary)}</div>` : ''}
        </div>
      `
    })
      .filter(Boolean)
      .join('')

    const cartSectionHtml =
      matCart.length > 0
        ? `
          <div class="bim-mat-cart">
            <div class="bim-mat-cart__head">
              <span>ACUMULADO (${matCart.length} ${matCart.length === 1 ? 'item' : 'itens'})</span>
              <button type="button" class="bim-mat-link-btn" data-action="mat-clear-cart">Limpar</button>
            </div>
            <ul class="bim-mat-cart__list">
              ${matCart
                .map((item) => {
                  const meta = getMaterialCategoryMeta(item.service)
                  const measureTxt =
                    meta.baseMeasure === 'volume'
                      ? `${formatPtNumber(item.volumeM3, 3)} m³`
                      : meta.baseMeasure === 'length'
                        ? `${formatPtNumber(item.lengthM, 2)} m`
                        : `${formatPtNumber(item.areaM2, 2)} m²`
                  return `
                    <li class="bim-mat-cart__item">
                      <span class="bim-mat-cart__name" title="${escapeHtml(item.elementName)}">${escapeHtml(item.elementName)}</span>
                      <span class="bim-mat-cart__meta">${escapeHtml(meta.shortLabel)} · ${measureTxt}</span>
                      <button type="button" class="bim-mat-cart__rm" data-remove-mat-id="${escapeHtml(item.id)}" aria-label="Remover item">×</button>
                    </li>
                  `
                })
                .join('')}
            </ul>
            <div class="bim-mat-totals">${cartSummaryHtml}</div>
            <div class="bim-mat-cart__actions">
              <button type="button" class="bim-hud-btn" data-action="mat-copy-csv" title="Copiar CSV para a área de transferência">📋 Copiar</button>
              <button type="button" class="bim-hud-btn" data-action="mat-export-csv" title="Baixar levantamento em CSV">↓ CSV</button>
              <button type="button" class="bim-hud-btn bim-hud-btn--accent" data-action="mat-send-budget" title="Enviar soma consolidada para a aba Orçamento">→ Orçamento</button>
            </div>
          </div>
        `
        : ''

    matCardEl.innerHTML = `
      <div class="bim-mat-card__head">
        <span class="bim-mat-card__title">📐 LEVANTAMENTO 3D</span>
        <button type="button" class="bim-ann-modal__close" data-action="mat-collapse" title="Recolher calculadora" aria-label="Recolher">–</button>
      </div>

      <div class="bim-mat-card__body">
        <div class="bim-mat-selected">
          <div class="bim-mat-selected__top">
            <span class="bim-mat-selected__name" title="${escapeHtml(matElementLabel || 'Clique em uma parede, piso, viga ou pilar no 3D')}">
              ${escapeHtml(matElementLabel || 'Clique em um elemento 3D')}
            </span>
            <span class="bim-mat-src-pill">${sourceBadge}</span>
          </div>
          ${matDimsLabel ? `<div class="bim-mat-selected__dims">Box3 aprox.: ${escapeHtml(matDimsLabel)}</div>` : ''}
        </div>

        <label class="bim-mat-field bim-mat-cat-field">
          <span>Categoria de Material</span>
          <select class="bim-mat-select" data-role="mat-service-select">${categoryOptionsHtml}</select>
        </label>

        <div class="bim-mat-measures-grid" aria-label="Medidas extraídas do elemento">
          <label class="bim-mat-field${catMeta.baseMeasure === 'area' ? ' bim-mat-field--area' : ''}">
            <span>Área (m²)</span>
            <input type="number" min="0" step="0.01" data-role="mat-area-input" value="${matAreaM2 > 0 ? matAreaM2.toFixed(2) : ''}" placeholder="0,00" />
          </label>
          <label class="bim-mat-field${catMeta.baseMeasure === 'volume' ? ' bim-mat-field--area' : ''}">
            <span>Vol. (m³)</span>
            <input type="number" min="0" step="0.001" data-role="mat-vol-input" value="${matVolumeM3 > 0 ? matVolumeM3.toFixed(3) : ''}" placeholder="0,000" />
          </label>
          <label class="bim-mat-field${catMeta.baseMeasure === 'length' ? ' bim-mat-field--area' : ''}">
            <span>Comp./Perím. (m)</span>
            <input type="number" min="0" step="0.01" data-role="mat-len-input" value="${matLengthM > 0 ? matLengthM.toFixed(2) : ''}" placeholder="0,00" />
          </label>
        </div>

        <div class="bim-mat-inputs">${serviceFieldsHtml}</div>

        <div class="bim-mat-result">
          <div class="bim-mat-result__main">
            <span class="bim-mat-result__label">Consumo estimado</span>
            <strong class="bim-mat-result__qty" data-role="mat-res-qty">${formatResultQty(calc.quantity, calc.unit)}</strong>
          </div>
          <div class="bim-mat-result__comm" data-role="mat-res-comm">${escapeHtml(calc.commercialLabel)}</div>
          <div class="bim-mat-result__sec" data-role="mat-res-sec" ${calc.secondarySummary ? '' : 'hidden'}>${escapeHtml(calc.secondarySummary)}</div>
          <div class="bim-mat-result__detail" data-role="mat-res-detail">${escapeHtml(calc.detailText)}</div>
          <button type="button" class="bim-hud-btn bim-hud-btn--accent bim-mat-add-btn" data-action="mat-add-cart" ${calc.baseValue <= 0 ? 'disabled' : ''}>
            + Somar ao Levantamento
          </button>
        </div>

        ${cartSectionHtml}
      </div>
    `

    matCardEl.querySelector('[data-action="mat-collapse"]')?.addEventListener('click', () => {
      matCardOpen = false
      renderMaterialCard()
      syncSheetBackdrop()
    })

    matCardEl.querySelector<HTMLSelectElement>('[data-role="mat-service-select"]')?.addEventListener('change', (e) => {
      const nextSvc = (e.target as HTMLSelectElement).value as MaterialServiceType
      matService = nextSvc
      renderMaterialCard()
    })

    matCardEl.querySelector<HTMLInputElement>('[data-role="mat-area-input"]')?.addEventListener('input', (e) => {
      const val = Number.parseFloat((e.target as HTMLInputElement).value)
      matAreaM2 = Number.isFinite(val) && val >= 0 ? Math.round(val * 100) / 100 : 0
      matMeasureSource = 'manual'
      updateMaterialResultDom()
      updateMaterialPill()
    })

    matCardEl.querySelector<HTMLInputElement>('[data-role="mat-vol-input"]')?.addEventListener('input', (e) => {
      const val = Number.parseFloat((e.target as HTMLInputElement).value)
      matVolumeM3 = Number.isFinite(val) && val >= 0 ? Math.round(val * 1000) / 1000 : 0
      matMeasureSource = 'manual'
      updateMaterialResultDom()
      updateMaterialPill()
    })

    matCardEl.querySelector<HTMLInputElement>('[data-role="mat-len-input"]')?.addEventListener('input', (e) => {
      const val = Number.parseFloat((e.target as HTMLInputElement).value)
      matLengthM = Number.isFinite(val) && val >= 0 ? Math.round(val * 100) / 100 : 0
      matMeasureSource = 'manual'
      updateMaterialResultDom()
      updateMaterialPill()
    })

    matCardEl.querySelectorAll<HTMLInputElement>('[data-mat-param]').forEach((input) => {
      input.addEventListener('input', () => {
        const val = Number.parseFloat(input.value)
        if (!Number.isFinite(val) || val < 0) return
        const key = input.dataset.matParam
        if (key === 'paint.coats') matParams.paint.coats = val
        else if (key === 'paint.yieldM2PerLiter') matParams.paint.yieldM2PerLiter = val
        else if (key === 'paint.wastePercent') matParams.paint.wastePercent = val
        else if (key === 'putty.coats') matParams.putty.coats = val
        else if (key === 'putty.kgPerM2PerCoat') matParams.putty.kgPerM2PerCoat = val
        else if (key === 'putty.wastePercent') matParams.putty.wastePercent = val
        else if (key === 'masonry.blocksPerM2') matParams.masonry.blocksPerM2 = val
        else if (key === 'masonry.mortarKgPerM2') matParams.masonry.mortarKgPerM2 = val
        else if (key === 'masonry.wastePercent') matParams.masonry.wastePercent = val
        else if (key === 'plaster.thicknessCm') matParams.plaster.thicknessCm = val
        else if (key === 'plaster.wastePercent') matParams.plaster.wastePercent = val
        else if (key === 'plaster.cementKgPerM3') matParams.plaster.cementKgPerM3 = val
        else if (key === 'tile.m2PerBox') matParams.tile.m2PerBox = val
        else if (key === 'tile.wastePercent') matParams.tile.wastePercent = val
        else if (key === 'tile.adhesiveKgPerM2') matParams.tile.adhesiveKgPerM2 = val
        else if (key === 'tile.groutKgPerM2') matParams.tile.groutKgPerM2 = val
        else if (key === 'concrete.wastePercent') matParams.concrete.wastePercent = val
        else if (key === 'concrete.cementKgPerM3') matParams.concrete.cementKgPerM3 = val
        else if (key === 'linear.wastePercent') matParams.linear.wastePercent = val
        else if (key === 'linear.pieceLengthM') matParams.linear.pieceLengthM = val
        updateMaterialResultDom()
      })
    })

    matCardEl.querySelector('[data-action="mat-add-cart"]')?.addEventListener('click', () => {
      const currentCalc = computeMaterialConsumption(matService, getCurrentMeasures(), matParams)
      if (currentCalc.baseValue <= 0) return
      const entry: MaterialTakeoffEntry = {
        id: `mat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        expressID: selectedExpressId,
        elementName:
          matElementLabel ||
          `${currentCalc.serviceLabel} (${formatPtNumber(currentCalc.baseValue, currentCalc.baseUnit === 'm³' ? 3 : 2)} ${currentCalc.baseUnit})`,
        ifcClass: matElementClass || 'MANUAL',
        storey: matElementStorey || 'Sem pavimento',
        service: matService,
        areaM2: matAreaM2,
        volumeM3: matVolumeM3,
        lengthM: matLengthM,
        measureSource: matMeasureSource
      }
      matCart = [...matCart, entry]
      renderMaterialCard()
      setInfo(
        `${currentCalc.serviceLabel} somado ao levantamento. Total: ${matCart.length} item(ns).`,
        { durationMs: 3200 }
      )
    })

    matCardEl.querySelectorAll<HTMLButtonElement>('[data-remove-mat-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const rmId = btn.dataset.removeMatId
        matCart = matCart.filter((item) => item.id !== rmId)
        renderMaterialCard()
      })
    })

    matCardEl.querySelector('[data-action="mat-clear-cart"]')?.addEventListener('click', () => {
      matCart = []
      renderMaterialCard()
    })

    matCardEl.querySelector('[data-action="mat-copy-csv"]')?.addEventListener('click', () => {
      const csv = buildTakeoffCsv(matCart, matParams)
      void navigator.clipboard
        ?.writeText(csv)
        .then(() => {
          setInfo('CSV do levantamento de materiais copiado para a área de transferência.', { durationMs: 3500 })
        })
        .catch(() => {
          setError('Não foi possível copiar para a área de transferência. Use o botão ↓ CSV.')
        })
    })

    matCardEl.querySelector('[data-action="mat-export-csv"]')?.addEventListener('click', () => {
      const csv = buildTakeoffCsv(matCart, matParams)
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      const baseName = (model?.fileName ?? 'modelo-3d').replace(/\.[^.]+$/, '')
      a.href = url
      a.download = `levantamento-materiais-${baseName}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setInfo('Arquivo CSV do levantamento de materiais baixado.', { durationMs: 3500 })
    })

    matCardEl.querySelector('[data-action="mat-send-budget"]')?.addEventListener('click', () => {
      if (matCart.length === 0) return
      const newBudgetItems: EditableBudgetItem[] = []
      for (const cat of MATERIAL_CATEGORIES) {
        const group = matCart.filter((i) => i.service === cat.id)
        if (group.length === 0) continue
        const totalArea = Math.round(group.reduce((sum, i) => sum + i.areaM2, 0) * 100) / 100
        const totalVol = Math.round(group.reduce((sum, i) => sum + i.volumeM3, 0) * 1000) / 1000
        const totalLen = Math.round(group.reduce((sum, i) => sum + i.lengthM, 0) * 100) / 100
        const res = computeMaterialConsumption(
          cat.id,
          { areaM2: totalArea, volumeM3: totalVol, lengthM: totalLen },
          matParams
        )
        const storeys = Array.from(new Set(group.map((g) => g.storey))).join(', ')
        const baseDesc =
          res.baseMeasure === 'volume'
            ? `${formatPtNumber(totalVol, 3)} m³`
            : res.baseMeasure === 'length'
              ? `${formatPtNumber(totalLen, 2)} m`
              : `${formatPtNumber(totalArea, 2)} m²`
        newBudgetItems.push({
          id: `takeoff-${cat.id}-${Date.now()}`,
          serviceName: `${res.serviceLabel} — Levantamento 3D (${baseDesc})`,
          discipline: res.discipline,
          unit: res.unit,
          quantity: res.quantity,
          ifcClass: Array.from(new Set(group.map((g) => g.ifcClass))).slice(0, 3).join(', '),
          storey: storeys || 'Modelo 3D',
          elementCount: group.length,
          notes: [
            `Sugestão comercial: ${res.commercialLabel}.`,
            res.secondarySummary ? `${res.secondarySummary}.` : '',
            `Parâmetros: ${res.detailText}.`
          ]
            .filter(Boolean)
            .join(' '),
          reviewAlerts: group.some((g) => g.measureSource === 'box3')
            ? ['Medidas estimadas via Box3 3D em elementos sem Qto_* — validar antes de contratar.']
            : [],
          confidence: group.every((g) => g.measureSource === 'qto') ? 'alta' : 'media',
          approvedByHuman: false
        })
      }

      budgetItems = [...newBudgetItems, ...budgetItems]
      budgetMode = 'heuristic_fallback'
      budgetNotice = `${newBudgetItems.length} categoria(s) consolidada(s) do Levantamento 3D adicionada(s) ao Orçamento para revisão humana.`
      sideTab = 'budget'
      options.onExitFullscreen?.()
      renderSidePanel()
      setInfo(budgetNotice, { durationMs: 5000 })
      onStatusMessage?.(budgetNotice)
    })
  }

  matToggleBtn.addEventListener('click', () => {
    matCardOpen = !matCardOpen
    if (matCardOpen) {
      closeFsPopovers()
      closePinPopover()
      if (netCardOpen) {
        netCardOpen = false
        netCardEl.hidden = true
      }
      if (bimSheetOpen || activeToolSheet !== 'none') {
        closeAllBimSheets()
      }
    }
    renderMaterialCard()
    syncNetworkUiButtons()
    syncSheetBackdrop()
  })

  // ── Painel Flutuante / Bottom Sheet: Marcações 3D de Infraestrutura de Rede / TI ──

  const syncNetworkUiButtons = (): void => {
    const hasModel = Boolean(model)
    netTopToggleBtn.disabled = !hasModel
    fsNetToggleBtn.disabled = !hasModel
    touchNetworkBtn.disabled = !hasModel
    topExportTriggerBtn.disabled = !hasModel
    fsExportTriggerBtn.disabled = !hasModel

    root.querySelectorAll<HTMLButtonElement>('[data-bim-net-export]').forEach((btn) => {
      const kind = btn.dataset.bimNetExport
      if (kind === 'csv' || kind === 'json') {
        btn.disabled = !hasModel || netItems.length === 0
      } else {
        btn.disabled = !hasModel
      }
    })

    const activeVisual = netCardOpen || netPlacementActive
    netTopToggleBtn.classList.toggle('is-active', activeVisual)
    netTopToggleBtn.setAttribute('aria-pressed', String(activeVisual))
    fsNetToggleBtn.classList.toggle('is-active', activeVisual)
    fsNetToggleBtn.setAttribute('aria-pressed', String(activeVisual))
    touchNetworkBtn.classList.toggle('is-active', activeVisual)
    touchNetworkBtn.setAttribute('aria-pressed', String(activeVisual))
    netToggleBtn.classList.toggle('is-open', activeVisual)
    netToggleBtn.setAttribute('aria-expanded', String(netCardOpen))

    if (netItems.length > 0) {
      netPillBadgeEl.hidden = false
      netPillBadgeEl.textContent = String(netItems.length)
    } else {
      netPillBadgeEl.hidden = true
      netPillBadgeEl.textContent = '0'
    }
  }

  const syncNetworkTo3d = (): void => {
    bimViewer.setNetworkMarkups(netItems, netSelectedId)
    syncNetworkUiButtons()
  }

  const setNetworkCardOpen = (open: boolean): void => {
    netCardOpen = open
    if (open) {
      closeFsPopovers()
      closePinPopover()
      if (matCardOpen) {
        matCardOpen = false
        renderMaterialCard()
      }
      if (bimSheetOpen || activeToolSheet !== 'none') {
        closeAllBimSheets()
      }
    }
    renderNetworkCard()
    syncNetworkUiButtons()
    syncSheetBackdrop()
  }

  const downloadTextFile = (content: string, fileName: string, mimeType: string): void => {
    const blob = new Blob([content], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 4000)
  }

  const getExportSlug = (): string => sanitizeExportFileSlug(model?.fileName || 'modelo-bim')

  const exportNetworkListCsv = (): void => {
    if (netItems.length === 0) {
      setInfo('Nenhuma pontuação 3D marcada para exportar em CSV.', { durationMs: 3000 })
      return
    }
    const slug = getExportSlug()
    const baseY = bimViewer.getModelBaseY()
    downloadTextFile(
      buildNetworkMarkupsCsv(netItems, baseY),
      `pontuacoes-3d-${slug}.csv`,
      'text/csv;charset=utf-8'
    )
    setInfo(`Lista CSV exportada com ${netItems.length} pontuação(ões) 3D.`, { durationMs: 3200 })
  }

  const exportNetworkProjectJson = (): void => {
    if (netItems.length === 0) {
      setInfo('Nenhuma pontuação 3D marcada para exportar em JSON.', { durationMs: 3000 })
      return
    }
    const slug = getExportSlug()
    const modelId = activeRevision?.revisionId ?? activeRevision?.documentId ?? null
    const baseY = bimViewer.getModelBaseY()
    downloadTextFile(
      serializeNetworkMarkupsJson(netItems, model?.fileName || 'modelo.ifc', modelId, baseY),
      `pontuacoes-3d-${slug}.json`,
      'application/json;charset=utf-8'
    )
    setInfo(`Arquivo JSON exportado com ${netItems.length} pontuação(ões) 3D.`, { durationMs: 3200 })
  }

  const triggerImportNetworkJson = (): void => {
    netImportInputEl.value = ''
    netImportInputEl.click()
  }

  const exportNetworkViewPng = (): void => {
    const dataUrl = bimViewer.capturePngDataUrl()
    if (!dataUrl) {
      setError('Não foi possível capturar a vista 3D em PNG.')
      return
    }
    const slug = getExportSlug()
    const a = document.createElement('a')
    a.href = dataUrl
    a.download = `pontuacoes-3d-${slug}.png`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setInfo(`Vista PNG "pontuacoes-3d-${slug}.png" exportada com os marcadores visíveis.`, {
      durationMs: 3200
    })
  }

  const renderNetworkCard = (): void => {
    syncNetworkUiButtons()
    if (!netCardOpen || !model) {
      netCardEl.hidden = true
      return
    }
    netCardEl.hidden = false

    const activeMeta = getNetworkEquipmentMeta(netActiveType)
    const nextLabel = buildNextNetworkLabel(netActiveType, netItems)
    const selectedItem = netSelectedId
      ? netItems.find((item) => item.id === netSelectedId) ?? null
      : null
    const selectedMeta = selectedItem ? getNetworkEquipmentMeta(selectedItem.type) : null

    const chipsHtml = NETWORK_EQUIPMENT_CATALOG.map((eq) => {
      const active = eq.type === netActiveType
      return `
        <button
          type="button"
          class="bim-net-type-chip${active ? ' is-active' : ''}"
          data-net-type="${eq.type}"
          style="--net-color:${eq.colorHex}"
          aria-pressed="${active ? 'true' : 'false'}"
        >
          <span class="bim-net-type-chip__dot" aria-hidden="true"></span>
          <span>${escapeHtml(eq.shortName)}</span>
        </button>
      `
    }).join('')

    const wifiDefaultBarHtml = activeMeta.supportsCoverage
      ? `
        <div class="bim-net-wifi-defaults">
          <label class="bim-net-check">
            <input type="checkbox" data-net-default-cov ${netDefaultShowCoverage ? 'checked' : ''} />
            <span>Raio Wi-Fi 3D</span>
          </label>
          <label class="bim-net-radius-field">
            <span>Raio (m)</span>
            <input type="number" min="1" max="50" step="0.5" value="${netDefaultRadiusM}" data-net-default-radius />
          </label>
        </div>
      `
      : ''

    const selectedEditorHtml =
      selectedItem && selectedMeta
        ? `
          <div class="bim-net-editor" style="--net-color:${selectedMeta.colorHex}">
            <div class="bim-net-editor__head">
              <span class="bim-net-editor__badge">
                <span class="bim-net-type-chip__dot" aria-hidden="true"></span>
                ${escapeHtml(selectedMeta.name)}
              </span>
              <span class="bim-net-editor__coords">
                X ${formatPtNumber(selectedItem.x, 2)} · Y ${formatPtNumber(selectedItem.y, 2)} · Z ${formatPtNumber(selectedItem.z, 2)} m
              </span>
            </div>
            <div class="bim-net-editor__fields">
              <label class="bim-net-field">
                <span>Rótulo</span>
                <input type="text" data-net-edit="label" value="${escapeHtml(selectedItem.label)}" placeholder="Ex.: AP 1 — Sala Reuniões" />
              </label>
              <label class="bim-net-field">
                <span>Observação</span>
                <input type="text" data-net-edit="notes" value="${escapeHtml(selectedItem.notes)}" placeholder="Ex.: Forro gesso · cabo Cat6A PoE" />
              </label>
              ${
                selectedMeta.supportsCoverage
                  ? `
                    <div class="bim-net-wifi-defaults">
                      <label class="bim-net-check">
                        <input type="checkbox" data-net-edit="showCoverage" ${selectedItem.showCoverage ? 'checked' : ''} />
                        <span>Exibir cobertura 3D</span>
                      </label>
                      <label class="bim-net-radius-field">
                        <span>Raio (m)</span>
                        <input type="number" min="1" max="50" step="0.5" value="${selectedItem.coverageRadiusM}" data-net-edit="coverageRadiusM" />
                      </label>
                    </div>
                  `
                  : ''
              }
            </div>
            <div class="bim-net-editor__actions">
              <button type="button" class="bim-hud-btn" data-action="bim-net-focus" data-id="${escapeHtml(selectedItem.id)}">🎯 Focar</button>
              <button type="button" class="bim-hud-btn bim-hud-btn--danger" data-action="bim-net-delete" data-id="${escapeHtml(selectedItem.id)}">Excluir</button>
            </div>
          </div>
        `
        : ''

    const listHtml =
      netItems.length === 0
        ? `<div class="bim-net-empty">Ative <strong>Inserir por Clique no 3D</strong> e clique em paredes, forros ou pisos para posicionar equipamentos (${escapeHtml(nextLabel)}).</div>`
        : `
          <div class="bim-net-list">
            ${netItems
              .map((item) => {
                const meta = getNetworkEquipmentMeta(item.type)
                const isSel = item.id === netSelectedId
                const extra =
                  meta.supportsCoverage && item.coverageRadiusM > 0
                    ? ` · ${item.coverageRadiusM.toFixed(0)}m${item.showCoverage ? '' : ' (off)'}`
                    : ''
                return `
                  <div class="bim-net-row${isSel ? ' is-selected' : ''}" data-net-select="${escapeHtml(item.id)}" style="--net-color:${meta.colorHex}">
                    <span class="bim-net-type-chip__dot" aria-hidden="true"></span>
                    <div class="bim-net-row__main">
                      <strong>${escapeHtml(item.label)}${escapeHtml(extra)}</strong>
                      <span>${escapeHtml(item.notes || `X:${item.x.toFixed(1)} Y:${item.y.toFixed(1)} Z:${item.z.toFixed(1)} m`)}</span>
                    </div>
                    <button type="button" class="bim-mat-cart-del" data-action="bim-net-delete" data-id="${escapeHtml(item.id)}" title="Excluir item" aria-label="Excluir ${escapeHtml(item.label)}">×</button>
                  </div>
                `
              })
              .join('')}
          </div>
        `

    netCardEl.innerHTML = `
      <div class="bim-mat-card__head">
        <div class="bim-mat-card__title-wrap">
          <span class="bim-mat-card__title">📡 REDE / TI (3D)</span>
          <span class="bim-mat-card__sub">${netItems.length} equipamento(s) · Próximo: ${escapeHtml(nextLabel)}</span>
        </div>
        <button type="button" class="bim-ann-modal__close" data-action="bim-net-close" aria-label="Fechar painel Rede / TI">×</button>
      </div>

      <div class="bim-net-card__body">
        <button
          type="button"
          class="bim-net-place-btn${netPlacementActive ? ' is-active' : ''}"
          data-action="bim-net-toggle-place"
          aria-pressed="${netPlacementActive ? 'true' : 'false'}"
        >
          <span>${netPlacementActive ? '✓ Modo Inserir Ativo — Clique no 3D (Esc sai)' : `+ Inserir ${escapeHtml(nextLabel)} por Clique no 3D`}</span>
        </button>

        <div class="bim-net-types-grid" role="group" aria-label="Tipo de equipamento Rede / TI">
          ${chipsHtml}
        </div>

        ${wifiDefaultBarHtml}

        ${selectedEditorHtml}

        <div class="bim-net-list-head">
          <span>PONTOS MARCADOS (${netItems.length})</span>
          ${
            netItems.length > 0
              ? '<button type="button" class="bim-net-clear-link" data-action="bim-net-clear-all">Limpar todos</button>'
              : ''
          }
        </div>
        ${listHtml}

        <div class="bim-net-export-bar" role="group" aria-label="Exportar e importar pontuações 3D">
          <button type="button" class="bim-hud-btn bim-hud-btn--accent" data-action="bim-net-export-png" title="Exportar vista 3D atual com pinos e rótulos em PNG">📷 PNG</button>
          <button type="button" class="bim-hud-btn" data-action="bim-net-export-csv" ${netItems.length === 0 ? 'disabled' : ''} title="Exportar lista de pontuações em CSV (UTF-8 Excel)">↓ CSV</button>
          <button type="button" class="bim-hud-btn" data-action="bim-net-export-json" ${netItems.length === 0 ? 'disabled' : ''} title="Salvar pontuações 3D em arquivo .json">↓ JSON</button>
          <button type="button" class="bim-hud-btn" data-action="bim-net-import-json" title="Restaurar pontuações 3D a partir de um arquivo .json">↑ JSON</button>
        </div>
      </div>
    `
  }

  function renderMeasureHud(state: BimMeasureState): void {
    measureState = state
    const isActive = state.mode !== 'off'

    measureToggleBtn.classList.toggle('is-active', isActive)
    measureToggleBtn.setAttribute('aria-pressed', String(isActive))
    fsMeasureToggleBtn.classList.toggle('is-active', isActive)
    fsMeasureToggleBtn.setAttribute('aria-pressed', String(isActive))
    walkMeasureToggleBtn.classList.toggle('is-active', isActive)
    walkMeasureToggleBtn.setAttribute('aria-pressed', String(isActive))
    const isDist = state.mode === 'distance'
    const isArea = state.mode === 'area'
    touchDistanceBtn.classList.toggle('is-active', isDist)
    touchDistanceBtn.setAttribute('aria-pressed', String(isDist))
    touchAreaBtn.classList.toggle('is-active', isArea)
    touchAreaBtn.setAttribute('aria-pressed', String(isArea))

    measureHudEl.hidden = !isActive
    if (!isActive) return

    measureModeBtns.forEach((btn) => {
      const m = btn.dataset.measureMode as BimMeasureMode
      const active = m === state.mode
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    })

    const ptsCount = state.points.length
    measureUndoBtn.disabled = ptsCount === 0
    measureClearBtn.disabled = ptsCount === 0
    measureCloseAreaBtn.hidden = !(state.mode === 'area' && ptsCount >= 3 && !state.areaClosed)

    if (state.mode === 'distance') {
      if (ptsCount === 0) {
        measureReadoutEl.innerHTML =
          '<span class="bim-measure-hint">Clique em P1 e P2 sobre o modelo 3D para medir a distância.</span>'
      } else if (ptsCount === 1) {
        const liveTxt =
          state.liveSegmentM !== null
            ? `<strong class="bim-measure-val">${formatPtNumber(state.liveSegmentM, 2)} m</strong> <span class="bim-measure-sub">(ao vivo)</span>`
            : '<span class="bim-measure-hint">Clique em P2 para concluir a medição.</span>'
        measureReadoutEl.innerHTML = `<span class="bim-measure-pill">P1 marcado</span> ${liveTxt}`
      } else {
        measureReadoutEl.innerHTML = `
          <span class="bim-measure-stat">Total: <strong class="bim-measure-val">${formatPtNumber(state.totalDistanceM, 2)} m</strong></span>
          <span class="bim-measure-pill bim-measure-pill--closed">P1 → P2 · Clique p/ nova medição</span>
        `
      }
    } else {
      if (ptsCount < 3) {
        const needed = 3 - ptsCount
        const liveTxt =
          ptsCount > 0 && state.liveSegmentM !== null
            ? ` · Trecho: <strong>${formatPtNumber(state.liveSegmentM, 2)} m</strong>`
            : ''
        measureReadoutEl.innerHTML = `
          <span class="bim-measure-pill">${ptsCount}/3+ pts</span>
          <span class="bim-measure-hint">Marque mais ${needed} ponto(s) sobre a superfície${liveTxt}</span>
        `
      } else {
        const statusPill = state.areaClosed
          ? '<span class="bim-measure-pill bim-measure-pill--closed">Fechada</span>'
          : '<span class="bim-measure-pill">Clique em P1 ou 2× clique p/ fechar</span>'
        measureReadoutEl.innerHTML = `
          <span class="bim-measure-stat">Área: <strong class="bim-measure-val">${formatPtNumber(state.areaM2 ?? 0, 2)} m²</strong></span>
          <span class="bim-measure-stat">Perím.: <strong class="bim-measure-val bim-measure-val--sec">${formatPtNumber(state.perimeterM ?? 0, 2)} m</strong></span>
          ${statusPill}
        `
      }
    }

    if (state.mode === 'area' && state.segmentLengthsM.length > 0) {
      measureSegmentsEl.hidden = false
      measureSegmentsEl.innerHTML = state.segmentLengthsM
        .map((len, idx) => {
          const from = idx + 1
          const to =
            state.areaClosed && idx === state.segmentLengthsM.length - 1
              ? 1
              : idx + 2
          return `<span class="bim-measure-seg-chip">P${from}→P${to}: ${formatPtNumber(len, 2)} m</span>`
        })
        .join('')
    } else {
      measureSegmentsEl.hidden = true
      measureSegmentsEl.innerHTML = ''
    }
  }

  const bimViewer: BimViewerController = createBimViewer({
    container: host3d,
    onPinClicked: (pinId, screenPos) => {
      openPinPopover(pinId, screenPos)
    },
    onAnnotateHereShortcut: () => {
      openFloatingAnnotationModal()
    },
    onSuspendSaveState: (cameraState) => {
      if (!model) return
      saveViewerResumeSnapshot({
        kind: 'bim',
        revisionContext: activeRevision,
        obraId: activeRevision?.obraId ?? activeObraId,
        fileName: model.fileName,
        camera: cameraState
      })
    },
    onMeasureChange: (state) => {
      renderMeasureHud(state)
    },
    onNetworkPlacementModeChange: (active) => {
      netPlacementActive = active
      renderNetworkCard()
      syncNetworkUiButtons()
    },
    onNetworkMarkupPlaced: (pt) => {
      if (!model) return
      const meta = getNetworkEquipmentMeta(netActiveType)
      const label = buildNextNetworkLabel(netActiveType, netItems)
      const newItem: BimNetworkMarkupItem = {
        id: createNetworkMarkupId(),
        type: netActiveType,
        label,
        x: Math.round(pt.x * 1000) / 1000,
        y: Math.round(pt.y * 1000) / 1000,
        z: Math.round(pt.z * 1000) / 1000,
        notes: '',
        showCoverage: meta.supportsCoverage ? netDefaultShowCoverage : false,
        coverageRadiusM: meta.supportsCoverage ? netDefaultRadiusM : 0
      }
      netItems = [...netItems, newItem]
      netSelectedId = newItem.id
      syncNetworkTo3d()
      renderNetworkCard()
      setInfo(
        `${newItem.label} inserido em (X:${newItem.x.toFixed(2)}, Y:${newItem.y.toFixed(2)}, Z:${newItem.z.toFixed(2)} m).`,
        { durationMs: 2800 }
      )
    },
    onNetworkMarkupSelected: (id) => {
      netSelectedId = id
      syncNetworkTo3d()
      if (id && !netCardOpen) {
        setNetworkCardOpen(true)
      } else {
        renderNetworkCard()
      }
    },
    onWalkStatusChange: (status) => {
      const isWalk = status.mode === 'walk'
      currentXrayActive = status.xrayActive
      currentEyeHeight = status.eyeHeightM
      currentNoclip = status.noclip

      walkToggleBtn.classList.toggle('is-active', isWalk)
      walkToggleBtn.setAttribute('aria-pressed', String(isWalk))
      walkToggleBtn.textContent = isWalk ? '🔄 Órbita 3D' : '🚶 Passeio 1ª Pessoa'
      fsWalkToggleBtn.classList.toggle('is-active', isWalk)
      fsWalkToggleBtn.setAttribute('aria-pressed', String(isWalk))
      fsWalkToggleBtn.textContent = isWalk ? '🔄 Órbita 3D' : '🚶 1ª Pessoa'
      touchWalkBtn.classList.toggle('is-active', isWalk)
      touchWalkBtn.setAttribute('aria-pressed', String(isWalk))
      touchWalkIconEl.textContent = isWalk ? '🔄' : '🚶'
      touchWalkLabelEl.textContent = isWalk ? 'Órbita' : '1ª Pessoa'
      walkHudEl.hidden = !isWalk
      touchWalkLayerEl.hidden = !isWalk
      if (!isWalk && touchTeleportArmed) {
        touchTeleportArmed = false
        touchTeleportBtn.classList.remove('is-active')
        touchTeleportBtn.setAttribute('aria-pressed', 'false')
      }
      walkNoclipEl.checked = status.noclip
      touchNoclipBtn.classList.toggle('is-active', status.noclip)
      touchNoclipBtn.setAttribute('aria-pressed', String(status.noclip))

      const sign = status.elevationM >= 0 ? '+' : ''
      const elevShort = `${sign}${status.elevationM.toFixed(2).replace('.', ',')} m`
      walkElevEl.textContent = `Cota: ${elevShort}`
      touchElevEl.textContent = elevShort
      touchCycleHeightBtn.textContent = `${status.eyeHeightM.toFixed(2).replace('.', ',')}m`

      eyeHeightBtns.forEach((btn) => {
        const val = Number.parseFloat(btn.dataset.eyeHeight ?? '')
        const active = Math.abs(val - status.eyeHeightM) < 0.02
        btn.classList.toggle('is-active', active)
        btn.setAttribute('aria-pressed', String(active))
      })

      xrayToggleBtn.classList.toggle('is-active', status.xrayActive)
      xrayToggleBtn.setAttribute('aria-pressed', String(status.xrayActive))
      touchXrayBtn.classList.toggle('is-active', status.xrayActive)
      touchXrayBtn.setAttribute('aria-pressed', String(status.xrayActive))
    },
    onElementSelected: (expressID, estimated?: BimElementEstimatedMetrics | null) => {
      selectedExpressId = expressID
      if (!expressID || !model) {
        selectionTextEl.textContent = 'Clique em um elemento 3D ou grupo de quantitativo para inspecionar.'
        return
      }
      const el = model.elements.find((e) => e.expressID === expressID)

      // Atualiza automaticamente Área, Volume e Comprimento/Perímetro via Qto_* ou Box3
      const hasQtoArea = Boolean(el && el.areaM2 !== null && el.areaM2 > 0)
      const hasQtoVol = Boolean(el && el.volumeM3 !== null && el.volumeM3 > 0)
      const hasQtoLen = Boolean(el && el.lengthM !== null && el.lengthM > 0)

      matAreaM2 = hasQtoArea
        ? Math.round((el!.areaM2 as number) * 100) / 100
        : estimated
          ? estimated.areaM2
          : 0
      matVolumeM3 = hasQtoVol
        ? Math.round((el!.volumeM3 as number) * 1000) / 1000
        : estimated
          ? estimated.volumeM3
          : 0
      matLengthM = hasQtoLen
        ? Math.round((el!.lengthM as number) * 100) / 100
        : estimated
          ? estimated.lengthM
          : 0
      matMeasureSource = hasQtoArea || hasQtoVol || hasQtoLen ? 'qto' : 'box3'
      matElementLabel = el
        ? `${el.ifcClass} #${el.expressID}${el.name ? ` — ${el.name}` : ''}`
        : `Elemento 3D #${expressID}`
      matElementClass = el?.ifcClass ?? '3D_MESH'
      matElementStorey = el?.storey ?? 'Modelo 3D'
      matDimsLabel = estimated
        ? `${formatPtNumber(estimated.dimsM[0], 2)} × ${formatPtNumber(estimated.dimsM[1], 2)} × ${formatPtNumber(estimated.dimsM[2], 2)} m`
        : ''
      renderMaterialCard()

      if (!el) {
        const estText = estimated
          ? ` · Área: ${formatPtNumber(estimated.areaM2, 2)} m² · Vol.: ${formatPtNumber(estimated.volumeM3, 3)} m³ · Comp.: ${formatPtNumber(estimated.lengthM, 2)} m`
          : ''
        selectionTextEl.textContent = `Elemento 3D #${expressID} selecionado${estText}.`
        return
      }
      const metrics = [
        el.areaM2 !== null
          ? `Área: ${el.areaM2.toFixed(2)} m²`
          : estimated
            ? `Área est.: ${estimated.areaM2.toFixed(2)} m²`
            : null,
        el.volumeM3 !== null
          ? `Vol.: ${el.volumeM3.toFixed(3)} m³`
          : estimated
            ? `Vol. est.: ${estimated.volumeM3.toFixed(3)} m³`
            : null,
        el.lengthM !== null
          ? `Comp.: ${el.lengthM.toFixed(2)} m`
          : estimated
            ? `Comp. est.: ${estimated.lengthM.toFixed(2)} m`
            : null
      ]
        .filter(Boolean)
        .join(' · ')
      selectionTextEl.textContent = `${el.ifcClass} (#${el.expressID}) — ${el.name} · ${el.storey}${metrics ? ` · ${metrics}` : ''}`
      if (sideTab === 'properties' || sideTab === 'quantities') {
        sideTab = 'properties'
        renderSidePanel()
      }
    }
  })

  async function refreshRevisionAnnotations(): Promise<void> {
    if (!activeRevision || !getAuthToken()) {
      annotations = []
      if (sideTab === 'annotations') renderSidePanel()
      return
    }
    annotationsLoading = true
    if (sideTab === 'annotations') renderSidePanel()
    try {
      annotations = await listRevisionAnnotations(activeRevision.revisionId)
    } catch {
      annotations = []
    } finally {
      annotationsLoading = false
      syncAnnotationPins()
      if (sideTab === 'annotations') renderSidePanel()
    }
  }

  function renderPropertiesTab(): void {
    if (!model) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Carregue um arquivo <code>.ifc</code> e clique em um elemento 3D para inspecionar suas propriedades BIM.</p>
        </div>
      `
      return
    }
    const el =
      selectedExpressId !== null
        ? model.elements.find((item) => item.expressID === selectedExpressId) ?? null
        : null

    if (!el) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Nenhum elemento 3D selecionado. Clique diretamente em uma geometria no palco 3D para visualizar Classe IFC, ExpressID, Pavimento e quantitativos.</p>
        </div>
      `
      return
    }

    sideContentEl.innerHTML = `
      <div class="bim-prop-card">
        <div class="bim-prop-card__head">
          <span class="bim-prop-badge">${escapeHtml(el.ifcClass)}</span>
          <span class="bim-prop-id">#${el.expressID}</span>
        </div>
        <h4 class="bim-prop-title">${escapeHtml(el.name || 'Sem nome')}</h4>
        <dl class="bim-prop-grid">
          <div class="bim-prop-row"><dt>Pavimento</dt><dd>${escapeHtml(el.storey)}</dd></div>
          <div class="bim-prop-row"><dt>Área</dt><dd>${escapeHtml(fmtMetric(el.areaM2, 'm²'))}</dd></div>
          <div class="bim-prop-row"><dt>Volume</dt><dd>${escapeHtml(fmtMetric(el.volumeM3, 'm³'))}</dd></div>
          <div class="bim-prop-row"><dt>Comprimento</dt><dd>${escapeHtml(fmtMetric(el.lengthM, 'm'))}</dd></div>
          <div class="bim-prop-row"><dt>Schema IFC</dt><dd>${escapeHtml(model.schema)}</dd></div>
          <div class="bim-prop-row"><dt>Qto_* presente</dt><dd>${el.hasQuantities ? 'Sim' : 'Não'}</dd></div>
        </dl>
        <div class="bim-prop-actions">
          <button type="button" class="compare-btn compare-btn--primary" data-action="bim-annotate-selected">
            Criar apontamento neste elemento
          </button>
        </div>
      </div>
    `

    sideContentEl
      .querySelector<HTMLButtonElement>('[data-action="bim-annotate-selected"]')
      ?.addEventListener('click', () => {
        annotationDraftPrefill = `[${el.ifcClass} #${el.expressID} — ${el.name} (${el.storey})] `
        sideTab = 'annotations'
        renderSidePanel()
        const input = sideContentEl.querySelector<HTMLTextAreaElement>('[data-role="bim-ann-body"]')
        input?.focus()
      })
  }

  function renderAnnotationsTab(): void {
    const listToShow = getAllActiveAnnotations()
    const numMap = getAnnotationNumberMap(listToShow)

    if (!activeRevision) {
      const localCardsHtml =
        listToShow.length === 0
          ? `<div class="compare-empty-state">
               <p>Este modelo foi aberto como arquivo local avulso. Use <strong>📍 Apontamento (N)</strong> no Passeio 1ª Pessoa para criar pinos 3D nesta sessão, ou abra uma revisão BIM vinculada a uma obra para salvar no servidor com <code>@menção</code>.</p>
             </div>`
          : `<div class="bim-ann-list">
              ${listToShow
                .map((a) => {
                  const num = numMap.get(a.id) ?? 1
                  const isResolved = a.status === 'resolved'
                  const camSnap = parseBimCameraSnapshot(a.layer_name)
                  return `
                    <article class="bim-ann-card">
                      <div class="bim-ann-card__head">
                        <strong>#${num} ${escapeHtml(a.author_name || 'Sessão local')}</strong>
                        <span class="bim-ann-status bim-ann-status--${escapeHtml(a.status)}">${isResolved ? 'Resolvido' : 'Aberto'}</span>
                      </div>
                      ${
                        camSnap
                          ? `<div class="bim-ann-layer bim-ann-layer--3d">
                               <span>📍 Pino 3D • X: ${camSnap.x.toFixed(2)} · Y: ${camSnap.y.toFixed(2)} · Z: ${camSnap.z.toFixed(2)}</span>
                               <button type="button" class="bim-ann-goto-btn" data-goto-snap="${escapeHtml(a.layer_name ?? '')}">Ir para vista 3D ↗</button>
                             </div>`
                          : ''
                      }
                      <p class="bim-ann-body">${escapeHtml(a.body)}</p>
                    </article>
                  `
                })
                .join('')}
            </div>`
      sideContentEl.innerHTML = localCardsHtml
      sideContentEl.querySelectorAll<HTMLButtonElement>('[data-goto-snap]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const snap = parseBimCameraSnapshot(btn.dataset.gotoSnap)
          if (!snap) return
          bimViewer.applyWalkCameraSnapshot(snap, true)
        })
      })
      return
    }

    const canCreate = can('write_annotation')
    const selectedEl =
      model && selectedExpressId !== null
        ? model.elements.find((item) => item.expressID === selectedExpressId) ?? null
        : null
    const targetTag = pendingCameraSnapshot
      ? `📍 Snapshot 3D: X ${pendingCameraSnapshot.x.toFixed(2)} · Y ${pendingCameraSnapshot.y.toFixed(2)} · Z ${pendingCameraSnapshot.z.toFixed(2)} (Olhos ${pendingCameraSnapshot.eyeHeightM.toFixed(2).replace('.', ',')} m)`
      : selectedEl
        ? `Elemento alvo: ${selectedEl.ifcClass} #${selectedEl.expressID} (${selectedEl.storey})`
        : `Revisão ativa: ${activeRevision.documentCode} ${activeRevision.revLabel}`

    const listHtml = annotationsLoading
      ? `<p class="bim-ann-empty">Carregando apontamentos...</p>`
      : annotations.length === 0
        ? `<p class="bim-ann-empty">Nenhum apontamento registrado nesta revisão BIM.</p>`
        : annotations
            .map((a) => {
              const num = numMap.get(a.id) ?? 1
              const isResolved = a.status === 'resolved'
              const statusLabel = isResolved
                ? 'Resolvido'
                : a.status === 'in_progress'
                  ? 'Em andamento'
                  : 'Aberto'
              const createdStr = a.created_at
                ? new Date(a.created_at).toLocaleString('pt-BR', {
                    day: '2-digit',
                    month: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit'
                  })
                : ''
              const camSnap = parseBimCameraSnapshot(a.layer_name)
              const layerLineHtml = camSnap
                ? `<div class="bim-ann-layer bim-ann-layer--3d">
                     <span>📍 Pino #${num} • X: ${camSnap.x.toFixed(2)} · Y: ${camSnap.y.toFixed(2)} · Z: ${camSnap.z.toFixed(2)}</span>
                     <button type="button" class="bim-ann-goto-btn" data-goto-snap="${escapeHtml(a.layer_name ?? '')}">Ir para vista 3D ↗</button>
                   </div>`
                : a.layer_name
                  ? `<div class="bim-ann-layer">Alvo: ${escapeHtml(a.layer_name)}</div>`
                  : ''
              return `
                <article class="bim-ann-card">
                  <div class="bim-ann-card__head">
                    <strong>#${num} ${escapeHtml(a.author_name || 'Usuário')}</strong>
                    <span class="bim-ann-status bim-ann-status--${escapeHtml(a.status)}">${statusLabel}</span>
                  </div>
                  ${layerLineHtml}
                  <p class="bim-ann-body">${escapeHtml(a.body)}</p>
                  <div class="bim-ann-meta bim-ann-meta--row">
                    <span>${escapeHtml(createdStr)}</span>
                    ${
                      canCreate
                        ? `<button type="button" class="bim-ann-resolve-link" data-resolve-ann-id="${escapeHtml(a.id)}" data-next-status="${isResolved ? 'open' : 'resolved'}">${isResolved ? 'Reabrir' : '✓ Resolver'}</button>`
                        : ''
                    }
                  </div>
                </article>
              `
            })
            .join('')

    sideContentEl.innerHTML = `
      <div class="bim-ann-panel">
        <div class="bim-ann-context${pendingCameraSnapshot ? ' bim-ann-context--snap' : ''}">
          <span>${escapeHtml(targetTag)}</span>
          ${
            pendingCameraSnapshot
              ? `<button type="button" class="bim-ann-clear-snap" data-action="bim-clear-snap" title="Remover ângulo 3D capturado">×</button>`
              : ''
          }
        </div>
        ${
          canCreate
            ? `
          <form class="bim-ann-form" data-role="bim-ann-form">
            <textarea
              class="compare-input bim-ann-textarea"
              data-role="bim-ann-body"
              rows="3"
              placeholder="Descreva o apontamento no modelo BIM (use @email ou @nome para mencionar)..."
              required
            >${escapeHtml(annotationDraftPrefill)}</textarea>
            <button type="submit" class="compare-btn compare-btn--primary" data-role="bim-ann-submit">
              Registrar apontamento
            </button>
          </form>
        `
            : `<p class="bim-ann-empty">Seu perfil não possui permissão para criar novos apontamentos.</p>`
        }
        <div class="bim-ann-list">${listHtml}</div>
      </div>
    `

    sideContentEl
      .querySelector<HTMLButtonElement>('[data-action="bim-clear-snap"]')
      ?.addEventListener('click', () => {
        pendingCameraSnapshot = null
        renderAnnotationsTab()
      })

    sideContentEl.querySelectorAll<HTMLButtonElement>('[data-goto-snap]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const snap = parseBimCameraSnapshot(btn.dataset.gotoSnap)
        if (!snap) return
        bimViewer.applyWalkCameraSnapshot(snap, true)
        onStatusMessage?.(
          `Câmera posicionada suavemente no ângulo salvo (X: ${snap.x.toFixed(2)}, Y: ${snap.y.toFixed(2)}, Z: ${snap.z.toFixed(2)}).`
        )
      })
    })

    sideContentEl.querySelectorAll<HTMLButtonElement>('[data-resolve-ann-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const annId = btn.dataset.resolveAnnId ?? ''
        const nextStatus = btn.dataset.nextStatus === 'open' ? 'open' : 'resolved'
        if (!annId) return
        btn.disabled = true
        void (async () => {
          try {
            await updateAnnotationStatus(annId, nextStatus)
            await refreshRevisionAnnotations()
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Falha ao atualizar status do apontamento.')
            btn.disabled = false
          }
        })()
      })
    })

    const form = sideContentEl.querySelector<HTMLFormElement>('[data-role="bim-ann-form"]')
    const textarea = sideContentEl.querySelector<HTMLTextAreaElement>('[data-role="bim-ann-body"]')
    const submitBtn = sideContentEl.querySelector<HTMLButtonElement>('[data-role="bim-ann-submit"]')
    form?.addEventListener('submit', (e) => {
      e.preventDefault()
      const body = textarea?.value.trim() ?? ''
      if (!body || !activeRevision) return
      if (submitBtn) submitBtn.disabled = true
      setError('')
      const snapToSave = pendingCameraSnapshot
      void (async () => {
        try {
          await createRevisionAnnotation(activeRevision.revisionId, {
            body,
            anchorX: snapToSave ? snapToSave.x : null,
            anchorY: snapToSave ? snapToSave.z : null,
            layerName: snapToSave
              ? encodeBimCameraSnapshot(snapToSave)
              : selectedEl
                ? `${selectedEl.ifcClass} #${selectedEl.expressID}`
                : 'BIM-3D'
          })
          annotationDraftPrefill = ''
          pendingCameraSnapshot = null
          setInfo('Apontamento BIM registrado com sucesso (ângulo 3D salvo).')
          onStatusMessage?.('Apontamento BIM registrado com sucesso.')
          await refreshRevisionAnnotations()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao registrar apontamento BIM.')
        } finally {
          if (submitBtn) submitBtn.disabled = false
        }
      })()
    })
  }

  function syncTabs(): void {
    root.querySelectorAll<HTMLButtonElement>('[data-bim-tab]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.bimTab === sideTab)
    })
  }

  function renderSidePanel(): void {
    syncTabs()
    if (sideTab === 'properties') {
      renderPropertiesTab()
      return
    }
    if (sideTab === 'annotations') {
      renderAnnotationsTab()
      return
    }
    if (!model) {
      sideContentEl.innerHTML = `
        <div class="compare-empty-state">
          <p>Carregue um arquivo <code>.ifc</code> para visualizar o quantitativo por classe/pavimento e gerar a estrutura preliminar de orçamento.</p>
        </div>
      `
      return
    }

    if (sideTab === 'quantities') {
      renderQuantitiesTab()
    } else {
      renderBudgetTab()
    }
  }

  function renderQuantitiesTab(): void {
    if (!model) return
    const filtered = model.quantityGroups.filter((g) => {
      if (storeyFilter && g.storey !== storeyFilter) return false
      if (searchFilter) {
        const needle = searchFilter.toLowerCase()
        const hay = `${g.ifcClass} ${g.storey} ${g.sampleNames.join(' ')}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })

    const storeyOptions = [
      '<option value="">Todos os pavimentos</option>',
      ...Array.from(new Set(model.quantityGroups.map((g) => g.storey))).map(
        (st) => `<option value="${escapeHtml(st)}" ${st === storeyFilter ? 'selected' : ''}>${escapeHtml(st)}</option>`
      )
    ].join('')

    const canCreateKanbanTask = !getAuthToken() || can('write_kanban', { obraId: activeObraId })
    const kanbanDeniedHint = canCreateKanbanTask ? '' : getPermissionDeniedReason('write_kanban')

    const groupCards = filtered
      .map((g) => {
        const isActive = g.key === activeGroupKey
        return `
          <div class="bim-qty-card ${isActive ? 'is-active' : ''}" data-group-key="${escapeHtml(g.key)}">
            <div class="bim-qty-card__top">
              <strong>${escapeHtml(g.ifcClass)}</strong>
              <span class="diff-badge diff-badge--modified">${g.count} un</span>
            </div>
            <div class="bim-qty-card__meta">
              <span>Pav.: ${escapeHtml(g.storey)}</span>
              <span>Área: ${fmtMetric(g.totalAreaM2, 'm²')}</span>
              <span>Vol.: ${fmtMetric(g.totalVolumeM3, 'm³')}</span>
              <span>Comp.: ${fmtMetric(g.totalLengthM, 'm')}</span>
            </div>
            ${g.missingQuantities ? '<div class="bim-qty-warn">Sem Qto_* no IFC (contagem por unidade)</div>' : ''}
            <div class="bim-qty-card__actions">
              <button type="button" class="compare-btn" data-qty-action="highlight" data-group-key="${escapeHtml(g.key)}">Destacar</button>
              <button type="button" class="compare-btn" data-qty-action="isolate" data-group-key="${escapeHtml(g.key)}">Isolar</button>
              <button type="button" class="compare-btn compare-btn--primary" data-qty-action="task" data-group-key="${escapeHtml(g.key)}" ${canCreateKanbanTask ? '' : `disabled title="${escapeHtml(kanbanDeniedHint)}"`}>+ Tarefa Kanban</button>
            </div>
          </div>
        `
      })
      .join('')

    sideContentEl.innerHTML = `
      <div class="bim-qty-filters">
        <select class="compare-select" data-role="qty-storey-filter">${storeyOptions}</select>
        <input type="text" class="compare-select" data-role="qty-search" placeholder="Filtrar classe ou nome..." value="${escapeHtml(searchFilter)}" />
      </div>
      <div class="bim-qty-summary">
        <span>${model.totalElements} elemento(s) · ${model.quantityGroups.length} grupo(s)</span>
        <button type="button" class="compare-btn" data-action="go-budget-ai">Estruturar Orçamento (IA) →</button>
      </div>
      <div class="bim-qty-list">
        ${groupCards || '<p class="compare-hint">Nenhum grupo encontrado com os filtros atuais.</p>'}
      </div>
    `

    sideContentEl.querySelector<HTMLSelectElement>('[data-role="qty-storey-filter"]')?.addEventListener('change', (e) => {
      storeyFilter = (e.target as HTMLSelectElement).value
      renderQuantitiesTab()
    })

    sideContentEl.querySelector<HTMLInputElement>('[data-role="qty-search"]')?.addEventListener('input', (e) => {
      searchFilter = (e.target as HTMLInputElement).value
      renderQuantitiesTab()
    })

    sideContentEl.querySelector('[data-action="go-budget-ai"]')?.addEventListener('click', () => {
      sideTab = 'budget'
      renderSidePanel()
      if (budgetItems.length === 0) {
        void runBudgetStructuring()
      }
    })

    sideContentEl.querySelectorAll<HTMLButtonElement>('[data-qty-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.groupKey ?? ''
        const action = btn.dataset.qtyAction
        const group = model?.quantityGroups.find((g) => g.key === key)
        if (!group) return

        if (action === 'highlight') {
          activeGroupKey = group.key
          isIsolated = false
          bimViewer.highlightElements(group.expressIds, false)
          showAllBtn.hidden = false
          selectionTextEl.textContent = `Destacado: ${group.ifcClass} (${group.storey}) — ${group.count} elemento(s).`
          renderQuantitiesTab()
        } else if (action === 'isolate') {
          activeGroupKey = group.key
          isIsolated = true
          bimViewer.highlightElements(group.expressIds, true)
          showAllBtn.hidden = false
          selectionTextEl.textContent = `Isolado: ${group.ifcClass} (${group.storey}) — ${group.count} elemento(s).`
          renderQuantitiesTab()
        } else if (action === 'task') {
          void createKanbanTaskFromIfcGroup(group)
        }
      })
    })
  }

  async function createKanbanTaskFromIfcGroup(group: IfcQuantityGroup): Promise<void> {
    if (!model) return
    if (!getAuthToken() || !activeObraId) {
      setError('Faça login na aba CAD (Projetos) e selecione uma obra para enviar tarefas ao Kanban.')
      return
    }
    setError('')

    const matchedDiscipline =
      disciplines.find((d) => {
        const code = d.code.toUpperCase()
        if (group.ifcClass.includes('BEAM') || group.ifcClass.includes('COLUMN') || group.ifcClass.includes('SLAB')) {
          return code.includes('EST')
        }
        return code.includes('ARQ')
      }) ?? disciplines[0] ?? null

    const metricSummary = [
      `${group.count} un`,
      group.totalAreaM2 !== null ? `Área ${group.totalAreaM2.toFixed(2)} m²` : null,
      group.totalVolumeM3 !== null ? `Vol. ${group.totalVolumeM3.toFixed(2)} m³` : null,
      group.totalLengthM !== null ? `Comp. ${group.totalLengthM.toFixed(2)} m` : null
    ]
      .filter(Boolean)
      .join(' | ')

    const title = `[BIM] Conferir ${group.ifcClass} (${group.storey})`
    const description = `Gerado a partir do modelo IFC "${model.fileName}".\nQuantitativo: ${metricSummary}.\nAmostra: ${group.sampleNames.join(', ') || '—'}.${selectedExpressId ? `\nElemento selecionado: #${selectedExpressId}.` : ''}`

    showBusy('Criando tarefa no Kanban', title)
    try {
      const priority: KanbanPriority = group.missingQuantities ? 'high' : 'medium'
      await createKanbanTask(activeObraId, {
        disciplineId: matchedDiscipline?.id ?? null,
        documentId: documents[0]?.id ?? null,
        title,
        description,
        origin: 'escritorio',
        priority
      })
      const msg = `Tarefa "${title}" criada no Kanban da obra ${activeObraLabel || ''} e registrada no audit_logs.`
      setInfo(msg)
      onStatusMessage?.(msg)
    } catch (err) {
      console.error('[BimView] Falha ao criar tarefa Kanban:', err)
      setError(
        err instanceof Error
          ? `Não foi possível criar a tarefa no Kanban: ${err.message}`
          : 'Erro ao criar tarefa no Kanban.'
      )
    } finally {
      hideBusy()
    }
  }

  async function runBudgetStructuring(): Promise<void> {
    if (!model) return
    setError('')
    showBusy('Estruturando orçamento com IA', `${model.quantityGroups.length} grupo(s) IFC`)
    try {
      const res = await requestBudgetStructuring({
        groups: model.quantityGroups,
        fileName: model.fileName,
        obraId: activeObraId
      })
      budgetNotice = res.notice
      budgetMode = res.mode
      budgetItems = res.items.map((item) => ({ ...item }))
      renderBudgetTab()
      onStatusMessage?.(`Estrutura preliminar de orçamento gerada (${budgetItems.length} itens) para revisão humana.`)
    } catch (err) {
      console.error('[BimView] Erro ao estruturar orçamento:', err)
      setError(err instanceof Error ? err.message : 'Falha ao gerar estrutura preliminar de orçamento.')
    } finally {
      hideBusy()
    }
  }

  function renderBudgetTab(): void {
    if (!model) return

    const reviewedCount = budgetItems.filter((i) => i.approvedByHuman).length

    const rowsHtml = budgetItems
      .map((item, idx) => {
        const alertsHtml =
          item.reviewAlerts.length > 0
            ? `<div class="bim-budget-alerts">${item.reviewAlerts
                .map((a) => `<span class="bim-alert-pill">⚠ ${escapeHtml(a)}</span>`)
                .join('')}</div>`
            : ''
        return `
          <div class="bim-budget-card ${item.approvedByHuman ? 'is-approved' : ''}" data-budget-idx="${idx}">
            <div class="bim-budget-card__head">
              <label class="compare-toggle">
                <input type="checkbox" data-bgt-field="approvedByHuman" data-idx="${idx}" ${item.approvedByHuman ? 'checked' : ''} />
                <span>Revisado</span>
              </label>
              <span class="diff-badge ${item.confidence === 'alta' ? 'diff-badge--added' : item.confidence === 'media' ? 'diff-badge--modified' : 'diff-badge--removed'}">
                Confiança: ${escapeHtml(item.confidence)}
              </span>
              <span class="bim-budget-origin">${escapeHtml(item.ifcClass)} · ${escapeHtml(item.storey)}</span>
            </div>
            <div class="bim-budget-grid">
              <label class="bim-bgt-field bim-bgt-field--wide">
                <span>Serviço / Item</span>
                <input type="text" class="compare-select" data-bgt-field="serviceName" data-idx="${idx}" value="${escapeHtml(item.serviceName)}" />
              </label>
              <label class="bim-bgt-field">
                <span>Disciplina</span>
                <input type="text" class="compare-select" data-bgt-field="discipline" data-idx="${idx}" value="${escapeHtml(item.discipline)}" />
              </label>
              <label class="bim-bgt-field">
                <span>Unid.</span>
                <input type="text" class="compare-select" data-bgt-field="unit" data-idx="${idx}" value="${escapeHtml(item.unit)}" />
              </label>
              <label class="bim-bgt-field">
                <span>Quantidade</span>
                <input type="number" step="0.01" class="compare-select" data-bgt-field="quantity" data-idx="${idx}" value="${item.quantity}" />
              </label>
              <label class="bim-bgt-field bim-bgt-field--wide">
                <span>Observações de conferência</span>
                <input type="text" class="compare-select" data-bgt-field="notes" data-idx="${idx}" value="${escapeHtml(item.notes)}" />
              </label>
            </div>
            ${alertsHtml}
          </div>
        `
      })
      .join('')

    const canUseBudget = !getAuthToken() || can('use_budget_ai', { obraId: activeObraId })
    const budgetDeniedHint = canUseBudget ? '' : getPermissionDeniedReason('use_budget_ai')

    sideContentEl.innerHTML = `
      <div class="bim-budget-toolbar">
        <button type="button" class="compare-btn compare-btn--primary" data-action="run-ai-budget" ${canUseBudget ? '' : `disabled title="${escapeHtml(budgetDeniedHint)}"`}>
          ${budgetItems.length > 0 ? 'Regerar estrutura (IA)' : 'Gerar estrutura preliminar (IA)'}
        </button>
        ${
          budgetItems.length > 0
            ? `<button type="button" class="compare-btn" data-action="approve-all-budget">Marcar todos revisados</button>`
            : ''
        }
      </div>

      ${
        budgetNotice
          ? `<div class="bim-budget-notice" data-mode="${escapeHtml(budgetMode)}">${escapeHtml(budgetNotice)}</div>`
          : '<p class="compare-hint">Clique em <strong>Gerar estrutura preliminar (IA)</strong> para consolidar os quantitativos IFC em itens editáveis para revisão humana.</p>'
      }

      ${
        budgetItems.length > 0
          ? `
        <div class="bim-budget-review-bar">
          <span>Revisão humana: <strong>${reviewedCount} / ${budgetItems.length}</strong> itens confirmados</span>
          <div class="bim-budget-export-actions">
            <button type="button" class="compare-btn" data-action="export-budget-csv">Exportar CSV</button>
            <button type="button" class="compare-btn" data-action="export-budget-json">Exportar JSON</button>
            <button type="button" class="compare-btn compare-btn--primary" data-action="send-budget-kanban" ${reviewedCount === 0 ? 'disabled title="Marque ao menos um item como revisado antes de enviar"' : ''}>
              Enviar ao Orçamento (Kanban)
            </button>
          </div>
        </div>
        <div class="bim-budget-list">${rowsHtml}</div>
      `
          : ''
      }
    `

    sideContentEl.querySelector('[data-action="run-ai-budget"]')?.addEventListener('click', () => {
      void runBudgetStructuring()
    })

    sideContentEl.querySelector('[data-action="approve-all-budget"]')?.addEventListener('click', () => {
      budgetItems = budgetItems.map((i) => ({ ...i, approvedByHuman: true }))
      renderBudgetTab()
    })

    sideContentEl.querySelectorAll<HTMLInputElement>('[data-bgt-field]').forEach((input) => {
      const eventName = input.type === 'checkbox' ? 'change' : 'input'
      input.addEventListener(eventName, () => {
        const idx = Number.parseInt(input.dataset.idx ?? '-1', 10)
        const field = input.dataset.bgtField
        if (idx < 0 || idx >= budgetItems.length || !field) return
        const current = budgetItems[idx]
        if (field === 'approvedByHuman') {
          current.approvedByHuman = input.checked
          renderBudgetTab()
        } else if (field === 'quantity') {
          const parsed = Number.parseFloat(input.value)
          current.quantity = Number.isFinite(parsed) ? parsed : 0
        } else if (field === 'serviceName') {
          current.serviceName = input.value
        } else if (field === 'discipline') {
          current.discipline = input.value
        } else if (field === 'unit') {
          current.unit = input.value
        } else if (field === 'notes') {
          current.notes = input.value
        }
      })
    })

    sideContentEl.querySelector('[data-action="export-budget-csv"]')?.addEventListener('click', () => {
      if (!model) return
      const name = exportBudgetItemsToCsv(budgetItems, model.fileName)
      void recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: model.fileName,
        exportFormat: 'csv',
        itemCount: budgetItems.length,
        reviewedCount: budgetItems.filter((i) => i.approvedByHuman).length
      })
      setInfo(`Orçamento revisado exportado em CSV (${name}).`)
    })

    sideContentEl.querySelector('[data-action="export-budget-json"]')?.addEventListener('click', () => {
      if (!model) return
      const name = exportBudgetItemsToJson(budgetItems, model.fileName)
      void recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: model.fileName,
        exportFormat: 'json',
        itemCount: budgetItems.length,
        reviewedCount: budgetItems.filter((i) => i.approvedByHuman).length
      })
      setInfo(`Orçamento revisado exportado em JSON (${name}).`)
    })

    sideContentEl.querySelector('[data-action="send-budget-kanban"]')?.addEventListener('click', () => {
      void sendReviewedBudgetToKanban()
    })
  }

  async function sendReviewedBudgetToKanban(): Promise<void> {
    if (!model) return
    const approved = budgetItems.filter((i) => i.approvedByHuman)
    if (approved.length === 0) {
      setError('Revise e marque ao menos um item antes de enviar para a etapa de orçamento.')
      return
    }
    if (!getAuthToken() || !activeObraId) {
      setError('Faça login na aba CAD (Projetos) e selecione uma obra para encaminhar ao Kanban.')
      return
    }

    setError('')
    showBusy('Enviando levantamento revisado ao orçamento', `${approved.length} item(ns)`)
    try {
      const lines = approved
        .map((i) => `- ${i.serviceName} [${i.discipline}]: ${i.quantity} ${i.unit}`)
        .join('\n')
      await createKanbanTask(activeObraId, {
        disciplineId: disciplines[0]?.id ?? null,
        documentId: documents[0]?.id ?? null,
        title: `[Orçamento BIM] Levantamento revisado — ${model.fileName}`,
        description: `Itens revisados e confirmados manualmente (${approved.length}/${budgetItems.length}):\n${lines}`,
        origin: 'escritorio',
        priority: 'medium'
      })
      await recordBudgetReviewAudit({
        obraId: activeObraId,
        fileName: model.fileName,
        exportFormat: 'budget_stage',
        itemCount: budgetItems.length,
        reviewedCount: approved.length
      })
      const msg = `Levantamento revisado (${approved.length} itens) encaminhado ao Kanban de orçamento e registrado no audit_logs.`
      setInfo(msg)
      onStatusMessage?.(msg)
    } catch (err) {
      setError(
        err instanceof Error
          ? `Falha ao encaminhar ao orçamento: ${err.message}`
          : 'Erro ao enviar levantamento ao Kanban.'
      )
    } finally {
      hideBusy()
    }
  }

  async function handleIfcFileSelected(
    file: File,
    revisionContext: ActiveRevisionContext | null = null
  ): Promise<void> {
    setError('')
    setInfo('')
    closeAnnModal()
    closePinPopover()
    activeRevision = revisionContext
    annotations = []
    localSessionAnnotations = []
    obraMembers = []
    annotationDraftPrefill = ''
    pendingCameraSnapshot = null
    const stageTimeoutMs = 30_000
    const withStageTimeout = async <T>(p: Promise<T>, label: string): Promise<T> => {
      let tid: number | null = null
      const tp = new Promise<never>((_res, rej) => {
        tid = window.setTimeout(() => rej(new Error(label)), stageTimeoutMs)
      })
      try {
        return await Promise.race([p, tp])
      } finally {
        if (tid !== null) window.clearTimeout(tid)
      }
    }

    showBusy(
      file.name,
      isTouchBimDevice()
        ? `Modo leve (Tablet/Mobile) — preparando "${file.name}"...`
        : shouldUseHighPerformanceMode(file.size)
          ? `Modo Alto Desempenho (LOD) — preparando "${file.name}"...`
          : `Inicializando motor 3D e lendo "${file.name}"...`,
      { stage: 'init-wasm', percentage: 12, sizeBytes: file.size }
    )
    try {
      const perf = getPerformanceSettings()
      const useHighPerf = shouldUseHighPerformanceMode(file.size) || isTouchBimDevice()
      if (perf.disposePreviousScene) {
        bimViewer.clearScene()
      }
      bimViewer.setPerformanceMode(useHighPerf)
      const lowerName = file.name.trim().toLowerCase()
      const isGltf = lowerName.endsWith('.glb') || lowerName.endsWith('.gltf')
      let parsed: ParsedIfcModel

      if (isGltf) {
        showBusy(file.name, `Carregando malhas 3D (${lowerName.endsWith('.glb') ? 'GLB' : 'GLTF'})...`, {
          stage: 'parse-convert',
          percentage: 45,
          sizeBytes: file.size
        })
        const gltfResult = await withStageTimeout(
          bimViewer.loadGltfFile(file),
          `Tempo limite (30s) excedido ao carregar modelo 3D "${file.name}".`
        )
        if (gltfResult.meshCount === 0) {
          throw new Error(`O arquivo "${file.name}" não contém malhas 3D visíveis.`)
        }
        showBusy(file.name, 'Finalizando renderização 3D...', {
          stage: 'render',
          percentage: 92,
          sizeBytes: file.size
        })
        const gltfElements = gltfResult.elements.map((item) => ({
          expressID: item.expressID,
          ifcClass: lowerName.endsWith('.glb') ? 'GLB_MESH' : 'GLTF_MESH',
          name: item.name,
          storey: 'Modelo 3D',
          areaM2: null,
          volumeM3: null,
          lengthM: null,
          hasQuantities: false
        }))
        parsed = {
          fileName: file.name,
          fileSizeBytes: file.size,
          schema: lowerName.endsWith('.glb') ? 'GLB 2.0' : 'GLTF 2.0',
          meshes: [],
          elements: gltfElements,
          quantityGroups: [
            {
              key: `${gltfElements[0].ifcClass}::Modelo 3D`,
              ifcClass: gltfElements[0].ifcClass,
              storey: 'Modelo 3D',
              count: gltfElements.length,
              totalAreaM2: null,
              totalVolumeM3: null,
              totalLengthM: null,
              expressIds: gltfElements.map((e) => e.expressID),
              sampleNames: gltfElements.slice(0, 4).map((e) => e.name),
              missingQuantities: true
            }
          ],
          storeys: ['Modelo 3D'],
          totalElements: gltfElements.length,
          hasAnyQuantities: false,
          usedFallbackBoxes: false
        }
      } else {
        parsed = await parseIfcFile(file, {
          timeoutMs: stageTimeoutMs,
          onProgress: (prog) => {
            showBusy(file.name, prog.message, {
              stage: prog.stage,
              percentage: prog.percentage,
              sizeBytes: file.size
            })
          }
        })
        const classByExpressId = new Map<number, string>()
        for (const el of parsed.elements) {
          classByExpressId.set(el.expressID, el.ifcClass)
        }
        showBusy(file.name, `Montando cena WebGL (${parsed.meshes.length} malhas)...`, {
          stage: 'render',
          percentage: 76,
          sizeBytes: file.size
        })
        await withStageTimeout(
          bimViewer.loadMeshes(parsed.meshes, classByExpressId, (ratio) => {
            showBusy(file.name, `Renderizando geometria 3D (${Math.round(ratio * 100)}%)...`, {
              stage: 'render',
              percentage: Math.round(76 + ratio * 22),
              sizeBytes: file.size
            })
          }),
          `Tempo limite (30s) excedido ao renderizar as malhas 3D de "${file.name}" na GPU.`
        )
        // Libera buffers crus após upload para a GPU (reduz pico de RAM em tablets)
        parsed.meshes = []
      }

      model = parsed
      storeyFilter = ''
      searchFilter = ''
      activeGroupKey = null
      isIsolated = false
      selectedExpressId = null
      budgetItems = []
      budgetNotice = ''
      budgetMode = ''
      matAreaM2 = 0
      matVolumeM3 = 0
      matLengthM = 0
      matMeasureSource = 'manual'
      matElementLabel = ''
      matElementClass = ''
      matElementStorey = 'Sem pavimento'
      matDimsLabel = ''
      matCart = []
      matCardOpen = false
      netItems = []
      netSelectedId = null
      netPlacementActive = false
      netCardOpen = false
      showAllBtn.hidden = true
      walkToggleBtn.disabled = false
      fsWalkToggleBtn.disabled = false
      touchWalkBtn.disabled = false
      measureToggleBtn.disabled = false
      fsMeasureToggleBtn.disabled = false
      netTopToggleBtn.disabled = false
      fsNetToggleBtn.disabled = false
      touchNetworkBtn.disabled = false
      touchDistanceBtn.disabled = false
      touchAreaBtn.disabled = false
      touchXrayBtn.disabled = false
      bimViewer.setNavigationMode('orbit')
      bimViewer.setMeasureMode('off')
      bimViewer.setNetworkPlacementMode(false)
      bimViewer.setNetworkMarkups([], null)
      closeAllBimSheets()
      renderMaterialCard()
      renderNetworkCard()

      // Restaura automaticamente posição/ângulo da câmera caso o SO do tablet tenha recarregado a aba
      const savedResume = readViewerResumeSnapshot()
      const matchesSaved =
        savedResume &&
        savedResume.kind === 'bim' &&
        savedResume.camera &&
        ((revisionContext && savedResume.revisionContext?.revisionId === revisionContext.revisionId) ||
          (!revisionContext && savedResume.fileName === parsed.fileName))
      if (matchesSaved && savedResume?.camera) {
        bimViewer.restoreFullCameraState(savedResume.camera)
      }
      saveViewerResumeSnapshot({
        kind: 'bim',
        revisionContext,
        obraId: revisionContext?.obraId ?? activeObraId,
        fileName: parsed.fileName,
        camera: bimViewer.getFullCameraState()
      })

      fileMetaEl.textContent = revisionContext
        ? `${revisionContext.documentCode} ${revisionContext.revLabel} · ${parsed.fileName} (${parsed.schema} · ${parsed.totalElements} elementos)`
        : `${parsed.fileName} (${parsed.schema} · ${parsed.totalElements} elementos)`
      selectionTextEl.textContent = 'Clique em um elemento 3D ou grupo de quantitativo para inspecionar.'

      const warnings: string[] = []
      if (!parsed.hasAnyQuantities) {
        warnings.push('Este arquivo IFC não traz propriedades Qto_* (áreas/volumes); o quantitativo foi agrupado por contagem de elementos.')
      }
      if (parsed.usedFallbackBoxes) {
        warnings.push('Geometria BREP explícita ausente no arquivo; exibida representação volumétrica esquemática dos elementos IFC.')
      }
      setInfo(warnings.join(' '), { persistentHint: true, durationMs: 6500 })

      renderSidePanel()
      if (revisionContext) {
        void refreshRevisionAnnotations()
      }
      onStatusMessage?.(`Modelo IFC "${parsed.fileName}" carregado (${parsed.totalElements} elementos).`)
    } catch (err) {
      console.error('[BimView] Falha ao abrir arquivo 3D/BIM:', err)
      const rawMsg = err instanceof Error ? err.message : String(err)
      const isOom =
        err instanceof RangeError ||
        /out of memory|memory access out of bounds|allocation failed/i.test(rawMsg)
      const friendlyErr = isOom
        ? `Memória insuficiente no dispositivo para abrir "${file.name}". Feche outras abas ou abra o modelo no desktop. (${rawMsg})`
        : rawMsg || `Não foi possível abrir o arquivo 3D "${file.name}".`
      setError(`Falha ao carregar "${file.name}": ${friendlyErr}`)
      onStatusMessage?.(`Erro ao carregar 3D: ${friendlyErr}`)
    } finally {
      hideBusy()
    }
  }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    fileInput.value = ''
    if (file) {
      void handleIfcFileSelected(file)
    }
  })

  root.querySelectorAll<HTMLButtonElement>('[data-bim-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.bimView as BimViewPreset
      bimViewer.setViewPreset(preset)
      closeFsPopovers()
      if (activeToolSheet === 'views') {
        setToolSheet('none')
      }
    })
  })

  const toggleWalkNavigation = (): void => {
    if (!model) return
    const nextMode = bimViewer.getNavigationMode() === 'walk' ? 'orbit' : 'walk'
    bimViewer.setNavigationMode(nextMode)
    closeFsPopovers()
    onStatusMessage?.(
      nextMode === 'walk'
        ? 'Passeio Virtual (1ª Pessoa — 1,70 m) ativado. Use WASD/Setas para andar e arraste para olhar.'
        : 'Modo Órbita 3D restaurado.'
    )
  }

  walkToggleBtn.addEventListener('click', toggleWalkNavigation)
  fsWalkToggleBtn.addEventListener('click', toggleWalkNavigation)

  fsViewsTriggerBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const willOpen = fsViewsMenuEl.hidden
    closeFsPopovers()
    fsViewsMenuEl.hidden = !willOpen
    fsViewsTriggerBtn.setAttribute('aria-expanded', String(willOpen))
  })

  fsClipTriggerBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const willOpen = fsClipMenuEl.hidden
    closeFsPopovers()
    fsClipMenuEl.hidden = !willOpen
    fsClipTriggerBtn.setAttribute('aria-expanded', String(willOpen))
  })

  topExportTriggerBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!model) return
    const willOpen = topExportMenuEl.hidden
    closeFsPopovers()
    topExportMenuEl.hidden = !willOpen
    topExportTriggerBtn.setAttribute('aria-expanded', String(willOpen))
  })

  fsExportTriggerBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!model) return
    const willOpen = fsExportMenuEl.hidden
    closeFsPopovers()
    fsExportMenuEl.hidden = !willOpen
    fsExportTriggerBtn.setAttribute('aria-expanded', String(willOpen))
  })

  root.querySelectorAll<HTMLButtonElement>('[data-bim-net-export]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const kind = btn.dataset.bimNetExport
      closeFsPopovers()
      if (kind === 'png') exportNetworkViewPng()
      else if (kind === 'csv') exportNetworkListCsv()
      else if (kind === 'json') exportNetworkProjectJson()
      else if (kind === 'import') triggerImportNetworkJson()
    })
  })

  fsExitBtn.addEventListener('click', () => {
    closeFsPopovers()
    options.onExitFullscreen?.()
  })

  dismissInfoBtn.addEventListener('click', hideInfoToast)

  const reopenModelNotice = (): void => {
    if (activeModelNotice) {
      setInfo(activeModelNotice, { durationMs: 7000 })
    }
  }
  topInfoIconBtn.addEventListener('click', reopenModelNotice)
  fsInfoBtn.addEventListener('click', reopenModelNotice)

  shortcutsBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const willOpen = !shortcutsWrapEl.classList.contains('is-open')
    closeFsPopovers()
    shortcutsWrapEl.classList.toggle('is-open', willOpen)
    shortcutsBtn.setAttribute('aria-expanded', String(willOpen))
  })

  const handleGlobalDocClick = (e: MouseEvent): void => {
    const targetEl = e.target instanceof HTMLElement ? e.target : null
    if (
      !targetEl?.closest('.bim-fs-dropdown') &&
      !targetEl?.closest('.bim-shortcuts-wrap') &&
      !targetEl?.closest('.bim-touch-dock')
    ) {
      closeFsPopovers()
    }
    if (
      activePinId &&
      !targetEl?.closest('.bim-pin-popover') &&
      !targetEl?.closest('.bim-webgl-canvas')
    ) {
      closePinPopover()
    }
  }
  document.addEventListener('click', handleGlobalDocClick)

  // Eventos do Dock de Toque 3D, Bottom Sheets com arraste e Joystick Analógico 1ª Pessoa
  bimSheetBackdropEl.addEventListener('click', closeAllBimSheets)
  bimCloseSheetBtn.addEventListener('click', () => setBimSheetOpen(false))
  bimCloseToolSheetBtn.addEventListener('click', () => setToolSheet('none'))

  const attachSwipeDownToClose = (
    handleEl: HTMLElement,
    sheetEl: HTMLElement,
    onClose: () => void
  ): void => {
    let startY = 0
    let currentDy = 0
    let trackingId: number | null = null
    handleEl.addEventListener('pointerdown', (ev) => {
      if ((ev.target as HTMLElement | null)?.closest('button')) return
      trackingId = ev.pointerId
      startY = ev.clientY
      currentDy = 0
      sheetEl.style.transition = 'none'
      handleEl.setPointerCapture?.(ev.pointerId)
    })
    handleEl.addEventListener('pointermove', (ev) => {
      if (trackingId !== ev.pointerId) return
      currentDy = Math.max(0, ev.clientY - startY)
      sheetEl.style.transform = `translateY(${currentDy}px)`
    })
    const finish = (ev: PointerEvent): void => {
      if (trackingId !== ev.pointerId) return
      trackingId = null
      sheetEl.style.transition = ''
      if (currentDy > 55) {
        onClose()
      } else {
        sheetEl.style.transform = ''
      }
    }
    handleEl.addEventListener('pointerup', finish)
    handleEl.addEventListener('pointercancel', finish)
  }
  attachSwipeDownToClose(bimSidepanelHandleEl, bimSidepanelEl, () => setBimSheetOpen(false))
  attachSwipeDownToClose(bimToolSheetHandleEl, bimToolSheetEl, () => setToolSheet('none'))

  touchWalkBtn.addEventListener('click', () => {
    closeAllBimSheets()
    toggleWalkNavigation()
  })
  touchViewsBtn.addEventListener('click', () => {
    closeFsPopovers()
    setToolSheet(activeToolSheet === 'views' ? 'none' : 'views')
  })
  touchClipBtn.addEventListener('click', () => {
    closeFsPopovers()
    setToolSheet(activeToolSheet === 'clip' ? 'none' : 'clip')
  })
  touchDistanceBtn.addEventListener('click', () => {
    if (!model) return
    closeAllBimSheets()
    const next: BimMeasureMode = measureState.mode === 'distance' ? 'off' : 'distance'
    bimViewer.setMeasureMode(next)
    onStatusMessage?.(
      next === 'distance'
        ? 'Medir Distância 3D: toque em P1 e P2 sobre o modelo.'
        : 'Medição 3D encerrada.'
    )
  })
  touchAreaBtn.addEventListener('click', () => {
    if (!model) return
    closeAllBimSheets()
    const next: BimMeasureMode = measureState.mode === 'area' ? 'off' : 'area'
    bimViewer.setMeasureMode(next)
    onStatusMessage?.(
      next === 'area'
        ? 'Medir Área 3D: toque em 3+ pontos sobre o modelo e toque em Fechar Área ou P1.'
        : 'Medição 3D encerrada.'
    )
  })
  touchXrayBtn.addEventListener('click', () => {
    if (!model) return
    const next = !currentXrayActive
    bimViewer.setXrayMode(next)
    onStatusMessage?.(next ? 'Modo Raio-X ativado (25% opacidade).' : 'Modo Raio-X desativado.')
  })

  const toggleNetworkPanel = (): void => {
    if (!model) return
    closeFsPopovers()
    setNetworkCardOpen(!netCardOpen)
  }

  netTopToggleBtn.addEventListener('click', toggleNetworkPanel)
  fsNetToggleBtn.addEventListener('click', toggleNetworkPanel)
  netToggleBtn.addEventListener('click', toggleNetworkPanel)
  touchNetworkBtn.addEventListener('click', toggleNetworkPanel)

  netCardEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (!target) return

    const closeBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-close"]')
    if (closeBtn) {
      setNetworkCardOpen(false)
      return
    }

    const placeBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-toggle-place"]')
    if (placeBtn) {
      const next = !netPlacementActive
      bimViewer.setNetworkPlacementMode(next)
      if (next) {
        const isTabletOrMobile =
          window.matchMedia('(max-width: 1023px)').matches ||
          window.matchMedia('(pointer: coarse)').matches
        if (isTabletOrMobile) {
          setNetworkCardOpen(false)
        }
        const nextLbl = buildNextNetworkLabel(netActiveType, netItems)
        setInfo(`Toque em uma parede, forro ou piso para inserir ${nextLbl}.`, { durationMs: 3600 })
      }
      return
    }

    const typeChip = target.closest<HTMLButtonElement>('[data-net-type]')
    if (typeChip) {
      const t = typeChip.dataset.netType as BimNetworkEquipmentType | undefined
      if (t) {
        netActiveType = t
        renderNetworkCard()
      }
      return
    }

    const delBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-delete"]')
    if (delBtn) {
      e.stopPropagation()
      const id = delBtn.dataset.id
      if (id) {
        netItems = netItems.filter((item) => item.id !== id)
        if (netSelectedId === id) netSelectedId = null
        syncNetworkTo3d()
        renderNetworkCard()
      }
      return
    }

    const focusBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-focus"]')
    if (focusBtn) {
      const id = focusBtn.dataset.id
      const found = netItems.find((item) => item.id === id)
      if (found) {
        bimViewer.focusNetworkMarkup(found)
        if (window.matchMedia('(max-width: 1023px)').matches) {
          setNetworkCardOpen(false)
        }
      }
      return
    }

    const clearAllBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-clear-all"]')
    if (clearAllBtn) {
      netItems = []
      netSelectedId = null
      syncNetworkTo3d()
      renderNetworkCard()
      setInfo('Todos os marcadores de Rede / TI foram removidos da cena 3D.', { durationMs: 2600 })
      return
    }

    const exportCsvBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-export-csv"]')
    if (exportCsvBtn) {
      exportNetworkListCsv()
      return
    }

    const exportJsonBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-export-json"]')
    if (exportJsonBtn) {
      exportNetworkProjectJson()
      return
    }

    const importJsonBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-import-json"]')
    if (importJsonBtn) {
      triggerImportNetworkJson()
      return
    }

    const exportPngBtn = target.closest<HTMLButtonElement>('[data-action="bim-net-export-png"]')
    if (exportPngBtn) {
      exportNetworkViewPng()
      return
    }

    const row = target.closest<HTMLElement>('[data-net-select]')
    if (row) {
      const id = row.dataset.netSelect ?? null
      netSelectedId = id
      syncNetworkTo3d()
      renderNetworkCard()
      const found = netItems.find((item) => item.id === id)
      if (found) {
        bimViewer.focusNetworkMarkup(found)
      }
    }
  })

  netCardEl.addEventListener('input', (e) => {
    const target = e.target as HTMLInputElement | null
    if (!target) return

    if (target.hasAttribute('data-net-default-radius')) {
      const parsed = Number(target.value)
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 50) {
        netDefaultRadiusM = Math.round(parsed * 10) / 10
      }
      return
    }

    const editField = target.dataset.netEdit
    if (!editField || !netSelectedId) return
    const item = netItems.find((m) => m.id === netSelectedId)
    if (!item) return

    if (editField === 'label') {
      item.label = target.value
      syncNetworkTo3d()
      const listRowTitle = netCardEl.querySelector<HTMLElement>(
        `[data-net-select="${CSS.escape(item.id)}"] strong`
      )
      if (listRowTitle) {
        const meta = getNetworkEquipmentMeta(item.type)
        const extra =
          meta.supportsCoverage && item.coverageRadiusM > 0
            ? ` · ${item.coverageRadiusM.toFixed(0)}m${item.showCoverage ? '' : ' (off)'}`
            : ''
        listRowTitle.textContent = `${item.label || '(Sem rótulo)'}${extra}`
      }
    } else if (editField === 'notes') {
      item.notes = target.value
      const listRowSub = netCardEl.querySelector<HTMLElement>(
        `[data-net-select="${CSS.escape(item.id)}"] .bim-net-row__main span`
      )
      if (listRowSub) {
        listRowSub.textContent =
          item.notes || `X:${item.x.toFixed(1)} Y:${item.y.toFixed(1)} Z:${item.z.toFixed(1)} m`
      }
    } else if (editField === 'coverageRadiusM') {
      const parsed = Number(target.value)
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 50) {
        item.coverageRadiusM = Math.round(parsed * 10) / 10
        syncNetworkTo3d()
      }
    }
  })

  netCardEl.addEventListener('change', (e) => {
    const target = e.target as HTMLInputElement | null
    if (!target) return
    if (target.hasAttribute('data-net-default-cov')) {
      netDefaultShowCoverage = target.checked
      return
    }
    if (target.dataset.netEdit === 'showCoverage' && netSelectedId) {
      const item = netItems.find((m) => m.id === netSelectedId)
      if (item) {
        item.showCoverage = target.checked
        syncNetworkTo3d()
        renderNetworkCard()
      }
    }
  })

  netImportInputEl.addEventListener('change', () => {
    const file = netImportInputEl.files?.[0]
    if (!file) return
    void (async () => {
      try {
        setError('')
        const text = await file.text()
        const imported = parseNetworkMarkupsJson(text)
        if (imported.length === 0) {
          setError('O arquivo JSON não contém equipamentos válidos de Rede / TI.')
          return
        }
        netItems = imported
        netSelectedId = imported[0]?.id ?? null
        syncNetworkTo3d()
        renderNetworkCard()
        setInfo(`${imported.length} ponto(s) de Rede / TI restaurados de "${file.name}".`, {
          durationMs: 3600
        })
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao importar arquivo JSON.')
      }
    })()
  })
  touchAnnBtn.addEventListener('click', () => {
    closeFsPopovers()
    if (bimViewer.getNavigationMode() === 'walk') {
      closeAllBimSheets()
      openFloatingAnnotationModal()
      return
    }
    const willOpen = !(bimSheetOpen && sideTab === 'annotations')
    setBimSheetOpen(willOpen, willOpen ? 'annotations' : undefined)
  })
  touchLayersBtn.addEventListener('click', () => {
    closeFsPopovers()
    const willOpen = !(bimSheetOpen && sideTab !== 'annotations')
    setBimSheetOpen(willOpen, willOpen ? 'quantities' : undefined)
  })
  const syncTouchFullscreenUi = (): void => {
    const shell = root.closest('.app-shell')
    const isFs = Boolean(shell?.classList.contains('is-fullscreen-mode') || document.fullscreenElement)
    touchFsBtn.classList.toggle('is-active', isFs)
    touchFsBtn.setAttribute('aria-pressed', String(isFs))
    touchFsIconEl.textContent = isFs ? '🗗' : '⛶'
    touchFsLabelEl.textContent = isFs ? 'Sair' : 'Tela Cheia'
    topbarFsBtn.classList.toggle('is-active', isFs)
    topbarFsBtn.textContent = isFs ? '🗗 Sair' : '⛶ Tela Cheia'
  }

  let fsClassObserver: MutationObserver | null = null
  const appShellEl = root.closest('.app-shell')
  if (appShellEl) {
    fsClassObserver = new MutationObserver(() => {
      syncTouchFullscreenUi()
    })
    fsClassObserver.observe(appShellEl, { attributes: true, attributeFilter: ['class'] })
  }
  document.addEventListener('fullscreenchange', syncTouchFullscreenUi)
  syncTouchFullscreenUi()

  topbarFsBtn.addEventListener('click', () => {
    closeFsPopovers()
    closeAllBimSheets()
    options.onToggleFullscreen?.()
  })

  touchFsBtn.addEventListener('click', () => {
    closeFsPopovers()
    closeAllBimSheets()
    options.onToggleFullscreen?.()
  })

  touchTeleportBtn.addEventListener('click', () => {
    touchTeleportArmed = !touchTeleportArmed
    bimViewer.setTouchTeleportArmed(touchTeleportArmed)
    touchTeleportBtn.classList.toggle('is-active', touchTeleportArmed)
    touchTeleportBtn.setAttribute('aria-pressed', String(touchTeleportArmed))
    if (touchTeleportArmed) {
      setInfo('Toque em qualquer piso do modelo para teleportar suavemente até lá.', { durationMs: 3200 })
    }
  })

  // Joystick virtual analógico esquerdo (substitui WASD com velocidade proporcional suave)
  let joyPointerId: number | null = null
  const updateJoystickFromPointer = (clientX: number, clientY: number): void => {
    const rect = touchJoystickEl.getBoundingClientRect()
    const cx = rect.left + rect.width * 0.5
    const cy = rect.top + rect.height * 0.5
    const maxRadius = Math.max(24, rect.width * 0.36)
    let dx = clientX - cx
    let dy = clientY - cy
    const dist = Math.hypot(dx, dy)
    if (dist > maxRadius) {
      const k = maxRadius / dist
      dx *= k
      dy *= k
    }
    touchJoystickKnobEl.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`
    const nx = dx / maxRadius
    const ny = dy / maxRadius
    const mag = Math.hypot(nx, ny)
    if (mag < 0.12) {
      bimViewer.setTouchWalkInput({ forward: 0, right: 0 })
    } else {
      bimViewer.setTouchWalkInput({ forward: -ny, right: nx })
    }
  }
  const resetJoystick = (): void => {
    joyPointerId = null
    touchJoystickEl.classList.remove('is-active')
    touchJoystickKnobEl.style.transform = 'translate3d(0, 0, 0)'
    bimViewer.setTouchWalkInput({ forward: 0, right: 0 })
  }
  touchJoystickEl.addEventListener('pointerdown', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    joyPointerId = ev.pointerId
    touchJoystickEl.classList.add('is-active')
    touchJoystickEl.setPointerCapture?.(ev.pointerId)
    updateJoystickFromPointer(ev.clientX, ev.clientY)
  })
  touchJoystickEl.addEventListener('pointermove', (ev) => {
    if (joyPointerId !== ev.pointerId) return
    ev.preventDefault()
    ev.stopPropagation()
    updateJoystickFromPointer(ev.clientX, ev.clientY)
  })
  touchJoystickEl.addEventListener('pointerup', (ev) => {
    if (joyPointerId !== ev.pointerId) return
    ev.stopPropagation()
    resetJoystick()
  })
  touchJoystickEl.addEventListener('pointercancel', (ev) => {
    if (joyPointerId !== ev.pointerId) return
    resetJoystick()
  })

  // Controles compactos à direita: ↑ / ↓ (subir/descer), ciclo de altura (1,70 / 1,15 / 0,85) e Noclip
  const bindTouchVertButton = (selector: string, verticalVal: number): void => {
    const btn = touchWalkLayerEl.querySelector<HTMLButtonElement>(selector)
    if (!btn) return
    let activePid: number | null = null
    btn.addEventListener('pointerdown', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      activePid = ev.pointerId
      btn.setPointerCapture?.(ev.pointerId)
      btn.classList.add('is-pressed')
      bimViewer.setTouchWalkInput({ vertical: verticalVal })
    })
    const stop = (ev: PointerEvent): void => {
      if (activePid !== ev.pointerId) return
      activePid = null
      btn.classList.remove('is-pressed')
      bimViewer.setTouchWalkInput({ vertical: 0 })
    }
    btn.addEventListener('pointerup', stop)
    btn.addEventListener('pointercancel', stop)
  }
  bindTouchVertButton('[data-touch-walk="up"]', 1)
  bindTouchVertButton('[data-touch-walk="down"]', -1)

  touchCycleHeightBtn.addEventListener('click', (ev) => {
    ev.stopPropagation()
    const nextPreset: BimEyeHeightPreset =
      Math.abs(currentEyeHeight - 1.7) < 0.05
        ? 1.15
        : Math.abs(currentEyeHeight - 1.15) < 0.05
          ? 0.85
          : 1.7
    bimViewer.setEyeHeight(nextPreset)
    const label =
      nextPreset === 1.15
        ? '1,15 m (Acessibilidade / NBR 9050)'
        : nextPreset === 0.85
          ? '0,85 m (Inspeção baixa)'
          : '1,70 m (Em pé / Padrão)'
    setInfo(`Altura de visão: ${label}`, { durationMs: 2200 })
  })

  touchNoclipBtn.addEventListener('click', (ev) => {
    ev.stopPropagation()
    const next = !currentNoclip
    bimViewer.setNoclip(next)
    setInfo(next ? 'Noclip ativado (atravessa paredes).' : 'Colisão de paredes reativada.', { durationMs: 2200 })
  })

  walkExitBtn.addEventListener('click', () => {
    bimViewer.setNavigationMode('orbit')
    onStatusMessage?.('Modo Órbita 3D restaurado.')
  })

  walkNoclipEl.addEventListener('change', () => {
    bimViewer.setNoclip(walkNoclipEl.checked)
    onStatusMessage?.(
      walkNoclipEl.checked
        ? 'Atravessar Paredes (Noclip) ativado — livre para inspecionar shafts e entreforros.'
        : 'Colisão leve e gravidade de piso reativadas.'
    )
  })

  eyeHeightBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number.parseFloat(btn.dataset.eyeHeight ?? '1.7')
      const preset: BimEyeHeightPreset =
        Math.abs(val - 0.85) < 0.05 ? 0.85 : Math.abs(val - 1.15) < 0.05 ? 1.15 : 1.7
      bimViewer.setEyeHeight(preset)
      const label =
        preset === 1.15
          ? '1,15 m (Cadeirante / NBR 9050)'
          : preset === 0.85
            ? '0,85 m (Inspeção baixa)'
            : '1,70 m (Padrão)'
      onStatusMessage?.(`Altura de visão ajustada para ${label}.`)
    })
  })

  const toggleMeasure3D = (): void => {
    if (!model) return
    closeFsPopovers()
    const nextMode: BimMeasureMode = measureState.mode === 'off' ? 'distance' : 'off'
    bimViewer.setMeasureMode(nextMode)
    onStatusMessage?.(
      nextMode !== 'off'
        ? 'Medição 3D (estilo DWG) ativada — clique em superfícies para marcar pontos. Backspace/Ctrl+Z desfaz; Esc encerra.'
        : 'Medição 3D encerrada.'
    )
  }

  measureToggleBtn.addEventListener('click', toggleMeasure3D)
  fsMeasureToggleBtn.addEventListener('click', toggleMeasure3D)
  walkMeasureToggleBtn.addEventListener('click', toggleMeasure3D)

  measureModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!model) return
      const mode = btn.dataset.measureMode as BimMeasureMode
      bimViewer.setMeasureMode(mode)
      onStatusMessage?.(
        mode === 'area'
          ? 'Modo Medir Área 3D — marque 3 ou mais pontos e clique em P1, Fechar Área ou dê duplo clique.'
          : 'Modo Medir Distância 3D — clique em P1 e P2 para medir diretamente.'
      )
    })
  })

  measureCloseAreaBtn.addEventListener('click', () => {
    bimViewer.closeMeasureArea()
  })

  measureUndoBtn.addEventListener('click', () => {
    bimViewer.undoMeasurePoint()
  })

  measureClearBtn.addEventListener('click', () => {
    bimViewer.clearMeasurement()
  })

  measureExitBtn.addEventListener('click', () => {
    bimViewer.setMeasureMode('off')
    onStatusMessage?.('Medição 3D encerrada.')
  })

  xrayToggleBtn.addEventListener('click', () => {
    const next = !currentXrayActive
    bimViewer.setXrayMode(next)
    onStatusMessage?.(
      next
        ? 'Modo Raio-X ativado (opacidade 25% nas paredes/estruturas para inspeção de tubulações).'
        : 'Modo Raio-X desativado — opacidade original restaurada.'
    )
  })

  annotateHereBtn.addEventListener('click', () => {
    openFloatingAnnotationModal()
  })

  annModalEl.querySelectorAll<HTMLButtonElement>('[data-action="bim-ann-modal-close"]').forEach((btn) => {
    btn.addEventListener('click', closeAnnModal)
  })

  annModalMentionSelectEl.addEventListener('change', () => {
    const uid = annModalMentionSelectEl.value
    annModalMentionSelectEl.value = ''
    if (!uid) return
    if (!modalMentionIds.includes(uid)) {
      modalMentionIds = [...modalMentionIds, uid]
      renderModalMentionChips()
    }
  })

  annModalFormEl.addEventListener('submit', (e) => {
    e.preventDefault()
    const body = annModalTextEl.value.trim()
    if (!body) {
      annModalErrorEl.hidden = false
      annModalErrorEl.textContent = 'Descreva o apontamento antes de salvar.'
      return
    }
    const snap = modalCameraSnapshot ?? bimViewer.getWalkCameraSnapshot()
    const encodedSnap = encodeBimCameraSnapshot(snap)
    annModalErrorEl.hidden = true

    if (!activeRevision || !getAuthToken()) {
      const user = getPermissionUser()
      const localItem: AnnotationItem = {
        id: `local-bim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        revision_id: 'local',
        author_id: user?.id ?? 'local',
        author_name: user?.name ?? 'Inspeção Local',
        body,
        anchor_x: snap.x,
        anchor_y: snap.z,
        layer_name: encodedSnap,
        status: 'open',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        mentions: []
      }
      localSessionAnnotations = [localItem, ...localSessionAnnotations]
      closeAnnModal()
      syncAnnotationPins()
      if (sideTab === 'annotations') renderSidePanel()
      setInfo(`Pino 3D #${localSessionAnnotations.length} fixado na cena (sessão local).`)
      return
    }

    annModalSubmitBtn.disabled = true
    annModalSubmitBtn.textContent = 'Salvando...'
    void (async () => {
      try {
        await createRevisionAnnotation(activeRevision!.revisionId, {
          body,
          anchorX: snap.x,
          anchorY: snap.z,
          layerName: encodedSnap,
          mentionedUserIds: modalMentionIds
        })
        closeAnnModal()
        await refreshRevisionAnnotations()
        const msg = 'Apontamento 3D registrado com pino na cena e ângulo de câmera salvo.'
        setInfo(msg)
        onStatusMessage?.(msg)
      } catch (err) {
        annModalErrorEl.hidden = false
        annModalErrorEl.textContent =
          err instanceof Error ? err.message : 'Falha ao salvar apontamento 3D.'
      } finally {
        annModalSubmitBtn.disabled = false
        annModalSubmitBtn.textContent = 'Salvar Apontamento 3D'
      }
    })()
  })

  const applyClipUiState = (next: ClipPlaneState): void => {
    clipState = next
    clipEnabledEl.checked = next.enabled
    clipAxisEl.value = next.axis
    clipPosEl.value = String(Math.round(next.positionRatio * 100))
    clipInvertBtn.classList.toggle('is-active', next.inverted)

    const pct = Math.round(next.positionRatio * 100)
    fsClipEnabledEl.checked = next.enabled
    fsClipAxisEl.value = next.axis
    fsClipPosEl.value = String(pct)
    fsClipInvertBtn.classList.toggle('is-active', next.inverted)
    fsClipTriggerBtn.classList.toggle('is-active', next.enabled)

    touchClipEnabledEl.checked = next.enabled
    touchClipAxisEl.value = next.axis
    touchClipPosEl.value = String(pct)
    touchClipPosValEl.textContent = `${pct}%`
    touchClipInvertBtn.classList.toggle('is-active', next.inverted)
    touchClipBtn.classList.toggle('is-active', activeToolSheet === 'clip' || next.enabled)

    bimViewer.setClipState(clipState)
  }

  const syncTouchClip = (): void => {
    applyClipUiState({
      enabled: touchClipEnabledEl.checked,
      axis: touchClipAxisEl.value as ClipAxis,
      positionRatio: Number(touchClipPosEl.value) / 100,
      inverted: clipState.inverted
    })
  }

  const syncClip = (): void => {
    applyClipUiState({
      enabled: clipEnabledEl.checked,
      axis: clipAxisEl.value as ClipAxis,
      positionRatio: Number(clipPosEl.value) / 100,
      inverted: clipState.inverted
    })
  }

  const syncFsClip = (): void => {
    applyClipUiState({
      enabled: fsClipEnabledEl.checked,
      axis: fsClipAxisEl.value as ClipAxis,
      positionRatio: Number(fsClipPosEl.value) / 100,
      inverted: clipState.inverted
    })
  }

  clipEnabledEl.addEventListener('change', syncClip)
  clipAxisEl.addEventListener('change', syncClip)
  clipPosEl.addEventListener('input', syncClip)
  clipInvertBtn.addEventListener('click', () => {
    applyClipUiState({ ...clipState, inverted: !clipState.inverted })
  })

  fsClipEnabledEl.addEventListener('change', syncFsClip)
  fsClipAxisEl.addEventListener('change', syncFsClip)
  fsClipPosEl.addEventListener('input', syncFsClip)
  fsClipInvertBtn.addEventListener('click', () => {
    applyClipUiState({ ...clipState, inverted: !clipState.inverted })
  })

  touchClipEnabledEl.addEventListener('change', syncTouchClip)
  touchClipAxisEl.addEventListener('change', syncTouchClip)
  touchClipPosEl.addEventListener('input', syncTouchClip)
  touchClipInvertBtn.addEventListener('click', () => {
    applyClipUiState({ ...clipState, inverted: !clipState.inverted })
  })

  showAllBtn.addEventListener('click', () => {
    activeGroupKey = null
    isIsolated = false
    bimViewer.clearHighlight()
    showAllBtn.hidden = true
    selectionTextEl.textContent = 'Todos os elementos visíveis.'
    renderSidePanel()
  })

  root.querySelectorAll<HTMLButtonElement>('[data-bim-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sideTab = btn.dataset.bimTab as SideTab
      renderSidePanel()
    })
  })

  renderSidePanel()
  void isIsolated

  return {
    setContext: (ctx) => {
      activeObraId = ctx.obraId
      activeObraLabel = ctx.obraLabel ?? ''
      disciplines = ctx.disciplines ?? []
      documents = ctx.documents ?? []
    },
    loadIfcFile: handleIfcFileSelected,
    applyCameraSnapshotFromLayerName: (layerName) => {
      const snap = parseBimCameraSnapshot(layerName)
      if (!snap || !model) return false
      bimViewer.applyWalkCameraSnapshot(snap, true)
      sideTab = 'annotations'
      renderSidePanel()
      onStatusMessage?.(
        `Vista 3D do apontamento restaurada (X: ${snap.x.toFixed(2)}, Y: ${snap.y.toFixed(2)}, Z: ${snap.z.toFixed(2)}).`
      )
      return true
    },
    restoreCameraState: (state) => {
      bimViewer.restoreFullCameraState(state)
    },
    setCanvasTheme: (theme) => {
      bimViewer.setCanvasTheme(theme)
    },
    setPerformanceMode: (highPerformance) => {
      bimViewer.setPerformanceMode(highPerformance)
    },
    zoomToFit: () => {
      bimViewer.setViewPreset('fit')
    },
    dispose: () => {
      hideInfoToast()
      fsClassObserver?.disconnect()
      fsClassObserver = null
      document.removeEventListener('fullscreenchange', syncTouchFullscreenUi)
      window.removeEventListener('resize', syncTouchBimClass)
      document.removeEventListener('click', handleGlobalDocClick)
      bimViewer.dispose()
      container.innerHTML = ''
    }
  }
}
