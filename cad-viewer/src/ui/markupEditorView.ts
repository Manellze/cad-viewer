/**
 * markupEditorView.ts — Editor de Marcações em Imagem (.png, .jpg, .webp) e PDF.
 *
 * Funcionalidades:
 *  - Upload/seleção de imagem ou PDF (renderizado em alta resolução com troca de páginas)
 *  - Zoom (scroll focado no cursor, +, -), Pan e Ajustar à Tela
 *  - Coordenadas normalizadas (0..1) relativas à largura/altura real da planta
 *  - Inserir, mover, realinhar extremidades (P1/P2), editar rótulo/tipo/cor/espessura
 *    e apagar (botão ou tecla Delete) com pilha de Desfazer (Ctrl+Z)
 *  - Persistência no PostgreSQL por obra/arquivo e exportação PNG / Impressão PDF
 */

import { ApiError } from '../api/client'
import {
  deleteMarkupDoc,
  discardDocPageDraft,
  downloadMarkupDocFile,
  getDocPageDraft,
  listDocMarkups,
  listObraMarkupDocs,
  saveDocPageDraft,
  saveDocPageMarkups,
  uploadObraMarkupDoc,
  type PlanMarkupDocItem,
  type PlanMarkupDraftPayload,
  type PlanMarkupItem,
  type PlanMarkupKind
} from '../api/markupsApi'
import { getEffectiveRole } from '../auth/permissions'
import type { ObraItem } from '../api/revisionsApi'
import { classifyPdfError, loadPdfJsLazy } from '../pdf/pdfViewer'

export interface MarkupEditorViewOptions {
  onSelectObra?: (obraId: string) => void
  onStatusMessage?: (message: string) => void
}

export interface MarkupEditorViewController {
  element: HTMLElement
  load: (obraId: string | null, obras?: readonly ObraItem[]) => Promise<void>
  clear: () => void
  dispose: () => void
}

type EditorTool = 'select' | 'pan' | PlanMarkupKind

interface PdfDocLike {
  numPages: number
  getPage(pageNum: number): Promise<{
    getViewport(opts: { scale: number }): { width: number; height: number }
    render(opts: {
      canvasContext: CanvasRenderingContext2D
      canvas: HTMLCanvasElement
      viewport: { width: number; height: number }
    }): { promise: Promise<void> }
  }>
  destroy(): Promise<void>
}

type DragState =
  | { kind: 'pan'; startX: number; startY: number; origPanX: number; origPanY: number }
  | { kind: 'draw'; itemId: string }
  | {
      kind: 'move'
      itemId: string
      startNormX: number
      startNormY: number
      origX1: number
      origY1: number
      origX2: number | null
      origY2: number | null
    }
  | { kind: 'handle'; itemId: string; end: 'p1' | 'p2' }

const COLOR_PALETTE: ReadonlyArray<{ hex: string; name: string; hint: string }> = [
  { hex: '#ef4444', name: 'Vermelho', hint: 'Fissura / Crítico' },
  { hex: '#f59e0b', name: 'Âmbar', hint: 'Alerta / Alinhamento / Tomada' },
  { hex: '#3b82f6', name: 'Azul', hint: 'Conferência / Wi-Fi' },
  { hex: '#06b6d4', name: 'Ciano', hint: 'Rede / TI' },
  { hex: '#22c55e', name: 'Verde', hint: 'Resolvido / CFTV' },
  { hex: '#a855f7', name: 'Roxo', hint: 'Observação / Rack' }
]

const PRESET_TAGS: ReadonlyArray<{ label: string; color: string; tagColor: string }> = [
  { label: 'FISSURA', color: '#ef4444', tagColor: '#f87171' },
  { label: 'TRINCA', color: '#ef4444', tagColor: '#f87171' },
  { label: 'UMIDADE', color: '#3b82f6', tagColor: '#60a5fa' },
  { label: 'INFILTRAÇÃO', color: '#f59e0b', tagColor: '#fbbf24' },
  { label: 'DESALINHAMENTO', color: '#f59e0b', tagColor: '#fbbf24' },
  { label: 'APONTAMENTO', color: '#a855f7', tagColor: '#c084fc' },
  { label: 'RESOLVIDO', color: '#22c55e', tagColor: '#4ade80' }
]

const NETWORK_IT_PRESET_TAGS: ReadonlyArray<{ label: string; color: string; tagColor: string }> = [
  { label: 'PONTO DE REDE', color: '#06b6d4', tagColor: '#22d3ee' },
  { label: 'WI-FI / AP', color: '#3b82f6', tagColor: '#60a5fa' },
  { label: 'RACK / SWITCH', color: '#a855f7', tagColor: '#c084fc' },
  { label: 'TOMADA', color: '#f59e0b', tagColor: '#fbbf24' },
  { label: 'CÂMERA CFTV', color: '#22c55e', tagColor: '#4ade80' }
]

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Extrai a categoria base (ex.: "FISSURA") e calcula o próximo rótulo sequencial
 * `<TIPO> <N>` considerando o maior número já usado para aquela categoria no documento,
 * inclusive se o usuário tiver complementado o texto (ex.: "FISSURA 2 — janela da suíte").
 */
function buildNextSequentialLabel(
  rawBase: string,
  existingMarkups: readonly PlanMarkupItem[]
): string {
  const cleaned = rawBase.trim().replace(/\s+\d+$/, '').trim() || 'APONTAMENTO'
  const prefixRe = new RegExp(`^${escapeRegExp(cleaned)}(?:\\s+(\\d+)(?:\\b|$)|$)`, 'i')
  let maxNum = 0
  for (const item of existingMarkups) {
    const label = item.label.trim()
    if (!label) continue
    const match = label.match(prefixRe)
    if (!match) continue
    if (match[1]) {
      const parsed = Number.parseInt(match[1], 10)
      if (Number.isFinite(parsed) && parsed > maxNum) {
        maxNum = parsed
      }
    } else if (label.toLowerCase() === cleaned.toLowerCase()) {
      maxNum = Math.max(maxNum, 1)
    }
  }
  return `${cleaned} ${maxNum + 1}`
}

const DEFAULT_COLOR_BY_KIND: Record<PlanMarkupKind, string> = {
  pin: '#ef4444',
  line: '#f59e0b',
  arrow: '#3b82f6',
  callout: '#ef4444'
}

function buildPaletteHtml(rolePrefix: 'default' | 'selected'): string {
  return COLOR_PALETTE.map(
    (c) =>
      `<button type="button" class="color-swatch-dot" data-swatch-role="${rolePrefix}" data-color="${c.hex}" style="background:${c.hex}" title="${c.name} — ${c.hint}" aria-label="${c.name} (${c.hint})"></button>`
  ).join('')
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function uid(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `mk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function distToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1)
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

function drawMarkupOnContext(
  ctx: CanvasRenderingContext2D,
  item: PlanMarkupItem,
  planW: number,
  planH: number,
  scaleRatio: number,
  isSelected: boolean,
  indexNumber: number
): void {
  const x1 = item.x1 * planW
  const y1 = item.y1 * planH
  const x2 = (item.x2 ?? item.x1) * planW
  const y2 = (item.y2 ?? item.y1) * planH
  const color = item.color || '#ef4444'
  const lw = Math.max(1.5, item.strokeWidth * scaleRatio)

  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = lw
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (isSelected) {
    ctx.save()
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = lw + 4 * scaleRatio
    ctx.globalAlpha = 0.45
    if (item.kind === 'pin') {
      ctx.beginPath()
      ctx.arc(x1, y1, 13 * scaleRatio, 0, Math.PI * 2)
      ctx.stroke()
    } else {
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.stroke()
    }
    ctx.restore()
  }

  const drawLabelTag = (tx: number, ty: number, text: string): void => {
    if (!text) return
    const fontSize = Math.max(9, Math.round(10.5 * scaleRatio))
    ctx.save()
    ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`
    const metrics = ctx.measureText(text)
    const padX = 5 * scaleRatio
    const padY = 2.5 * scaleRatio
    const boxW = metrics.width + padX * 2
    const boxH = fontSize + padY * 2
    const bx = tx
    const by = ty - boxH - 4 * scaleRatio

    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)'
    ctx.strokeStyle = color
    ctx.lineWidth = Math.max(1, 1.2 * scaleRatio)
    ctx.beginPath()
    ctx.roundRect(bx, by, boxW, boxH, 4 * scaleRatio)
    ctx.fill()
    ctx.stroke()

    ctx.fillStyle = '#ffffff'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, bx + padX, by + boxH / 2 + 0.5 * scaleRatio)
    ctx.restore()
  }

  if (item.kind === 'pin') {
    const r = 7.5 * scaleRatio
    ctx.beginPath()
    ctx.arc(x1, y1, r, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = Math.max(1.2, 1.4 * scaleRatio)
    ctx.stroke()

    ctx.fillStyle = '#ffffff'
    ctx.font = `700 ${Math.max(8, Math.round(9.5 * scaleRatio))}px system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(indexNumber), x1, y1 + 0.5 * scaleRatio)
    ctx.textAlign = 'left'

    drawLabelTag(x1 + r + 4 * scaleRatio, y1 + 3 * scaleRatio, item.label)
  } else if (item.kind === 'line') {
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()

    // Pequenas marcas perpendiculares nas pontas para leitura clara sobre a parede
    const r = 3.5 * scaleRatio
    ctx.beginPath()
    ctx.arc(x1, y1, r, 0, Math.PI * 2)
    ctx.arc(x2, y2, r, 0, Math.PI * 2)
    ctx.fill()

    drawLabelTag((x1 + x2) / 2 + 6 * scaleRatio, (y1 + y2) / 2, item.label)
  } else if (item.kind === 'arrow' || item.kind === 'callout') {
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()

    // Ponta de seta apontando para (x1, y1) no callout ou para (x2, y2) na seta
    const tipX = item.kind === 'callout' ? x1 : x2
    const tipY = item.kind === 'callout' ? y1 : y2
    const tailX = item.kind === 'callout' ? x2 : x1
    const tailY = item.kind === 'callout' ? y2 : y1
    const angle = Math.atan2(tipY - tailY, tipX - tailX)
    const headLen = Math.max(10, 12 * scaleRatio)

    ctx.beginPath()
    ctx.moveTo(tipX, tipY)
    ctx.lineTo(
      tipX - headLen * Math.cos(angle - Math.PI / 6),
      tipY - headLen * Math.sin(angle - Math.PI / 6)
    )
    ctx.lineTo(
      tipX - headLen * Math.cos(angle + Math.PI / 6),
      tipY - headLen * Math.sin(angle + Math.PI / 6)
    )
    ctx.closePath()
    ctx.fill()

    if (item.kind === 'callout') {
      drawLabelTag(x2 + 4 * scaleRatio, y2 + 6 * scaleRatio, item.label || 'APONTAMENTO')
    } else {
      drawLabelTag((x1 + x2) / 2 + 6 * scaleRatio, (y1 + y2) / 2, item.label)
    }
  }

  // Alças arrastáveis nas extremidades quando selecionada
  if (isSelected) {
    const drawHandle = (hx: number, hy: number): void => {
      ctx.save()
      ctx.fillStyle = '#0ea5e9'
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = Math.max(1.5, 1.8 * scaleRatio)
      ctx.beginPath()
      ctx.arc(hx, hy, 6 * scaleRatio, 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }
    drawHandle(x1, y1)
    if (item.kind !== 'pin') {
      drawHandle(x2, y2)
    }
  }

  ctx.restore()
}

export function createMarkupEditorView(
  options: MarkupEditorViewOptions = {}
): MarkupEditorViewController {
  const root = document.createElement('section')
  root.className = 'p2-view mk-view'
  root.dataset.role = 'markup-editor-view'

  root.innerHTML = `
    <div class="auth-view-stack mk-view-stack">
      <section class="context-strip" aria-label="Contexto do Editor de Marcações">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="mk-obra-select" aria-label="Selecionar obra"></select>
          <button type="button" class="btn-ghost-tech" data-action="mk-refresh">
            <span>↻</span>
            <span>Atualizar</span>
          </button>
        </div>
        <div class="context-strip-left">
          <span class="context-strip-title">Editor de Marcações em Imagem e PDF</span>
        </div>
      </section>

      <section class="pm-page-header" aria-labelledby="markersViewHeading">
        <span class="corner-tick corner-tick--tl"></span>
        <span class="corner-tick corner-tick--tr"></span>
        <span class="corner-tick corner-tick--bl"></span>
        <span class="corner-tick corner-tick--br"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>VISTORIA TÉCNICA &amp; APONTAMENTOS EM PRANCHA</span>
          </div>
          <h1 id="markersViewHeading" class="pm-page-title">Editor de Marcações (Imagem &amp; PDF)</h1>
          <p class="pm-page-subtitle">Insira, mova, realinhe e salve pontuações sobre plantas em PNG, JPG, WEBP ou PDF.</p>
        </div>

        <div class="pm-header-actions">
          <select class="pm-filter-select mk-doc-select" data-role="mk-doc-select" aria-label="Plantas salvas na obra">
            <option value="">Nenhuma planta salva nesta obra</option>
          </select>
          <input type="file" class="sr-only" data-role="mk-file-input" accept=".png,.jpg,.jpeg,.webp,.pdf" />
          <button type="button" class="btn-primary-tech" data-action="mk-upload">
            <span class="btn-dot"></span>
            <span>+ Carregar Imagem / PDF</span>
          </button>
          <button type="button" class="btn-ghost-tech" data-action="mk-save" disabled>
            <span>Salvar no Servidor</span>
          </button>
          <button type="button" class="btn-ghost-tech" data-action="mk-export-png" disabled>
            <span>Exportar PNG</span>
          </button>
          <button type="button" class="btn-ghost-tech" data-action="mk-export-pdf" disabled>
            <span>Exportar PDF</span>
          </button>
          <button type="button" class="btn-reject-tech" data-action="mk-delete-doc" hidden>
            <span>Excluir Planta</span>
          </button>
        </div>
      </section>

      <p class="auth-feedback" data-role="mk-error" hidden></p>

      <div class="draft-notice-bar" data-role="mk-ok" hidden>
        <div class="draft-notice-bar__left">
          <span class="btn-dot"></span>
          <span data-role="mk-ok-text">Nenhuma alteração pendente.</span>
        </div>
        <span class="status-badge status-badge--paused" data-role="mk-dirty-badge" hidden>SINCRONIZADO</span>
      </div>

      <div class="editor-toolbar-box" data-role="mk-toolbar">
        <div class="editor-toolbar-box__group">
          <div class="tool-group-pill" role="group" aria-label="Ferramentas de edição">
            <button type="button" class="tool-btn is-active" data-tool="select" title="Selecionar, mover ou realinhar pontas">Selecionar / Mover</button>
            <button type="button" class="tool-btn" data-tool="pan" title="Mover visualização (Pan)">Pan</button>
            <button type="button" class="tool-btn" data-tool="pin" title="Inserir marcador numerado">Marcador (Pin)</button>
            <button type="button" class="tool-btn" data-tool="line" title="Desenhar linha sobre parede/vão">Linha</button>
            <button type="button" class="tool-btn" data-tool="arrow" title="Desenhar seta">Seta</button>
            <button type="button" class="tool-btn" data-tool="callout" title="Inserir seta com rótulo de chamada">Chamada</button>
          </div>

          <div class="mk-color-filter-strip" role="group" aria-label="Filtrar marcações por cor" data-role="mk-color-filter">
            <button type="button" class="folders-count-badge mk-filter-all-btn is-active" data-filter-color="" title="Mostrar todas as cores">Todas</button>
            ${COLOR_PALETTE.map(
              (c) =>
                `<button type="button" class="color-swatch-dot" data-filter-color="${c.hex}" style="background:${c.hex}" title="Filtrar: ${c.name} (${c.hint})" aria-label="Filtrar cor ${c.name}"></button>`
            ).join('')}
          </div>

          <div class="mk-pdf-pager" data-role="mk-pdf-pager" hidden>
            <button type="button" class="btn-kanban-sm" data-action="mk-page-prev" aria-label="Página anterior">◀</button>
            <span class="mk-page-label" data-role="mk-page-label">Pág. 1 / 1</span>
            <button type="button" class="btn-kanban-sm" data-action="mk-page-next" aria-label="Próxima página">▶</button>
          </div>
        </div>

        <div class="editor-toolbar-box__actions">
          <button type="button" class="btn-kanban-sm" data-action="mk-undo" disabled title="Desfazer (Ctrl+Z)">Desfazer</button>
          <button type="button" class="btn-kanban-sm mk-zoom-btn" data-action="mk-zoom-out" title="Afastar zoom">-</button>
          <button type="button" class="btn-kanban-sm" data-action="mk-zoom-fit" title="Ajustar à tela">Ajustar</button>
          <button type="button" class="btn-kanban-sm mk-zoom-btn" data-action="mk-zoom-in" title="Aproximar zoom">+</button>
          <button type="button" class="btn-reject-tech mk-toolbar-discard-btn" data-action="mk-discard-draft" hidden title="Descartar rascunho pendente e voltar à última versão salva">Descartar rascunho</button>
        </div>
      </div>

      <div class="markers-workspace">
        <div class="markers-stage-card" data-role="mk-stage">
          <canvas class="mk-canvas" data-role="mk-canvas"></canvas>
          <div class="empty-blueprint-state mk-empty-state" data-role="mk-empty">
            <div class="empty-icon-box">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
            </div>
            <div class="pm-page-kicker" style="justify-content: center;"><span>PRANCHA DE VISTORIA</span></div>
            <div class="empty-blueprint-title">Nenhuma imagem ou PDF carregado</div>
            <p class="pm-page-subtitle" style="max-width: 440px;">
              Clique em <strong>+ Carregar Imagem / PDF</strong> para abrir uma planta (.png, .jpg, .webp ou .pdf) e inserir marcações numeradas.
            </p>
          </div>
        </div>

        <aside class="markers-sidebar">
          <section class="sidebar-panel-box">
            <h2 class="sidebar-panel-title">
              <span>Nova Marcação (Padrão)</span>
              <span class="rev-pill" data-role="mk-next-preview">FISSURA 1</span>
            </h2>
            <div class="mk-sidebar-field">
              <label for="mkDefaultLabelInput">Tipo / Categoria Base</label>
              <input id="mkDefaultLabelInput" type="text" class="param-input param-input--sans mk-sidebar-input" data-role="mk-default-label" value="FISSURA" placeholder="Ex.: FISSURA, TRINCA, UMIDADE..." />
            </div>
            <div class="mk-sidebar-field">
              <label>Cor ao Inserir (<span class="mk-hex-code" data-role="mk-default-color-hex">#EF4444</span>)</label>
              <div class="mk-palette-row">
                ${buildPaletteHtml('default')}
                <input type="color" class="mk-color-picker" data-role="mk-default-color" value="#ef4444" title="Escolher cor personalizada" />
              </div>
            </div>
            <div class="mk-preset-section">
              <span class="mk-preset-section__label">VISTORIA &amp; OBRA</span>
              <div class="preset-tags-wrap" data-role="mk-presets">
                ${PRESET_TAGS.map((p) => `<button type="button" class="preset-tag-btn" data-preset="${p.label}" data-preset-color="${p.color}" style="--tag-color:${p.tagColor}">${p.label}</button>`).join('')}
              </div>
            </div>
            <div class="mk-preset-section">
              <span class="mk-preset-section__label">REDE / TI</span>
              <div class="preset-tags-wrap" data-role="mk-presets-it">
                ${NETWORK_IT_PRESET_TAGS.map((p) => `<button type="button" class="preset-tag-btn" data-preset="${p.label}" data-preset-color="${p.color}" style="--tag-color:${p.tagColor}">${p.label}</button>`).join('')}
              </div>
            </div>
          </section>

          <section class="sidebar-panel-box" data-role="mk-selected-card">
            <h2 class="sidebar-panel-title"><span>Marcação Selecionada</span></h2>
            <div class="mk-selected-empty" data-role="mk-selected-empty">
              Clique em uma marcação no desenho para editar o rótulo, alterar cor/tipo, realinhar as pontas ou apagar (Delete).
            </div>
            <div class="mk-selected-form" data-role="mk-selected-form" hidden>
              <div class="mk-sidebar-field">
                <label>Rótulo / Texto</label>
                <input type="text" class="param-input param-input--sans mk-sidebar-input" data-field="label" placeholder="Texto da marcação..." />
              </div>
              <div class="mk-row-2">
                <div class="mk-sidebar-field">
                  <label>Tipo</label>
                  <select class="pm-filter-select mk-sidebar-select" data-field="kind">
                    <option value="pin">Marcador (Pin)</option>
                    <option value="line">Linha</option>
                    <option value="arrow">Seta</option>
                    <option value="callout">Chamada</option>
                  </select>
                </div>
                <div class="mk-sidebar-field">
                  <label>Cor</label>
                  <input type="color" class="mk-color-picker mk-color-picker--full" data-field="color" value="#ef4444" title="Escolher cor personalizada" />
                </div>
              </div>
              <div class="mk-palette-row" data-role="mk-selected-palette">
                ${buildPaletteHtml('selected')}
              </div>
              <div class="mk-sidebar-field">
                <label>Espessura (<span data-role="mk-width-val">2.5</span> px)</label>
                <input type="range" class="mk-range-input" min="1.5" max="8" step="0.5" value="2.5" data-field="strokeWidth" />
              </div>
              <div class="mk-selected-actions">
                <button type="button" class="btn-reject-tech mk-delete-sel-btn" data-action="mk-delete-selected">Apagar Marcação (Del)</button>
              </div>
            </div>
          </section>

          <section class="sidebar-panel-box mk-card--list">
            <h2 class="sidebar-panel-title">
              <span>Pontuações nesta Página</span>
              <span class="folders-count-badge" data-role="mk-list-count">0</span>
            </h2>
            <ul class="mk-list" data-role="mk-list"></ul>
          </section>
        </aside>
      </div>
    </div>
  `

  const obraSelect = root.querySelector<HTMLSelectElement>('[data-role="mk-obra-select"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-refresh"]')!
  const docSelect = root.querySelector<HTMLSelectElement>('[data-role="mk-doc-select"]')!
  const fileInput = root.querySelector<HTMLInputElement>('[data-role="mk-file-input"]')!
  const uploadBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-upload"]')!
  const saveBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-save"]')!
  const exportPngBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-export-png"]')!
  const exportPdfBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-export-pdf"]')!
  const deleteDocBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-delete-doc"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="mk-error"]')!
  const okEl = root.querySelector<HTMLDivElement>('[data-role="mk-ok"]')!
  const okTextEl = root.querySelector<HTMLSpanElement>('[data-role="mk-ok-text"]')!
  const toolBtns = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-tool]'))
  const pdfPagerEl = root.querySelector<HTMLDivElement>('[data-role="mk-pdf-pager"]')!
  const pagePrevBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-page-prev"]')!
  const pageNextBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-page-next"]')!
  const pageLabelEl = root.querySelector<HTMLSpanElement>('[data-role="mk-page-label"]')!
  const undoBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-undo"]')!
  const zoomOutBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-zoom-out"]')!
  const zoomFitBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-zoom-fit"]')!
  const zoomInBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-zoom-in"]')!
  const discardDraftBtn = root.querySelector<HTMLButtonElement>('[data-action="mk-discard-draft"]')!
  const dirtyBadgeEl = root.querySelector<HTMLSpanElement>('[data-role="mk-dirty-badge"]')!
  const stageEl = root.querySelector<HTMLDivElement>('[data-role="mk-stage"]')!
  const canvas = root.querySelector<HTMLCanvasElement>('[data-role="mk-canvas"]')!
  const emptyEl = root.querySelector<HTMLDivElement>('[data-role="mk-empty"]')!
  const defaultLabelInput = root.querySelector<HTMLInputElement>('[data-role="mk-default-label"]')!
  const nextPreviewEl = root.querySelector<HTMLSpanElement>('[data-role="mk-next-preview"]')!
  const defaultColorInput = root.querySelector<HTMLInputElement>('[data-role="mk-default-color"]')!
  const defaultColorHexEl = root.querySelector<HTMLElement>('[data-role="mk-default-color-hex"]')!
  const defaultSwatches = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-swatch-role="default"]'))
  const selectedSwatches = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-swatch-role="selected"]'))
  const colorFilterBtns = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-filter-color]'))
  const selectedEmptyEl = root.querySelector<HTMLDivElement>('[data-role="mk-selected-empty"]')!
  const selectedFormEl = root.querySelector<HTMLDivElement>('[data-role="mk-selected-form"]')!
  const selLabelInput = selectedFormEl.querySelector<HTMLInputElement>('[data-field="label"]')!
  const selKindSelect = selectedFormEl.querySelector<HTMLSelectElement>('[data-field="kind"]')!
  const selColorInput = selectedFormEl.querySelector<HTMLInputElement>('[data-field="color"]')!
  const selWidthInput = selectedFormEl.querySelector<HTMLInputElement>('[data-field="strokeWidth"]')!
  const selWidthVal = selectedFormEl.querySelector<HTMLSpanElement>('[data-role="mk-width-val"]')!
  const deleteSelBtn = selectedFormEl.querySelector<HTMLButtonElement>('[data-action="mk-delete-selected"]')!
  const listCountEl = root.querySelector<HTMLSpanElement>('[data-role="mk-list-count"]')!
  const listEl = root.querySelector<HTMLUListElement>('[data-role="mk-list"]')!

  let activeObraId: string | null = null
  let obras: readonly ObraItem[] = []
  let docs: PlanMarkupDocItem[] = []
  let activeDoc: PlanMarkupDocItem | null = null
  let localFileName = ''

  let baseSource: HTMLCanvasElement | HTMLImageElement | null = null
  let baseWidth = 0
  let baseHeight = 0
  let pdfDoc: PdfDocLike | null = null
  let currentPage = 1
  let totalPages = 1

  let allMarkups: PlanMarkupItem[] = []
  let undoStack: PlanMarkupItem[][] = []
  let selectedId: string | null = null
  let activeTool: EditorTool = 'select'
  let defaultColor = '#ef4444'
  let manualColorOverride = false
  let activeColorFilter = ''
  let isDirty = false
  let isSaving = false
  let autosaveTimer: number | null = null
  const AUTOSAVE_DEBOUNCE_MS = 800
  const LOCAL_DRAFT_PREFIX = 'ac-cad:markup-draft:'
  const OPEN_CTX_KEY = 'ac-cad:markup-open-ctx'

  type SaveUiStatus = 'idle' | 'dirty' | 'saving' | 'draft-local' | 'draft-synced' | 'saved' | 'error'

  const getLocalDraftKey = (docId: string, page: number): string =>
    `${LOCAL_DRAFT_PREFIX}${docId}:p${page}`

  const readLocalDraft = (docId: string, page: number): PlanMarkupDraftPayload | null => {
    try {
      const raw = window.localStorage.getItem(getLocalDraftKey(docId, page))
      if (!raw) return null
      const parsed = JSON.parse(raw) as PlanMarkupDraftPayload
      if (!parsed || !Array.isArray(parsed.markups) || typeof parsed.updatedAt !== 'string') {
        return null
      }
      return parsed
    } catch {
      return null
    }
  }

  const writeLocalDraft = (docId: string, page: number, items: readonly PlanMarkupItem[]): string => {
    const updatedAt = new Date().toISOString()
    try {
      const payload: PlanMarkupDraftPayload = {
        pageNumber: page,
        markups: items.map((m) => ({ ...m })),
        updatedAt
      }
      window.localStorage.setItem(getLocalDraftKey(docId, page), JSON.stringify(payload))
    } catch {
      // Ignora quota/storage indisponível
    }
    return updatedAt
  }

  const clearLocalDraft = (docId: string, page: number): void => {
    try {
      window.localStorage.removeItem(getLocalDraftKey(docId, page))
    } catch {
      // Ignora erro de storage
    }
  }

  const saveOpenContext = (obraId: string | null, docId: string | null, page: number): void => {
    try {
      if (!obraId || !docId) return
      window.localStorage.setItem(
        OPEN_CTX_KEY,
        JSON.stringify({ obraId, docId, page, updatedAt: new Date().toISOString() })
      )
    } catch {
      // Ignora erro de storage
    }
  }

  const readOpenContext = (obraId: string): { docId: string; page: number } | null => {
    try {
      const raw = window.localStorage.getItem(OPEN_CTX_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as { obraId?: string; docId?: string; page?: number }
      if (parsed.obraId === obraId && parsed.docId) {
        return { docId: parsed.docId, page: Math.max(1, Number(parsed.page) || 1) }
      }
      return null
    } catch {
      return null
    }
  }

  const renderObraSelector = (): void => {
    obraSelect.innerHTML =
      obras.length > 0
        ? obras
            .map(
              (o) =>
                `<option value="${escapeHtml(o.id)}"${o.id === activeObraId ? ' selected' : ''}>${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`
            )
            .join('')
        : '<option value="">Nenhuma obra vinculada</option>'
    if (activeObraId && obras.some((o) => o.id === activeObraId)) {
      obraSelect.value = activeObraId
    }
  }

  let lastOkMessage: string | null = null
  let lastSaveStatus: SaveUiStatus = 'idle'

  const syncDraftNoticeBar = (): void => {
    const showBar = Boolean(lastOkMessage) || lastSaveStatus !== 'idle'
    okEl.hidden = !showBar
    if (!showBar) return
    if (lastOkMessage) {
      okTextEl.textContent = lastOkMessage
    } else if (lastSaveStatus === 'saved') {
      okTextEl.textContent = `Planta sincronizada (${getPageMarkups().length} marcação(ões) nesta página).`
    } else if (lastSaveStatus === 'saving') {
      okTextEl.textContent = 'Consolidando marcações no servidor...'
    } else {
      okTextEl.textContent = `Rascunho em andamento ativo (${getPageMarkups().length} marcação(ões)). Clique em "Salvar no Servidor" para consolidar.`
    }
  }

  const setSaveStatusBadge = (status: SaveUiStatus, detail?: string): void => {
    lastSaveStatus = status
    const badgeVariant =
      status === 'saving'
        ? 'status-badge--info'
        : status === 'saved'
          ? 'status-badge--active'
          : status === 'error'
            ? 'status-badge--danger'
            : 'status-badge--paused'
    dirtyBadgeEl.className = `status-badge ${badgeVariant}`
    if (status === 'idle') {
      dirtyBadgeEl.hidden = true
      dirtyBadgeEl.textContent = ''
      discardDraftBtn.hidden = true
      syncDraftNoticeBar()
      return
    }
    dirtyBadgeEl.hidden = false
    discardDraftBtn.hidden =
      isReadOnly() || !activeDoc || status === 'saved' || status === 'saving'
    if (status === 'saving') {
      dirtyBadgeEl.textContent = (detail || 'Salvando...').toUpperCase()
    } else if (status === 'saved') {
      dirtyBadgeEl.textContent = (detail || 'Sincronizado').toUpperCase()
    } else if (status === 'draft-local') {
      dirtyBadgeEl.textContent = (detail || 'Rascunho salvo localmente').toUpperCase()
    } else if (status === 'draft-synced') {
      dirtyBadgeEl.textContent = (detail || 'Alterações pendentes').toUpperCase()
    } else if (status === 'error') {
      dirtyBadgeEl.textContent = (detail || 'Erro ao salvar').toUpperCase()
    } else {
      dirtyBadgeEl.textContent = 'ALTERAÇÕES PENDENTES'
    }
    syncDraftNoticeBar()
  }

  const cancelAutosaveTimer = (): void => {
    if (autosaveTimer !== null) {
      window.clearTimeout(autosaveTimer)
      autosaveTimer = null
    }
  }

  // Câmera (em pixels CSS do viewport)
  let zoom = 1
  let panX = 0
  let panY = 0
  let drag: DragState | null = null
  let resizeObserver: ResizeObserver | null = null

  const isReadOnly = (): boolean => getEffectiveRole(activeObraId) === 'leitor'

  const setError = (msg: string | null): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
  }

  const setOk = (msg: string | null): void => {
    lastOkMessage = msg
    if (msg) errorEl.hidden = true
    syncDraftNoticeBar()
  }

  const getPageMarkups = (): PlanMarkupItem[] =>
    allMarkups.filter((m) => m.pageNumber === currentPage)

  const getVisiblePageMarkups = (): PlanMarkupItem[] => {
    const items = getPageMarkups()
    if (!activeColorFilter) return items
    const target = activeColorFilter.toLowerCase()
    return items.filter((m) => (m.color || '#ef4444').toLowerCase() === target)
  }

  const setDefaultColor = (hex: string, isManual: boolean): void => {
    defaultColor = hex
    if (isManual) manualColorOverride = true
    defaultColorInput.value = hex
    defaultColorHexEl.textContent = hex.toUpperCase()
    for (const sw of defaultSwatches) {
      sw.classList.toggle('is-active', sw.dataset.color?.toLowerCase() === hex.toLowerCase())
    }
  }

  const pushUndoSnapshot = (): void => {
    undoStack.push(allMarkups.map((m) => ({ ...m })))
    if (undoStack.length > 40) undoStack.shift()
    undoBtn.disabled = undoStack.length === 0 || isReadOnly()
  }

  const syncDraftNow = async (): Promise<void> => {
    cancelAutosaveTimer()
    if (!isDirty || isReadOnly()) return
    const targetPage = currentPage
    const pageItems = allMarkups.filter((m) => m.pageNumber === targetPage)
    const docId = activeDoc?.id ?? 'local'
    writeLocalDraft(docId, targetPage, pageItems)
    if (!activeDoc) {
      setSaveStatusBadge('draft-local')
      return
    }
    try {
      await saveDocPageDraft(activeDoc.id, targetPage, pageItems)
      if (isDirty && activeDoc?.id === docId) {
        setSaveStatusBadge('draft-synced')
      }
    } catch {
      if (isDirty) {
        setSaveStatusBadge('draft-local')
      }
    }
  }

  const persistActivePage = async (): Promise<boolean> => {
    cancelAutosaveTimer()
    if (!activeDoc || isReadOnly() || isSaving) return false

    const docId = activeDoc.id
    const targetPage = currentPage
    const pageItems = allMarkups.filter((m) => m.pageNumber === targetPage)
    const selectedIndex = selectedId ? pageItems.findIndex((m) => m.id === selectedId) : -1

    isSaving = true
    saveBtn.disabled = true
    setSaveStatusBadge('saving', 'Salvando...')
    setError(null)

    try {
      const { markups: saved, updatedAt } = await saveDocPageMarkups(docId, targetPage, pageItems)
      clearLocalDraft(docId, targetPage)
      if (activeDoc?.id === docId) {
        allMarkups = [
          ...allMarkups.filter((m) => m.pageNumber !== targetPage),
          ...saved
        ]
        if (selectedIndex >= 0 && selectedIndex < saved.length) {
          selectedId = saved[selectedIndex].id
        } else if (selectedId && !saved.some((m) => m.id === selectedId)) {
          selectedId = null
        }
        activeDoc = { ...activeDoc, updatedAt, markupsCount: allMarkups.length }
        docs = docs.map((d) =>
          d.id === docId ? { ...d, updatedAt, markupsCount: allMarkups.length } : d
        )
        renderDocSelect()
        isDirty = false
        setSaveStatusBadge('saved', 'Sincronizado')
        renderSidebarSelectionAndList()
        renderCanvas()
        const msg = `${saved.length} marcação(ões) consolidada(s) no servidor (Pág. ${targetPage}).`
        setOk(msg)
        options.onStatusMessage?.(msg)
      }
      return true
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Falha ao salvar marcações no servidor.'
      setSaveStatusBadge('error', 'Erro ao salvar (rascunho local mantido)')
      setError(errMsg)
      return false
    } finally {
      isSaving = false
      saveBtn.disabled = !activeDoc || !isDirty || isReadOnly()
    }
  }

  const markDirty = (dirty: boolean): void => {
    isDirty = dirty
    saveBtn.disabled = !activeDoc || !dirty || isReadOnly() || isSaving
    if (!dirty) {
      cancelAutosaveTimer()
      if (!isSaving) setSaveStatusBadge(activeDoc ? 'saved' : 'idle', 'Sincronizado')
      return
    }
    setSaveStatusBadge('dirty')
    if (!isReadOnly()) {
      cancelAutosaveTimer()
      autosaveTimer = window.setTimeout(() => {
        autosaveTimer = null
        void syncDraftNow()
      }, AUTOSAVE_DEBOUNCE_MS)
    }
  }

  const recoverDraftForCurrentPage = async (doc: PlanMarkupDocItem): Promise<void> => {
    if (isReadOnly()) return
    const localDraft = readLocalDraft(doc.id, currentPage)
    const serverDraft = await getDocPageDraft(doc.id, currentPage).catch(() => null)

    const consolidatedMs = Date.parse(doc.updatedAt || '') || 0
    const localMs = localDraft ? Date.parse(localDraft.updatedAt || '') || 0 : 0
    const serverMs = serverDraft ? Date.parse(serverDraft.updatedAt || '') || 0 : 0

    let chosen: PlanMarkupDraftPayload | null = null
    let sourceLabel: 'local' | 'server' = 'local'
    if (localDraft && localMs > consolidatedMs && localMs >= serverMs) {
      chosen = localDraft
      sourceLabel = 'local'
    } else if (serverDraft && serverMs > consolidatedMs) {
      chosen = serverDraft
      sourceLabel = 'server'
    }

    if (chosen) {
      const normalized = chosen.markups.map((m) => ({
        ...m,
        id: m.id || uid(),
        pageNumber: currentPage
      }))
      allMarkups = [
        ...allMarkups.filter((m) => m.pageNumber !== currentPage),
        ...normalized
      ]
      isDirty = true
      saveBtn.disabled = false
      setSaveStatusBadge(
        sourceLabel === 'local' ? 'draft-local' : 'draft-synced',
        sourceLabel === 'local'
          ? 'Rascunho salvo localmente'
          : 'Alterações pendentes (rascunho recuperado)'
      )
      setOk(
        `Rascunho em andamento recuperado (${normalized.length} marcação(ões)). Clique em "Salvar no Servidor" para consolidar.`
      )
      renderSidebarSelectionAndList()
      renderCanvas()
    } else {
      isDirty = false
      saveBtn.disabled = true
      setSaveStatusBadge('saved', 'Sincronizado')
    }
  }

  const syncPermissionsUi = (): void => {
    const ro = isReadOnly()
    uploadBtn.hidden = ro
    saveBtn.hidden = ro
    deleteDocBtn.hidden = ro || !activeDoc
    deleteSelBtn.hidden = ro
    undoBtn.disabled = ro || undoStack.length === 0
    for (const btn of toolBtns) {
      const t = btn.dataset.tool as EditorTool
      if (t !== 'select' && t !== 'pan') {
        btn.disabled = ro
      }
    }
    if (ro && activeTool !== 'select' && activeTool !== 'pan') {
      setTool('select')
    }
  }

  const setTool = (tool: EditorTool): void => {
    activeTool = tool
    for (const btn of toolBtns) {
      btn.classList.toggle('is-active', btn.dataset.tool === tool)
    }
    if (tool !== 'select' && tool !== 'pan' && !manualColorOverride) {
      setDefaultColor(DEFAULT_COLOR_BY_KIND[tool], false)
    }
    canvas.style.cursor =
      tool === 'pan' ? 'grab' : tool === 'select' ? 'default' : 'crosshair'
  }

  const fitToScreen = (): void => {
    if (!baseSource || baseWidth <= 0 || baseHeight <= 0) return
    const w = Math.max(stageEl.clientWidth, 100)
    const h = Math.max(stageEl.clientHeight, 100)
    const pad = 28
    zoom = Math.min((w - pad * 2) / baseWidth, (h - pad * 2) / baseHeight)
    zoom = Math.max(0.05, Math.min(8, zoom))
    panX = (w - baseWidth * zoom) / 2
    panY = (h - baseHeight * zoom) / 2
    renderCanvas()
  }

  const clientToNorm = (clientX: number, clientY: number): { x: number; y: number } | null => {
    if (baseWidth <= 0 || baseHeight <= 0) return null
    const rect = canvas.getBoundingClientRect()
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    const px = (sx - panX) / zoom
    const py = (sy - panY) / zoom
    return {
      x: clamp01(px / baseWidth),
      y: clamp01(py / baseHeight)
    }
  }

  const renderCanvas = (): void => {
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cssW = Math.max(stageEl.clientWidth, 1)
    const cssH = Math.max(stageEl.clientHeight, 1)
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr)
      canvas.height = Math.round(cssH * dpr)
    }

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#050c18'
    ctx.fillRect(0, 0, cssW, cssH)

    if (!baseSource || baseWidth <= 0 || baseHeight <= 0) {
      ctx.restore()
      return
    }

    ctx.save()
    ctx.translate(panX, panY)
    ctx.scale(zoom, zoom)

    // Sombra e folha da planta
    ctx.save()
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)'
    ctx.shadowBlur = 24
    ctx.shadowOffsetY = 8
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, baseWidth, baseHeight)
    ctx.restore()
    ctx.drawImage(baseSource, 0, 0, baseWidth, baseHeight)

    // Desenha todas as marcações visíveis (com filtro de cor opcional) em coordenadas normalizadas (0..1)
    const pageItems = getVisiblePageMarkups()
    const invZoom = 1 / Math.max(zoom, 0.25)
    pageItems.forEach((item, idx) => {
      drawMarkupOnContext(
        ctx,
        item,
        baseWidth,
        baseHeight,
        invZoom,
        item.id === selectedId,
        idx + 1
      )
    })

    ctx.restore()
    ctx.restore()
  }

  const updateNextLabelPreview = (): void => {
    const next = buildNextSequentialLabel(defaultLabelInput.value, allMarkups)
    nextPreviewEl.textContent = next
  }

  const renderSidebarSelectionAndList = (): void => {
    updateNextLabelPreview()
    syncDraftNoticeBar()
    const allPageItems = getPageMarkups()
    const pageItems = getVisiblePageMarkups()
    listCountEl.textContent = activeColorFilter
      ? `${pageItems.length}/${allPageItems.length}`
      : String(allPageItems.length)

    const ro = isReadOnly()
    if (pageItems.length === 0) {
      listEl.innerHTML = `<li class="mk-list-empty">Nenhuma pontuação nesta página ainda.</li>`
    } else {
      listEl.innerHTML = pageItems
        .map((m, idx) => {
          const kindLabel =
            m.kind === 'pin'
              ? 'Pin'
              : m.kind === 'line'
                ? 'Linha'
                : m.kind === 'arrow'
                  ? 'Seta'
                  : 'Chamada'
          return `
            <li class="marker-list-row ${m.id === selectedId ? 'is-selected' : ''}" data-select-markup="${escapeHtml(m.id)}">
              <span class="mk-list-dot" style="background:${escapeHtml(m.color)}">${idx + 1}</span>
              <div class="mk-list-meta">
                <strong>${escapeHtml(m.label || '(Sem rótulo)')}</strong>
                <span>${kindLabel} · (${Math.round(m.x1 * 100)}%, ${Math.round(m.y1 * 100)}%)</span>
              </div>
              ${
                ro
                  ? ''
                  : `<button type="button" class="mk-list-del" data-quick-delete="${escapeHtml(m.id)}" title="Apagar marcação" aria-label="Apagar marcação">✕</button>`
              }
            </li>
          `
        })
        .join('')
    }

    const sel = pageItems.find((m) => m.id === selectedId) ?? null
    if (!sel) {
      selectedEmptyEl.hidden = false
      selectedFormEl.hidden = true
      return
    }
    selectedEmptyEl.hidden = true
    selectedFormEl.hidden = false
    selLabelInput.value = sel.label
    selKindSelect.value = sel.kind
    selColorInput.value = sel.color
    for (const sw of selectedSwatches) {
      sw.classList.toggle('is-active', sw.dataset.color?.toLowerCase() === sel.color.toLowerCase())
    }
    selWidthInput.value = String(sel.strokeWidth)
    selWidthVal.textContent = String(sel.strokeWidth)
    selLabelInput.disabled = ro
    selKindSelect.disabled = ro
    selColorInput.disabled = ro
    selWidthInput.disabled = ro
  }

  const hitTestMarkup = (clientX: number, clientY: number): { item: PlanMarkupItem; hit: 'p1' | 'p2' | 'body' } | null => {
    if (!baseSource || baseWidth <= 0 || baseHeight <= 0) return null
    const rect = canvas.getBoundingClientRect()
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    const pageItems = getPageMarkups()

    // Prioriza alças P1/P2 da marcação já selecionada
    if (selectedId) {
      const sel = pageItems.find((m) => m.id === selectedId)
      if (sel) {
        const p1x = panX + sel.x1 * baseWidth * zoom
        const p1y = panY + sel.y1 * baseHeight * zoom
        if (Math.hypot(sx - p1x, sy - p1y) <= 12) return { item: sel, hit: 'p1' }
        if (sel.kind !== 'pin') {
          const p2x = panX + (sel.x2 ?? sel.x1) * baseWidth * zoom
          const p2y = panY + (sel.y2 ?? sel.y1) * baseHeight * zoom
          if (Math.hypot(sx - p2x, sy - p2y) <= 12) return { item: sel, hit: 'p2' }
        }
      }
    }

    for (let i = pageItems.length - 1; i >= 0; i -= 1) {
      const m = pageItems[i]
      const x1 = panX + m.x1 * baseWidth * zoom
      const y1 = panY + m.y1 * baseHeight * zoom
      if (m.kind === 'pin') {
        if (Math.hypot(sx - x1, sy - y1) <= 15) return { item: m, hit: 'body' }
      } else {
        const x2 = panX + (m.x2 ?? m.x1) * baseWidth * zoom
        const y2 = panY + (m.y2 ?? m.y1) * baseHeight * zoom
        if (Math.hypot(sx - x1, sy - y1) <= 11) return { item: m, hit: 'p1' }
        if (Math.hypot(sx - x2, sy - y2) <= 11) return { item: m, hit: 'p2' }
        if (distToSegment(sx, sy, x1, y1, x2, y2) <= 10) return { item: m, hit: 'body' }
      }
    }
    return null
  }

  const deleteSelectedMarkup = (): void => {
    if (!selectedId || isReadOnly()) return
    pushUndoSnapshot()
    allMarkups = allMarkups.filter((m) => m.id !== selectedId)
    selectedId = null
    markDirty(true)
    renderSidebarSelectionAndList()
    renderCanvas()
  }

  const undoLastChange = (): void => {
    if (undoStack.length === 0 || isReadOnly()) return
    const prev = undoStack.pop()!
    allMarkups = prev
    if (selectedId && !allMarkups.some((m) => m.id === selectedId)) {
      selectedId = null
    }
    undoBtn.disabled = undoStack.length === 0
    markDirty(true)
    renderSidebarSelectionAndList()
    renderCanvas()
  }

  const computeSafePdfScale = (baseW: number, baseH: number): number => {
    const isCompactDevice =
      window.matchMedia('(max-width: 1023px)').matches || (navigator.maxTouchPoints ?? 0) > 0
    const targetScale = isCompactDevice ? 1.75 : 2.0
    const maxDim = isCompactDevice ? 2400 : 4096
    const maxPixels = isCompactDevice ? 5_000_000 : 16_000_000

    const safeW = Math.max(1, baseW)
    const safeH = Math.max(1, baseH)
    const dimCapScale = Math.min(maxDim / safeW, maxDim / safeH)
    const areaCapScale = Math.sqrt(maxPixels / (safeW * safeH))
    return Math.max(0.25, Math.min(targetScale, dimCapScale, areaCapScale))
  }

  const renderPdfPage = async (pageNum: number): Promise<void> => {
    if (!pdfDoc) return
    const fileLabel = localFileName || activeDoc?.fileName || 'documento.pdf'
    try {
      currentPage = Math.max(1, Math.min(totalPages, pageNum))
      const page = await pdfDoc.getPage(currentPage)
      const baseViewport = page.getViewport({ scale: 1.0 })
      if (
        !Number.isFinite(baseViewport.width) ||
        !Number.isFinite(baseViewport.height) ||
        baseViewport.width <= 0 ||
        baseViewport.height <= 0
      ) {
        throw new Error(`Dimensões inválidas na página ${currentPage} do PDF.`)
      }

      const safeScale = computeSafePdfScale(baseViewport.width, baseViewport.height)
      const viewport = page.getViewport({ scale: safeScale })
      const targetW = Math.max(1, Math.round(viewport.width))
      const targetH = Math.max(1, Math.round(viewport.height))

      const offscreen = document.createElement('canvas')
      offscreen.width = targetW
      offscreen.height = targetH
      const ctx = offscreen.getContext('2d')
      if (!ctx) {
        throw new Error('Não foi possível inicializar o contexto 2D do canvas para renderizar o PDF.')
      }

      // Fundo branco explícito para PDFs técnicos com fundo transparente
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, targetW, targetH)

      await page.render({ canvasContext: ctx, canvas: offscreen, viewport }).promise

      baseSource = offscreen
      baseWidth = targetW
      baseHeight = targetH
      pdfPagerEl.hidden = totalPages <= 1
      pageLabelEl.textContent = `Pág. ${currentPage} / ${totalPages}`
      pagePrevBtn.disabled = currentPage <= 1
      pageNextBtn.disabled = currentPage >= totalPages
      selectedId = null
      emptyEl.hidden = true
      exportPngBtn.disabled = false
      exportPdfBtn.disabled = false
      fitToScreen()
      window.requestAnimationFrame(() => {
        if (baseSource === offscreen) {
          fitToScreen()
        }
      })
      renderSidebarSelectionAndList()
    } catch (err) {
      const info = classifyPdfError(err, fileLabel)
      const msg = `${info.title}: ${info.message}`
      setError(msg)
      throw new Error(msg)
    }
  }

  const loadFileIntoCanvas = async (file: File): Promise<number> => {
    if (pdfDoc) {
      if (typeof pdfDoc.destroy === 'function') {
        await pdfDoc.destroy().catch(() => {})
      }
      pdfDoc = null
    }
    localFileName = file.name
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')

    if (isPdf) {
      try {
        const ab = await file.arrayBuffer()
        if (ab.byteLength === 0) {
          throw new Error(`O arquivo PDF "${file.name}" está vazio (0 bytes).`)
        }
        const pdfjs = await loadPdfJsLazy()
        const task = pdfjs.getDocument({ data: new Uint8Array(ab) })
        pdfDoc = (await task.promise) as unknown as PdfDocLike
        totalPages = Math.max(1, pdfDoc.numPages)
        currentPage = 1
        await renderPdfPage(1)
        return totalPages
      } catch (err) {
        if (pdfDoc && typeof pdfDoc.destroy === 'function') {
          await pdfDoc.destroy().catch(() => {})
          pdfDoc = null
        }
        const info = classifyPdfError(err, file.name)
        const msg = err instanceof Error && err.message.startsWith(info.title)
          ? err.message
          : `${info.title}: ${info.message}`
        setError(msg)
        throw new Error(msg)
      }
    }

    const url = URL.createObjectURL(file)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image()
        el.onload = () => resolve(el)
        el.onerror = () => reject(new Error('Não foi possível decodificar a imagem selecionada.'))
        el.src = url
      })
      baseSource = img
      baseWidth = img.naturalWidth || img.width
      baseHeight = img.naturalHeight || img.height
      totalPages = 1
      currentPage = 1
      pdfPagerEl.hidden = true
      emptyEl.hidden = true
      exportPngBtn.disabled = false
      exportPdfBtn.disabled = false
      fitToScreen()
      renderSidebarSelectionAndList()
      return 1
    } finally {
      URL.revokeObjectURL(url)
    }
  }

  const openServerDoc = async (doc: PlanMarkupDocItem, initialPage = 1): Promise<void> => {
    setError(null)
    setOk(null)
    cancelAutosaveTimer()
    activeDoc = doc
    undoStack = []
    selectedId = null
    syncPermissionsUi()
    try {
      const [file, markups] = await Promise.all([
        downloadMarkupDocFile(doc.id, doc.fileName),
        listDocMarkups(doc.id)
      ])
      allMarkups = markups
      await loadFileIntoCanvas(file)
      if (pdfDoc && initialPage > 1 && initialPage <= totalPages) {
        await renderPdfPage(initialPage)
      }
      saveOpenContext(activeObraId, doc.id, currentPage)
      await recoverDraftForCurrentPage(doc)
      renderSidebarSelectionAndList()
      renderCanvas()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao abrir planta de marcação.')
    }
  }

  const renderDocSelect = (): void => {
    if (docs.length === 0) {
      docSelect.innerHTML = `<option value="">Nenhuma planta salva nesta obra</option>`
      return
    }
    docSelect.innerHTML = docs
      .map(
        (d) =>
          `<option value="${escapeHtml(d.id)}" ${activeDoc?.id === d.id ? 'selected' : ''}>${escapeHtml(d.title)} (${d.markupsCount} marcaç${d.markupsCount === 1 ? 'ão' : 'ões'})</option>`
      )
      .join('')
  }

  const buildCompositeCanvas = (): HTMLCanvasElement | null => {
    if (!baseSource || baseWidth <= 0 || baseHeight <= 0) return null
    const out = document.createElement('canvas')
    out.width = baseWidth
    out.height = baseHeight
    const ctx = out.getContext('2d')
    if (!ctx) return null
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, baseWidth, baseHeight)
    ctx.drawImage(baseSource, 0, 0, baseWidth, baseHeight)

    // Escala proporcional discreta para que os rótulos não fiquem grandes em plantas de alta resolução
    const scaleRatio = Math.max(0.7, Math.min(baseWidth, baseHeight) / 1650)
    const pageItems = getPageMarkups()
    pageItems.forEach((item, idx) => {
      drawMarkupOnContext(ctx, item, baseWidth, baseHeight, scaleRatio, false, idx + 1)
    })
    return out
  }

  /**
   * Gera um arquivo PDF 1.4 válido diretamente no cliente contendo a imagem JPEG
   * em alta qualidade com a proporção exata da planta e todas as marcações aplicadas.
   */
  const buildPdfBlobFromCanvas = (sourceCanvas: HTMLCanvasElement): Blob => {
    const jpegDataUrl = sourceCanvas.toDataURL('image/jpeg', 0.92)
    const base64 = jpegDataUrl.split(',')[1] ?? ''
    const binary = window.atob(base64)
    const jpegBytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      jpegBytes[i] = binary.charCodeAt(i)
    }

    const imgW = sourceCanvas.width
    const imgH = sourceCanvas.height
    // Ajusta página em pontos (72pt = 1in) preservando a proporção exata (A4/A3 proporcional)
    const maxPt = 841.89
    const ratio = imgW / Math.max(imgH, 1)
    const pageW = ratio >= 1 ? maxPt : maxPt * ratio
    const pageH = ratio >= 1 ? maxPt / ratio : maxPt

    const encoder = new TextEncoder()
    const chunks: Uint8Array[] = []
    const offsets: number[] = [0]
    let totalLen = 0

    const pushBytes = (arr: Uint8Array): void => {
      chunks.push(arr)
      totalLen += arr.byteLength
    }
    const pushStr = (s: string): void => pushBytes(encoder.encode(s))
    const beginObj = (id: number): void => {
      offsets[id] = totalLen
      pushStr(`${id} 0 obj\n`)
    }

    pushStr('%PDF-1.4\n%\xFF\xFF\xFF\xFF\n')

    beginObj(1)
    pushStr('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')

    beginObj(2)
    pushStr('<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n')

    beginObj(3)
    pushStr(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW.toFixed(2)} ${pageH.toFixed(2)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>\nendobj\n`
    )

    beginObj(4)
    pushStr(
      `<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.byteLength} >>\nstream\n`
    )
    pushBytes(jpegBytes)
    pushStr('\nendstream\nendobj\n')

    const contentStream = `q\n${pageW.toFixed(2)} 0 0 ${pageH.toFixed(2)} 0 0 cm\n/Im0 Do\nQ\n`
    const contentBytes = encoder.encode(contentStream)
    beginObj(5)
    pushStr(`<< /Length ${contentBytes.byteLength} >>\nstream\n`)
    pushBytes(contentBytes)
    pushStr('endstream\nendobj\n')

    const xrefOffset = totalLen
    pushStr('xref\n0 6\n0000000000 65535 f \n')
    for (let i = 1; i <= 5; i += 1) {
      pushStr(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`)
    }
    pushStr(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`)

    const merged = new Uint8Array(totalLen)
    let pos = 0
    for (const c of chunks) {
      merged.set(c, pos)
      pos += c.byteLength
    }
    return new Blob([merged], { type: 'application/pdf' })
  }

  // ── Eventos do Canvas ──────────────────────────────────────────────────────

  canvas.addEventListener('wheel', (e) => {
    if (!baseSource) return
    e.preventDefault()
    const rect = canvas.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top
    const prevZoom = zoom
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
    zoom = Math.max(0.08, Math.min(12, zoom * factor))
    panX = mx - ((mx - panX) / prevZoom) * zoom
    panY = my - ((my - panY) / prevZoom) * zoom
    renderCanvas()
  }, { passive: false })

  canvas.addEventListener('pointerdown', (e) => {
    if (!baseSource) return
    if (e.button === 1 || activeTool === 'pan') {
      e.preventDefault()
      canvas.setPointerCapture(e.pointerId)
      drag = { kind: 'pan', startX: e.clientX, startY: e.clientY, origPanX: panX, origPanY: panY }
      canvas.style.cursor = 'grabbing'
      return
    }
    if (e.button !== 0) return

    const norm = clientToNorm(e.clientX, e.clientY)
    if (!norm) return

    if (activeTool === 'select') {
      const hit = hitTestMarkup(e.clientX, e.clientY)
      if (!hit) {
        selectedId = null
        renderSidebarSelectionAndList()
        renderCanvas()
        return
      }
      selectedId = hit.item.id
      renderSidebarSelectionAndList()
      renderCanvas()
      if (isReadOnly()) return

      pushUndoSnapshot()
      canvas.setPointerCapture(e.pointerId)
      if (hit.hit === 'p1' || hit.hit === 'p2') {
        drag = { kind: 'handle', itemId: hit.item.id, end: hit.hit }
      } else {
        drag = {
          kind: 'move',
          itemId: hit.item.id,
          startNormX: norm.x,
          startNormY: norm.y,
          origX1: hit.item.x1,
          origY1: hit.item.y1,
          origX2: hit.item.x2,
          origY2: hit.item.y2
        }
      }
      return
    }

    // Modo Inserir (pin | line | arrow | callout) com numeração sequencial por categoria
    if (isReadOnly()) return
    pushUndoSnapshot()
    const label = buildNextSequentialLabel(defaultLabelInput.value, allMarkups)
    const newItem: PlanMarkupItem = {
      id: uid(),
      pageNumber: currentPage,
      kind: activeTool,
      label,
      color: defaultColor,
      x1: norm.x,
      y1: norm.y,
      x2: activeTool === 'pin' ? null : norm.x,
      y2: activeTool === 'pin' ? null : norm.y,
      strokeWidth: 2.5
    }
    allMarkups.push(newItem)
    selectedId = newItem.id
    markDirty(true)
    renderSidebarSelectionAndList()
    renderCanvas()

    if (activeTool !== 'pin') {
      canvas.setPointerCapture(e.pointerId)
      drag = { kind: 'draw', itemId: newItem.id }
    }
  })

  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return
    if (drag.kind === 'pan') {
      panX = drag.origPanX + (e.clientX - drag.startX)
      panY = drag.origPanY + (e.clientY - drag.startY)
      renderCanvas()
      return
    }

    const activeDrag = drag
    const norm = clientToNorm(e.clientX, e.clientY)
    if (!norm) return
    const item = allMarkups.find((m) => m.id === activeDrag.itemId)
    if (!item) return

    if (activeDrag.kind === 'draw') {
      item.x2 = norm.x
      item.y2 = norm.y
    } else if (activeDrag.kind === 'handle') {
      if (activeDrag.end === 'p1') {
        item.x1 = norm.x
        item.y1 = norm.y
      } else {
        item.x2 = norm.x
        item.y2 = norm.y
      }
    } else if (activeDrag.kind === 'move') {
      const dx = norm.x - activeDrag.startNormX
      const dy = norm.y - activeDrag.startNormY
      item.x1 = clamp01(activeDrag.origX1 + dx)
      item.y1 = clamp01(activeDrag.origY1 + dy)
      if (activeDrag.origX2 !== null && activeDrag.origY2 !== null) {
        item.x2 = clamp01(activeDrag.origX2 + dx)
        item.y2 = clamp01(activeDrag.origY2 + dy)
      }
    }

    markDirty(true)
    renderCanvas()
  })

  const finishDrag = (): void => {
    const activeDrag = drag
    if (!activeDrag) return
    if (activeDrag.kind === 'draw') {
      const item = allMarkups.find((m) => m.id === activeDrag.itemId)
      if (item && item.x2 !== null && item.y2 !== null) {
        const dist = Math.hypot(item.x2 - item.x1, item.y2 - item.y1)
        if (dist < 0.008) {
          // Clique rápido sem arrastar: cria segmento padrão visível
          item.x2 = clamp01(item.x1 + 0.07)
          item.y2 = clamp01(item.y1 - 0.04)
        }
      }
    }
    drag = null
    setTool(activeTool)
    renderSidebarSelectionAndList()
    renderCanvas()
  }

  canvas.addEventListener('pointerup', finishDrag)
  canvas.addEventListener('pointercancel', finishDrag)

  // ── Controles de UI ────────────────────────────────────────────────────────

  for (const btn of toolBtns) {
    btn.addEventListener('click', () => {
      setTool(btn.dataset.tool as EditorTool)
    })
  }

  const presetChipButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-preset]'))

  const syncActivePresetChip = (): void => {
    const cur = defaultLabelInput.value.trim().toUpperCase()
    for (const chip of presetChipButtons) {
      chip.classList.toggle('is-active', (chip.dataset.preset ?? '').toUpperCase() === cur)
    }
  }

  defaultLabelInput.addEventListener('input', () => {
    syncActivePresetChip()
    updateNextLabelPreview()
  })
  syncActivePresetChip()

  presetChipButtons.forEach((chip) => {
    chip.addEventListener('click', () => {
      const val = chip.dataset.preset ?? ''
      const presetColor = chip.dataset.presetColor
      defaultLabelInput.value = val
      syncActivePresetChip()
      updateNextLabelPreview()
      if (presetColor) {
        manualColorOverride = false
        setDefaultColor(presetColor, false)
      }
      if (selectedId && !isReadOnly()) {
        const sel = allMarkups.find((m) => m.id === selectedId)
        if (sel) {
          pushUndoSnapshot()
          const otherMarkups = allMarkups.filter((m) => m.id !== sel.id)
          const nextLabel = buildNextSequentialLabel(val, otherMarkups)
          sel.label = nextLabel
          selLabelInput.value = nextLabel
          if (presetColor) {
            sel.color = presetColor
            selColorInput.value = presetColor
          }
          markDirty(true)
          renderSidebarSelectionAndList()
          renderCanvas()
        }
      }
    })
  })

  for (const sw of defaultSwatches) {
    sw.addEventListener('click', () => {
      const hex = sw.dataset.color
      if (hex) setDefaultColor(hex, true)
    })
  }

  defaultColorInput.addEventListener('input', () => {
    setDefaultColor(defaultColorInput.value, true)
  })

  for (const sw of selectedSwatches) {
    sw.addEventListener('click', () => {
      if (!selectedId || isReadOnly()) return
      const hex = sw.dataset.color
      if (!hex) return
      const sel = allMarkups.find((m) => m.id === selectedId)
      if (!sel) return
      pushUndoSnapshot()
      sel.color = hex
      selColorInput.value = hex
      markDirty(true)
      renderSidebarSelectionAndList()
      renderCanvas()
    })
  }

  for (const btn of colorFilterBtns) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.filterColor ?? ''
      activeColorFilter = activeColorFilter === next && next !== '' ? '' : next
      for (const b of colorFilterBtns) {
        b.classList.toggle('is-active', (b.dataset.filterColor ?? '') === activeColorFilter)
      }
      renderSidebarSelectionAndList()
      renderCanvas()
    })
  }

  setDefaultColor('#ef4444', false)

  selLabelInput.addEventListener('input', () => {
    if (!selectedId || isReadOnly()) return
    const sel = allMarkups.find((m) => m.id === selectedId)
    if (!sel) return
    sel.label = selLabelInput.value
    markDirty(true)
    renderCanvas()
    const itemTitle = listEl.querySelector<HTMLElement>(
      `[data-select-markup="${CSS.escape(selectedId)}"] strong`
    )
    if (itemTitle) itemTitle.textContent = sel.label || '(Sem rótulo)'
    updateNextLabelPreview()
  })

  selKindSelect.addEventListener('change', () => {
    if (!selectedId || isReadOnly()) return
    const sel = allMarkups.find((m) => m.id === selectedId)
    if (!sel) return
    pushUndoSnapshot()
    const nextKind = selKindSelect.value as PlanMarkupKind
    sel.kind = nextKind
    if (nextKind === 'pin') {
      sel.x2 = null
      sel.y2 = null
    } else if (sel.x2 === null || sel.y2 === null) {
      sel.x2 = clamp01(sel.x1 + 0.07)
      sel.y2 = clamp01(sel.y1 - 0.04)
    }
    markDirty(true)
    renderSidebarSelectionAndList()
    renderCanvas()
  })

  selColorInput.addEventListener('input', () => {
    if (!selectedId || isReadOnly()) return
    const sel = allMarkups.find((m) => m.id === selectedId)
    if (!sel) return
    sel.color = selColorInput.value
    markDirty(true)
    renderSidebarSelectionAndList()
    renderCanvas()
  })

  selWidthInput.addEventListener('input', () => {
    if (!selectedId || isReadOnly()) return
    const sel = allMarkups.find((m) => m.id === selectedId)
    if (!sel) return
    sel.strokeWidth = Number(selWidthInput.value) || 2.5
    selWidthVal.textContent = String(sel.strokeWidth)
    markDirty(true)
    renderCanvas()
  })

  deleteSelBtn.addEventListener('click', deleteSelectedMarkup)
  undoBtn.addEventListener('click', undoLastChange)
  zoomInBtn.addEventListener('click', () => {
    zoom = Math.min(12, zoom * 1.25)
    renderCanvas()
  })
  zoomOutBtn.addEventListener('click', () => {
    zoom = Math.max(0.08, zoom / 1.25)
    renderCanvas()
  })
  zoomFitBtn.addEventListener('click', fitToScreen)

  pagePrevBtn.addEventListener('click', () => {
    if (currentPage > 1) {
      void (async () => {
        try {
          setError(null)
          if (isDirty) await syncDraftNow()
          await renderPdfPage(currentPage - 1)
          if (activeDoc) {
            saveOpenContext(activeObraId, activeDoc.id, currentPage)
            await recoverDraftForCurrentPage(activeDoc)
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao renderizar página anterior do PDF.')
        }
      })()
    }
  })
  pageNextBtn.addEventListener('click', () => {
    if (currentPage < totalPages) {
      void (async () => {
        try {
          setError(null)
          if (isDirty) await syncDraftNow()
          await renderPdfPage(currentPage + 1)
          if (activeDoc) {
            saveOpenContext(activeObraId, activeDoc.id, currentPage)
            await recoverDraftForCurrentPage(activeDoc)
          }
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao renderizar próxima página do PDF.')
        }
      })()
    }
  })

  listEl.addEventListener('click', (e) => {
    const target = e.target instanceof HTMLElement ? e.target : null
    const delBtn = target?.closest<HTMLButtonElement>('[data-quick-delete]')
    if (delBtn && !isReadOnly()) {
      e.stopPropagation()
      const delId = delBtn.dataset.quickDelete
      if (!delId) return
      pushUndoSnapshot()
      allMarkups = allMarkups.filter((m) => m.id !== delId)
      if (selectedId === delId) selectedId = null
      markDirty(true)
      renderSidebarSelectionAndList()
      renderCanvas()
      return
    }
    const li = target?.closest<HTMLLIElement>('[data-select-markup]')
    if (!li) return
    selectedId = li.dataset.selectMarkup ?? null
    setTool('select')
    renderSidebarSelectionAndList()
    renderCanvas()
  })

  uploadBtn.addEventListener('click', () => {
    fileInput.value = ''
    fileInput.click()
  })

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0]
    if (!file) return
    void (async () => {
      setError(null)
      setOk(null)
      uploadBtn.disabled = true
      try {
        const pages = await loadFileIntoCanvas(file)
        allMarkups = []
        undoStack = []
        selectedId = null
        if (activeObraId && !isReadOnly()) {
          const uploaded = await uploadObraMarkupDoc(activeObraId, {
            file,
            title: file.name.replace(/\.[^.]+$/, ''),
            pageCount: pages
          })
          docs = [uploaded, ...docs]
          activeDoc = uploaded
          renderDocSelect()
          syncPermissionsUi()
          markDirty(false)
          setOk(`Planta "${uploaded.title}" salva na obra. Clique no desenho para inserir marcações.`)
        } else {
          activeDoc = null
          markDirty(false)
          setOk(`Arquivo local "${file.name}" carregado. Selecione uma obra para salvar no servidor.`)
        }
        renderSidebarSelectionAndList()
        renderCanvas()
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao carregar imagem ou PDF.')
      } finally {
        uploadBtn.disabled = false
      }
    })()
  })

  docSelect.addEventListener('change', () => {
    const found = docs.find((d) => d.id === docSelect.value)
    if (!found) return
    void (async () => {
      if (isDirty && activeDoc && !isReadOnly()) {
        await syncDraftNow()
      }
      await openServerDoc(found)
    })()
  })

  saveBtn.addEventListener('click', () => {
    void persistActivePage()
  })

  discardDraftBtn.addEventListener('click', () => {
    if (!activeDoc || isReadOnly()) return
    const targetDoc = activeDoc
    const targetPage = currentPage
    void (async () => {
      cancelAutosaveTimer()
      clearLocalDraft(targetDoc.id, targetPage)
      await discardDocPageDraft(targetDoc.id, targetPage).catch(() => {})
      const persisted = await listDocMarkups(targetDoc.id)
      allMarkups = persisted
      selectedId = null
      isDirty = false
      saveBtn.disabled = true
      setSaveStatusBadge('saved', 'Sincronizado')
      setOk('Rascunho descartado. Exibindo última versão consolidada no servidor.')
      renderSidebarSelectionAndList()
      renderCanvas()
    })()
  })

  deleteDocBtn.addEventListener('click', () => {
    if (!activeDoc || isReadOnly()) return
    if (!window.confirm(`Excluir a planta "${activeDoc.title}" e todas as suas marcações?`)) return
    const targetId = activeDoc.id
    void (async () => {
      try {
        await deleteMarkupDoc(targetId)
        docs = docs.filter((d) => d.id !== targetId)
        activeDoc = null
        baseSource = null
        allMarkups = []
        selectedId = null
        emptyEl.hidden = false
        exportPngBtn.disabled = true
        exportPdfBtn.disabled = true
        renderDocSelect()
        syncPermissionsUi()
        renderSidebarSelectionAndList()
        renderCanvas()
        setOk('Planta de marcação excluída.')
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao excluir planta.')
      }
    })()
  })

  exportPngBtn.addEventListener('click', () => {
    const composite = buildCompositeCanvas()
    if (!composite) return
    const dataUrl = composite.toDataURL('image/png')
    const baseName = (activeDoc?.title || localFileName || 'planta').replace(/\.[^.]+$/, '')
    const a = document.createElement('a')
    a.href = dataUrl
    a.download = `${baseName}_p${currentPage}_marcacoes.png`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setOk(`Imagem exportada com marcações (${a.download}).`)
  })

  exportPdfBtn.addEventListener('click', () => {
    const composite = buildCompositeCanvas()
    if (!composite) return
    try {
      const pdfBlob = buildPdfBlobFromCanvas(composite)
      const url = URL.createObjectURL(pdfBlob)
      const baseName = (activeDoc?.title || localFileName || 'planta').replace(/\.[^.]+$/, '')
      const fileName = `${baseName}_p${currentPage}_marcacoes.pdf`
      const a = document.createElement('a')
      a.href = url
      a.download = fileName
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 5000)
      setOk(`PDF exportado com marcações (${fileName}).`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao gerar arquivo PDF.')
    }
  })

  // Atalhos internos: Delete (apagar selecionada) e Ctrl+Z (desfazer) quando o editor está visível
  const handleKeyDown = (e: KeyboardEvent): void => {
    if (root.hidden || !root.isConnected || root.offsetParent === null) return
    const target = e.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
    ) {
      return
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId && !isReadOnly()) {
      e.preventDefault()
      deleteSelectedMarkup()
      return
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !isReadOnly()) {
      e.preventDefault()
      undoLastChange()
    }
  }
  const handleBeforeUnload = (e: BeforeUnloadEvent): void => {
    if (isDirty || isSaving) {
      e.preventDefault()
      e.returnValue = ''
    }
  }
  window.addEventListener('keydown', handleKeyDown)
  window.addEventListener('beforeunload', handleBeforeUnload)

  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => renderCanvas())
    resizeObserver.observe(stageEl)
  }

  const onObraSelectChange = (): void => {
    const nextId = obraSelect.value
    if (!nextId) return
    options.onSelectObra?.(nextId)
  }

  const onRefreshClick = (): void => {
    if (!activeObraId) return
    void (async () => {
      try {
        setError(null)
        docs = await listObraMarkupDocs(activeObraId)
        renderDocSelect()
        if (activeDoc && docs.some((d) => d.id === activeDoc!.id)) {
          const fresh = docs.find((d) => d.id === activeDoc!.id)!
          await openServerDoc(fresh, currentPage)
        } else if (docs.length > 0) {
          await openServerDoc(docs[0], 1)
        }
        options.onStatusMessage?.('Plantas e marcações atualizadas.')
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return
        setError(err instanceof Error ? err.message : 'Falha ao atualizar plantas.')
      }
    })()
  }

  obraSelect.addEventListener('change', onObraSelectChange)
  refreshBtn.addEventListener('click', onRefreshClick)

  return {
    element: root,
    load: async (obraId: string | null, nextObras?: readonly ObraItem[]) => {
      activeObraId = obraId
      if (nextObras) {
        obras = nextObras
      }
      renderObraSelector()
      setError(null)
      setOk(null)
      syncPermissionsUi()
      if (!obraId) {
        docs = []
        renderDocSelect()
        return
      }
      try {
        docs = await listObraMarkupDocs(obraId)
        renderDocSelect()
        if (docs.length > 0 && (!activeDoc || !docs.some((d) => d.id === activeDoc!.id))) {
          const savedCtx = readOpenContext(obraId)
          const preferred = savedCtx ? docs.find((d) => d.id === savedCtx.docId) : null
          await openServerDoc(preferred ?? docs[0], preferred && savedCtx ? savedCtx.page : 1)
        } else if (docs.length === 0) {
          activeDoc = null
          baseSource = null
          allMarkups = []
          selectedId = null
          emptyEl.hidden = false
          exportPngBtn.disabled = true
          exportPdfBtn.disabled = true
          setSaveStatusBadge('idle')
          renderSidebarSelectionAndList()
          renderCanvas()
          syncPermissionsUi()
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return
        setError(err instanceof Error ? err.message : 'Falha ao listar plantas de marcação da obra.')
      }
    },
    clear: () => {
      activeObraId = null
      obras = []
      docs = []
      activeDoc = null
      baseSource = null
      allMarkups = []
      undoStack = []
      selectedId = null
      emptyEl.hidden = false
      exportPngBtn.disabled = true
      exportPdfBtn.disabled = true
      markDirty(false)
      setSaveStatusBadge('idle')
      renderObraSelector()
      renderDocSelect()
      renderSidebarSelectionAndList()
      renderCanvas()
    },
    dispose: () => {
      obraSelect.removeEventListener('change', onObraSelectChange)
      refreshBtn.removeEventListener('click', onRefreshClick)
      cancelAutosaveTimer()
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('beforeunload', handleBeforeUnload)
      resizeObserver?.disconnect()
      if (pdfDoc && typeof pdfDoc.destroy === 'function') {
        void pdfDoc.destroy().catch(() => {})
      }
      root.remove()
    }
  }
}
