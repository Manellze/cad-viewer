/**
 * compareView.ts — Interface de Comparativo de Revisões (Fase 3).
 *
 * Permite comparar:
 *  - Duas revisões do servidor (Obra → Prancha → Rev Base vs. Rev Alvo),
 *    registrando o evento `REVISION_COMPARED` no `audit_logs`.
 *  - Dois arquivos locais (.dxf ou .pdf).
 *
 * Renderiza:
 *  - CAD (DXF): sobreposição vetorial SVG com cores por categoria
 *    (Adicionados / Removidos / Inalterados), toggles individuais, pan/zoom
 *    e tabela de diferenças por camada.
 *  - PDF: visualização por página em modo Sobreposição (com slider de
 *    opacidade), Destaque Diff (vermelho/verde) ou Lado a lado sincronizado.
 */

import { getAuthToken } from '../api/client.ts';
import type { DocumentItem, RevisionItem } from '../api/revisionsApi.ts';
import {
  convertLocalDwgToDxf,
  downloadRevisionAsFile,
  downloadRevisionForCompareAsDxf,
  fetchDocumentWithRevisions,
  listDocuments,
  recordRevisionCompareAudit,
} from '../api/revisionsApi.ts';
import type {
  CadCompareResult,
  PdfCompareSession,
} from '../cad/revisionCompare.ts';
import {
  compareCadFiles,
  createPdfCompareSession,
} from '../cad/revisionCompare.ts';
import {
  createCompareWebglRenderer,
  type CompareWebglRendererController,
} from '../cad/compareWebglRenderer.ts';
import { logDevPerfMetrics } from '../utils/perfMetrics.ts';

export interface CompareViewOptions {
  container: HTMLElement;
  showBusy(title: string, detail?: string): void;
  hideBusy(): void;
}

export interface CompareViewController {
  setObraContext(obraId: string | null, obraLabel?: string): void;
  openPreset(preset: {
    obraId?: string | null;
    documentId?: string | null;
    baseRevisionId?: string | null;
    targetRevisionId?: string | null;
  }): Promise<void>;
  refresh(): Promise<void>;
  destroy(): void;
}

type SourceMode = 'server' | 'local';
type PdfCompareMode = 'overlay' | 'diff' | 'side-by-side';

function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createCompareView(options: CompareViewOptions): CompareViewController {
  const { container, showBusy, hideBusy } = options;

  let activeObraId: string | null = null;
  let activeObraLabel = '';
  let sourceMode: SourceMode = 'server';

  let documents: DocumentItem[] = [];
  let selectedDocId = '';
  let revisions: RevisionItem[] = [];
  let baseRevId = '';
  let targetRevId = '';

  let localBaseFile: File | null = null;
  let localTargetFile: File | null = null;

  // Resultado CAD (renderizado em 1 único contexto WebGL)
  let cadResult: CadCompareResult | null = null;
  let cadWebglRenderer: CompareWebglRendererController | null = null;
  let showAdded = true;
  let showRemoved = true;
  let showModified = true;
  let showUnchanged = true;
  let focusedLayer: string | null = null;

  // Resultado PDF
  let pdfSession: PdfCompareSession | null = null;
  let pdfPage = 1;
  let pdfMode: PdfCompareMode = 'overlay';
  let pdfOpacity = 0.55;

  let auditToastTimer: number | null = null;

  // Estrutura DOM raiz
  container.innerHTML = '';
  const root = document.createElement('div');
  root.className = 'compare-view';
  container.appendChild(root);

  const controlsBar = document.createElement('div');
  controlsBar.className = 'compare-controls';
  root.appendChild(controlsBar);

  const errorBox = document.createElement('div');
  errorBox.className = 'compare-error';
  errorBox.hidden = true;
  root.appendChild(errorBox);

  const stageHost = document.createElement('div');
  stageHost.className = 'compare-stage-host';
  root.appendChild(stageHost);

  const auditToastEl = document.createElement('div');
  auditToastEl.className = 'compare-audit-toast';
  auditToastEl.setAttribute('role', 'status');
  auditToastEl.setAttribute('aria-live', 'polite');
  auditToastEl.hidden = true;
  root.appendChild(auditToastEl);

  function showAuditToast(message: string): void {
    if (auditToastTimer !== null) {
      window.clearTimeout(auditToastTimer);
      auditToastTimer = null;
    }
    auditToastEl.textContent = message;
    auditToastEl.hidden = false;
    auditToastTimer = window.setTimeout(() => {
      auditToastEl.hidden = true;
      auditToastTimer = null;
    }, 4500);
  }

  function hideAuditToast(): void {
    if (auditToastTimer !== null) {
      window.clearTimeout(auditToastTimer);
      auditToastTimer = null;
    }
    auditToastEl.hidden = true;
  }

  function setError(msg: string): void {
    if (!msg) {
      errorBox.hidden = true;
      errorBox.textContent = '';
    } else {
      errorBox.hidden = false;
      errorBox.textContent = msg;
    }
  }

  async function clearPreviousResults(): Promise<void> {
    if (cadWebglRenderer) {
      cadWebglRenderer.dispose();
      cadWebglRenderer = null;
    }
    cadResult = null;
    focusedLayer = null;
    hideAuditToast();
    if (pdfSession) {
      await pdfSession.destroy().catch(() => {});
      pdfSession = null;
    }
  }

  function renderControls(): void {
    const isAuth = Boolean(getAuthToken());

    controlsBar.innerHTML = `
      <div class="compare-source-tabs" role="tablist" aria-label="Origem da comparação">
        <button type="button" class="compare-tab ${sourceMode === 'server' ? 'is-active' : ''}" data-source="server">
          Revisões do servidor
        </button>
        <button type="button" class="compare-tab ${sourceMode === 'local' ? 'is-active' : ''}" data-source="local">
          Arquivos locais (.dxf / .pdf)
        </button>
      </div>
      <div class="compare-picker-row" data-role="picker-row"></div>
    `;

    controlsBar.querySelectorAll<HTMLButtonElement>('[data-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.source as SourceMode;
        if (next === sourceMode) return;
        sourceMode = next;
        setError('');
        renderControls();
      });
    });

    const pickerRow = controlsBar.querySelector<HTMLElement>('[data-role="picker-row"]');
    if (!pickerRow) return;

    if (sourceMode === 'server') {
      if (!isAuth) {
        pickerRow.innerHTML = `
          <span class="compare-hint">Faça login na aba <strong>CAD</strong> (painel Plataforma) para comparar revisões do servidor, ou alterne para <strong>Arquivos locais</strong>.</span>
        `;
        return;
      }

      if (!activeObraId) {
        pickerRow.innerHTML = `
          <span class="compare-hint">Selecione uma obra ativa no painel Plataforma ou alterne para <strong>Arquivos locais</strong>.</span>
        `;
        return;
      }

      const docOptions = documents.length
        ? documents
            .map(
              (d) =>
                `<option value="${escapeHtml(d.id)}" ${d.id === selectedDocId ? 'selected' : ''}>${escapeHtml(d.code)} — ${escapeHtml(d.title)}</option>`,
            )
            .join('')
        : '<option value="">Nenhuma prancha nesta obra</option>';

      const revOptions = (selectedId: string) =>
        revisions.length
          ? revisions
              .map(
                (r) =>
                  `<option value="${escapeHtml(r.id)}" ${r.id === selectedId ? 'selected' : ''}>${escapeHtml(r.rev_label)} (${escapeHtml(r.status)}) — ${escapeHtml(r.file_name)}</option>`,
              )
              .join('')
          : '<option value="">Sem revisões</option>';

      pickerRow.innerHTML = `
        <label class="compare-field">
          <span>Prancha (${escapeHtml(activeObraLabel || 'Obra ativa')})</span>
          <select class="compare-select" data-role="doc-select">${docOptions}</select>
        </label>
        <label class="compare-field">
          <span>Revisão Base (Rev A)</span>
          <select class="compare-select" data-role="base-rev-select">${revOptions(baseRevId)}</select>
        </label>
        <label class="compare-field">
          <span>Revisão Alvo (Rev B)</span>
          <select class="compare-select" data-role="target-rev-select">${revOptions(targetRevId)}</select>
        </label>
        <button type="button" class="compare-btn compare-btn--primary" data-action="run-server-compare" ${revisions.length < 2 ? 'disabled' : ''}>
          Comparar revisões
        </button>
      `;

      const docSelect = pickerRow.querySelector<HTMLSelectElement>('[data-role="doc-select"]');
      const baseSelect = pickerRow.querySelector<HTMLSelectElement>('[data-role="base-rev-select"]');
      const targetSelect = pickerRow.querySelector<HTMLSelectElement>('[data-role="target-rev-select"]');
      const runBtn = pickerRow.querySelector<HTMLButtonElement>('[data-action="run-server-compare"]');

      docSelect?.addEventListener('change', () => {
        selectedDocId = docSelect.value;
        void loadDocumentRevisions(selectedDocId);
      });
      baseSelect?.addEventListener('change', () => {
        baseRevId = baseSelect.value;
      });
      targetSelect?.addEventListener('change', () => {
        targetRevId = targetSelect.value;
      });
      runBtn?.addEventListener('click', () => {
        void runServerComparison();
      });
    } else {
      pickerRow.innerHTML = `
        <label class="compare-field">
          <span>Arquivo Base (Rev A)</span>
          <input type="file" class="compare-file-input" data-role="local-base" accept=".dxf,.dwg,.pdf" />
        </label>
        <label class="compare-field">
          <span>Arquivo Alvo (Rev B)</span>
          <input type="file" class="compare-file-input" data-role="local-target" accept=".dxf,.dwg,.pdf" />
        </label>
        <button type="button" class="compare-btn compare-btn--primary" data-action="run-local-compare">
          Comparar arquivos
        </button>
      `;

      const baseInput = pickerRow.querySelector<HTMLInputElement>('[data-role="local-base"]');
      const targetInput = pickerRow.querySelector<HTMLInputElement>('[data-role="local-target"]');
      const runBtn = pickerRow.querySelector<HTMLButtonElement>('[data-action="run-local-compare"]');

      baseInput?.addEventListener('change', () => {
        localBaseFile = baseInput.files?.[0] ?? null;
      });
      targetInput?.addEventListener('change', () => {
        localTargetFile = targetInput.files?.[0] ?? null;
      });
      runBtn?.addEventListener('click', () => {
        void runLocalComparison();
      });
    }
  }

  async function loadDocumentsForObra(): Promise<void> {
    if (!activeObraId || !getAuthToken()) {
      documents = [];
      revisions = [];
      selectedDocId = '';
      baseRevId = '';
      targetRevId = '';
      renderControls();
      return;
    }

    try {
      documents = await listDocuments(activeObraId);
      if (documents.length > 0) {
        if (!documents.some((d) => d.id === selectedDocId)) {
          selectedDocId = documents[0].id;
        }
        await loadDocumentRevisions(selectedDocId);
      } else {
        selectedDocId = '';
        revisions = [];
        baseRevId = '';
        targetRevId = '';
        renderControls();
      }
    } catch (err) {
      console.error('[CompareView] Falha ao listar documentos:', err);
      setError('Não foi possível carregar as pranchas da obra para comparação.');
      renderControls();
    }
  }

  async function loadDocumentRevisions(docId: string): Promise<void> {
    if (!docId || !getAuthToken()) {
      revisions = [];
      baseRevId = '';
      targetRevId = '';
      renderControls();
      return;
    }
    try {
      const detail = await fetchDocumentWithRevisions(docId);
      revisions = [...detail.revisions];
      // Ordena por seq_number crescente para facilitar Base (mais antiga) vs Alvo (mais nova)
      revisions.sort((a, b) => a.seq_number - b.seq_number);
      if (revisions.length >= 2) {
        baseRevId = revisions[revisions.length - 2].id;
        targetRevId = revisions[revisions.length - 1].id;
      } else if (revisions.length === 1) {
        baseRevId = revisions[0].id;
        targetRevId = revisions[0].id;
      } else {
        baseRevId = '';
        targetRevId = '';
      }
      renderControls();
    } catch (err) {
      console.error('[CompareView] Falha ao listar revisões:', err);
      setError('Não foi possível carregar as revisões da prancha.');
      renderControls();
    }
  }

  async function executeFileComparison(
    baseFile: File,
    targetFile: File,
    auditPayload?: {
      obraId: string;
      documentId: string;
      baseRevisionId: string;
      targetRevisionId: string;
    },
  ): Promise<void> {
    setError('');
    const baseExt = getFileExtension(baseFile.name);
    const targetExt = getFileExtension(targetFile.name);

    const isBasePdf = baseExt === '.pdf';
    const isTargetPdf = targetExt === '.pdf';

    if (isBasePdf !== isTargetPdf) {
      setError(
        'Os arquivos Base e Alvo precisam ter formatos compatíveis (DXF com DXF, ou PDF com PDF).',
      );
      return;
    }

    const totalStart = performance.now();
    showBusy('Processando geometria...', `${baseFile.name} ↔ ${targetFile.name}`);
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    try {
      await clearPreviousResults();

      if (isBasePdf) {
        const parseStart = performance.now();
        pdfSession = await createPdfCompareSession(baseFile, targetFile);
        const parseMs = performance.now() - parseStart;
        pdfPage = 1;
        pdfMode = 'overlay';
        pdfOpacity = 0.55;
        showBusy('Renderizando...', `${baseFile.name} ↔ ${targetFile.name}`);
        const renderStart = performance.now();
        await renderPdfComparisonStage();
        logDevPerfMetrics('CompareView PDF', {
          base: baseFile.name,
          target: targetFile.name,
          parseMs,
          renderMs: performance.now() - renderStart,
          totalMs: performance.now() - totalStart,
        });
      } else {
        let resolvedBase = baseFile;
        let resolvedTarget = targetFile;
        let convertMs = 0;
        if (getFileExtension(baseFile.name) === '.dwg' || getFileExtension(targetFile.name) === '.dwg') {
          showBusy('Convertendo DWG → DXF no servidor', `${baseFile.name} ↔ ${targetFile.name}`);
          const convertStart = performance.now();
          [resolvedBase, resolvedTarget] = await Promise.all([
            getFileExtension(baseFile.name) === '.dwg' ? convertLocalDwgToDxf(baseFile) : Promise.resolve(baseFile),
            getFileExtension(targetFile.name) === '.dwg' ? convertLocalDwgToDxf(targetFile) : Promise.resolve(targetFile),
          ]);
          convertMs = performance.now() - convertStart;
        }
        showBusy('Processando geometria...', `${resolvedBase.name} ↔ ${resolvedTarget.name}`);
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        const parseStart = performance.now();
        cadResult = await compareCadFiles(resolvedBase, resolvedTarget);
        const parseMs = performance.now() - parseStart;
        showAdded = true;
        showRemoved = true;
        showModified = true;
        showUnchanged = true;
        focusedLayer = null;
        showBusy('Renderizando...', `${resolvedBase.name} ↔ ${resolvedTarget.name}`);
        const renderStart = performance.now();
        renderCadComparisonStage();
        logDevPerfMetrics('CompareView CAD', {
          base: resolvedBase.name,
          target: resolvedTarget.name,
          convertMs: convertMs > 0 ? convertMs : undefined,
          parseMs,
          renderMs: performance.now() - renderStart,
          totalMs: performance.now() - totalStart,
        });
      }

      if (auditPayload && getAuthToken()) {
        try {
          await recordRevisionCompareAudit({
            baseRevisionId: auditPayload.baseRevisionId,
            targetRevisionId: auditPayload.targetRevisionId,
            format: isBasePdf ? 'pdf' : 'cad',
            summary: cadResult
              ? {
                  added: cadResult.summary.addedCount,
                  removed: cadResult.summary.removedCount,
                  modified: cadResult.summary.modifiedCount,
                  unchanged: cadResult.summary.unchangedCount,
                  changed_layers: cadResult.summary.changedLayersCount,
                }
              : {
                  base_pages: pdfSession?.basePageCount ?? 0,
                  target_pages: pdfSession?.targetPageCount ?? 0,
                },
          });
          showAuditToast('Comparação registrada na trilha de auditoria (REVISION_COMPARED).');
        } catch (auditErr) {
          console.error('[CompareView] Falha ao registrar auditoria de comparação:', auditErr);
        }
      }
    } catch (err) {
      console.error('[CompareView] Erro ao comparar arquivos:', err);
      const message =
        err instanceof Error
          ? err.message
          : 'Não foi possível concluir a comparação entre os arquivos selecionados.';
      setError(message);
    } finally {
      hideBusy();
    }
  }

  async function runServerComparison(): Promise<void> {
    if (!activeObraId || !selectedDocId || !baseRevId || !targetRevId) {
      setError('Selecione uma prancha, a revisão Base e a revisão Alvo.');
      return;
    }
    if (baseRevId === targetRevId) {
      setError('Selecione duas revisões diferentes para comparar (Base ≠ Alvo).');
      return;
    }

    const baseRev = revisions.find((r) => r.id === baseRevId);
    const targetRev = revisions.find((r) => r.id === targetRevId);
    if (!baseRev || !targetRev) {
      setError('Revisões selecionadas não encontradas.');
      return;
    }

    const isBaseDwg = getFileExtension(baseRev.file_name) === '.dwg';
    const isTargetDwg = getFileExtension(targetRev.file_name) === '.dwg';
    showBusy(
      isBaseDwg || isTargetDwg
        ? 'Convertendo revisões DWG → DXF no servidor'
        : 'Baixando revisões do servidor',
      `${baseRev.rev_label} e ${targetRev.rev_label}`,
    );
    try {
      const fetchStart = performance.now();
      const [baseFile, targetFile] = await Promise.all([
        isBaseDwg
          ? downloadRevisionForCompareAsDxf(baseRev.id, `${baseRev.rev_label}_${baseRev.file_name}`)
          : downloadRevisionAsFile(baseRev.id, `${baseRev.rev_label}_${baseRev.file_name}`),
        isTargetDwg
          ? downloadRevisionForCompareAsDxf(targetRev.id, `${targetRev.rev_label}_${targetRev.file_name}`)
          : downloadRevisionAsFile(targetRev.id, `${targetRev.rev_label}_${targetRev.file_name}`),
      ]);
      logDevPerfMetrics('CompareView fetchServerRevisions', {
        baseRev: baseRev.rev_label,
        targetRev: targetRev.rev_label,
        fetchMs: performance.now() - fetchStart,
      });
      hideBusy();
      await executeFileComparison(baseFile, targetFile, {
        obraId: activeObraId,
        documentId: selectedDocId,
        baseRevisionId: baseRev.id,
        targetRevisionId: targetRev.id,
      });
    } catch (err) {
      hideBusy();
      console.error('[CompareView] Falha ao preparar revisões para comparação:', err);
      setError(
        err instanceof Error
          ? err.message
          : 'Falha ao preparar os arquivos das revisões no servidor.',
      );
    }
  }

  async function runLocalComparison(): Promise<void> {
    if (!localBaseFile || !localTargetFile) {
      setError('Selecione ambos os arquivos locais (Base e Alvo) antes de comparar.');
      return;
    }
    await executeFileComparison(localBaseFile, localTargetFile);
  }

  // ── Renderizador CAD Diff (1 Único Contexto WebGL) ───────────────────────

  function renderCadComparisonStage(): void {
    if (!cadResult) return;
    const res = cadResult;

    const layerRows = res.layerStats
      .map((l) => {
        const badgeClass =
          l.status === 'added'
            ? 'diff-badge--added'
            : l.status === 'removed'
              ? 'diff-badge--removed'
              : l.status === 'modified'
                ? 'diff-badge--modified'
                : 'diff-badge--unchanged';
        const statusLabel =
          l.status === 'added'
            ? 'Nova'
            : l.status === 'removed'
              ? 'Removida'
              : l.status === 'modified'
                ? 'Alterada'
                : 'Inalterada';
        const isFocused = focusedLayer === l.layer;
        return `
          <tr class="compare-layer-row ${isFocused ? 'is-focused' : ''}" data-focus-layer="${escapeHtml(l.layer)}" title="Clique para focar e destacar a camada ${escapeHtml(l.layer)}">
            <td class="compare-layer-name-cell" title="${escapeHtml(l.layer)}"><strong>${escapeHtml(l.layer)}</strong></td>
            <td class="compare-layer-status-cell"><span class="diff-badge ${badgeClass}">${statusLabel}</span></td>
            <td class="diff-num diff-num--added">+${l.added}</td>
            <td class="diff-num diff-num--removed">-${l.removed}</td>
            <td class="diff-num diff-num--modified">${l.modified > 0 ? `~${l.modified}` : '0'}</td>
            <td class="diff-num">${l.unchanged}</td>
          </tr>
        `;
      })
      .join('');

    stageHost.innerHTML = `
      <div class="compare-summary-grid compare-summary-grid--5">
        <div class="compare-kpi compare-kpi--added">
          <span class="compare-kpi__label">Adicionados (+)</span>
          <strong class="compare-kpi__value">+${res.summary.addedCount}</strong>
        </div>
        <div class="compare-kpi compare-kpi--removed">
          <span class="compare-kpi__label">Removidos (-)</span>
          <strong class="compare-kpi__value">-${res.summary.removedCount}</strong>
        </div>
        <div class="compare-kpi compare-kpi--modified">
          <span class="compare-kpi__label">Modificados (~)</span>
          <strong class="compare-kpi__value">~${res.summary.modifiedCount}</strong>
        </div>
        <div class="compare-kpi compare-kpi--unchanged">
          <span class="compare-kpi__label">Base Inalterada (=)</span>
          <strong class="compare-kpi__value">${res.summary.unchangedCount}</strong>
        </div>
        <div class="compare-kpi">
          <span class="compare-kpi__label">Camadas alteradas</span>
          <strong class="compare-kpi__value">${res.summary.changedLayersCount}</strong>
        </div>
      </div>

      <div class="compare-error compare-webgl-lost-banner" data-role="compare-webgl-lost" hidden>
        <span>Contexto gráfico WebGL suspenso pelo navegador. Clique em Recarregar Canvas para restaurar a visualização.</span>
        <button type="button" class="compare-btn compare-btn--primary" data-action="reload-compare-canvas">Recarregar Canvas</button>
      </div>

      <div class="compare-toolbar">
        <label class="compare-toggle compare-toggle--unchanged">
          <input type="checkbox" data-toggle="unchanged" ${showUnchanged ? 'checked' : ''} />
          <span>Base Inalterada (${res.summary.unchangedCount})</span>
        </label>
        <label class="compare-toggle compare-toggle--added">
          <input type="checkbox" data-toggle="added" ${showAdded ? 'checked' : ''} />
          <span>Adicionados + (${res.summary.addedCount})</span>
        </label>
        <label class="compare-toggle compare-toggle--removed">
          <input type="checkbox" data-toggle="removed" ${showRemoved ? 'checked' : ''} />
          <span>Removidos - (${res.summary.removedCount})</span>
        </label>
        <label class="compare-toggle compare-toggle--modified">
          <input type="checkbox" data-toggle="modified" ${showModified ? 'checked' : ''} />
          <span>Modificados ~ (${res.summary.modifiedCount})</span>
        </label>
        <label class="compare-toggle">
          <input type="checkbox" data-toggle="diff-only" ${!showUnchanged ? 'checked' : ''} />
          <span>Somente Diferenças</span>
        </label>
        <div class="compare-toolbar__spacer"></div>
        <button type="button" class="compare-btn compare-btn--focus-reset" data-action="show-full-plan" hidden>Mostrar Planta Inteira</button>
        <button type="button" class="compare-btn" data-zoom="out" title="Afastar zoom">-</button>
        <button type="button" class="compare-btn" data-zoom="fit" title="Enquadrar tudo">Ajustar</button>
        <button type="button" class="compare-btn" data-zoom="in" title="Aproximar zoom">+</button>
        <button type="button" class="compare-btn" data-action="reload-compare-canvas" title="Reinicializar contexto WebGL">Recarregar Canvas</button>
      </div>

      <div class="compare-cad-layout">
        <div class="compare-cad-viewport" data-role="cad-viewport"></div>
        <aside class="compare-layers-card">
          <div class="compare-layers-card__head">
            <h4>Diferenças por camada</h4>
            <button type="button" class="compare-btn compare-btn--xs" data-action="show-full-plan" hidden>Planta Inteira</button>
          </div>
          <p class="compare-files-caption">
            Base (Rev A): <strong>${escapeHtml(res.baseName)}</strong><br/>
            Alvo (Rev B): <strong>${escapeHtml(res.targetName)}</strong>
          </p>
          <div class="compare-focus-pill" data-role="focus-layer-pill" hidden></div>
          <div class="compare-layers-scroll">
            <table class="compare-layers-table">
              <colgroup>
                <col class="col-layer" />
                <col class="col-status" />
                <col class="col-num" />
                <col class="col-num" />
                <col class="col-num" />
                <col class="col-num" />
              </colgroup>
              <thead>
                <tr>
                  <th>Camada</th>
                  <th>Status</th>
                  <th class="diff-num">+</th>
                  <th class="diff-num">-</th>
                  <th class="diff-num">~</th>
                  <th class="diff-num">=</th>
                </tr>
              </thead>
              <tbody>${layerRows || '<tr><td colspan="6">Sem entidades</td></tr>'}</tbody>
            </table>
          </div>
        </aside>
      </div>
    `;

    // Encerra explicitamente qualquer instância anterior de renderer WebGL antes de montar a nova
    if (cadWebglRenderer) {
      cadWebglRenderer.dispose();
      cadWebglRenderer = null;
    }

    const viewportEl = stageHost.querySelector<HTMLElement>('[data-role="cad-viewport"]');
    const lostBannerEl = stageHost.querySelector<HTMLElement>('[data-role="compare-webgl-lost"]');

    if (viewportEl) {
      cadWebglRenderer = createCompareWebglRenderer({
        container: viewportEl,
        result: res,
        initialVisibility: { showAdded, showRemoved, showModified, showUnchanged },
        onContextLost: () => {
          if (lostBannerEl) lostBannerEl.hidden = false;
        },
        onContextRestored: () => {
          if (lostBannerEl) lostBannerEl.hidden = true;
        },
      });
    }

    const addedCheck = stageHost.querySelector<HTMLInputElement>('[data-toggle="added"]');
    const removedCheck = stageHost.querySelector<HTMLInputElement>('[data-toggle="removed"]');
    const modifiedCheck = stageHost.querySelector<HTMLInputElement>('[data-toggle="modified"]');
    const unchangedCheck = stageHost.querySelector<HTMLInputElement>('[data-toggle="unchanged"]');
    const diffOnlyCheck = stageHost.querySelector<HTMLInputElement>('[data-toggle="diff-only"]');
    const resetFocusBtns = stageHost.querySelectorAll<HTMLButtonElement>('[data-action="show-full-plan"]');
    const focusPillEl = stageHost.querySelector<HTMLElement>('[data-role="focus-layer-pill"]');
    const layerRowEls = stageHost.querySelectorAll<HTMLTableRowElement>('tr[data-focus-layer]');

    const syncFocusUi = (): void => {
      const active = focusedLayer;
      resetFocusBtns.forEach((btn) => {
        btn.hidden = active === null;
      });
      if (focusPillEl) {
        if (active) {
          focusPillEl.textContent = `Foco na camada: ${active}`;
          focusPillEl.hidden = false;
        } else {
          focusPillEl.textContent = '';
          focusPillEl.hidden = true;
        }
      }
      layerRowEls.forEach((row) => {
        row.classList.toggle('is-focused', row.dataset.focusLayer === active);
      });
    };

    const syncVisibility = (): void => {
      cadWebglRenderer?.setVisibility({ showAdded, showRemoved, showModified, showUnchanged });
    };

    addedCheck?.addEventListener('change', () => {
      showAdded = addedCheck.checked;
      syncVisibility();
    });
    removedCheck?.addEventListener('change', () => {
      showRemoved = removedCheck.checked;
      syncVisibility();
    });
    modifiedCheck?.addEventListener('change', () => {
      showModified = modifiedCheck.checked;
      syncVisibility();
    });
    unchangedCheck?.addEventListener('change', () => {
      showUnchanged = unchangedCheck.checked;
      if (diffOnlyCheck) diffOnlyCheck.checked = !showUnchanged;
      syncVisibility();
    });
    diffOnlyCheck?.addEventListener('change', () => {
      showUnchanged = !diffOnlyCheck.checked;
      if (unchangedCheck) unchangedCheck.checked = showUnchanged;
      if (diffOnlyCheck.checked) {
        showAdded = true;
        showRemoved = true;
        showModified = true;
        if (addedCheck) addedCheck.checked = true;
        if (removedCheck) removedCheck.checked = true;
        if (modifiedCheck) modifiedCheck.checked = true;
      }
      syncVisibility();
    });

    layerRowEls.forEach((row) => {
      row.addEventListener('click', () => {
        const layer = row.dataset.focusLayer ?? '';
        if (!layer) return;
        if (focusedLayer === layer) {
          focusedLayer = null;
          cadWebglRenderer?.clearLayerFocus();
        } else {
          focusedLayer = layer;
          cadWebglRenderer?.focusLayer(layer);
        }
        syncFocusUi();
      });
    });

    resetFocusBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        focusedLayer = null;
        cadWebglRenderer?.clearLayerFocus();
        syncFocusUi();
      });
    });

    stageHost.querySelector('[data-zoom="in"]')?.addEventListener('click', () => {
      cadWebglRenderer?.zoomIn();
    });
    stageHost.querySelector('[data-zoom="out"]')?.addEventListener('click', () => {
      cadWebglRenderer?.zoomOut();
    });
    stageHost.querySelector('[data-zoom="fit"]')?.addEventListener('click', () => {
      focusedLayer = null;
      cadWebglRenderer?.clearLayerFocus();
      syncFocusUi();
    });
    stageHost.querySelectorAll('[data-action="reload-compare-canvas"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        cadWebglRenderer?.reloadCanvas();
      });
    });

    syncFocusUi();
  }

  // ── Renderizador PDF Diff (Sobreposição / Diff / Lado a lado) ─────────────

  async function renderPdfComparisonStage(): Promise<void> {
    if (!pdfSession) return;
    const session = pdfSession;

    showBusy('Renderizando comparação de PDF', `Página ${pdfPage} de ${session.maxPages}`);
    try {
      const rendered = await session.renderPage(pdfPage, 1.25);

      stageHost.innerHTML = `
        <div class="compare-summary-grid">
          <div class="compare-kpi">
            <span class="compare-kpi__label">Página comparada</span>
            <strong class="compare-kpi__value">${pdfPage} / ${session.maxPages}</strong>
          </div>
          <div class="compare-kpi ${rendered.changedPercent > 0.5 ? 'compare-kpi--removed' : 'compare-kpi--added'}">
            <span class="compare-kpi__label">Diferença visual estimada</span>
            <strong class="compare-kpi__value">${rendered.changedPercent.toFixed(1)}%</strong>
          </div>
          <div class="compare-kpi">
            <span class="compare-kpi__label">Páginas Base</span>
            <strong class="compare-kpi__value">${session.basePageCount}</strong>
          </div>
          <div class="compare-kpi">
            <span class="compare-kpi__label">Páginas Alvo</span>
            <strong class="compare-kpi__value">${session.targetPageCount}</strong>
          </div>
        </div>

        <div class="compare-toolbar">
          <button type="button" class="compare-btn" data-pdf-nav="prev" ${pdfPage <= 1 ? 'disabled' : ''}>◀ Anterior</button>
          <span class="compare-page-label">Página ${pdfPage} de ${session.maxPages}</span>
          <button type="button" class="compare-btn" data-pdf-nav="next" ${pdfPage >= session.maxPages ? 'disabled' : ''}>Próxima ▶</button>

          <div class="compare-mode-group">
            <button type="button" class="compare-btn ${pdfMode === 'overlay' ? 'is-active' : ''}" data-pdf-mode="overlay">Sobreposição</button>
            <button type="button" class="compare-btn ${pdfMode === 'diff' ? 'is-active' : ''}" data-pdf-mode="diff">Destaque Diff</button>
            <button type="button" class="compare-btn ${pdfMode === 'side-by-side' ? 'is-active' : ''}" data-pdf-mode="side-by-side">Lado a lado</button>
          </div>

          <label class="compare-opacity-control" ${pdfMode === 'overlay' ? '' : 'hidden'}>
            <span>Opacidade Alvo:</span>
            <input type="range" min="0" max="100" value="${Math.round(pdfOpacity * 100)}" data-role="pdf-opacity" />
            <span data-role="pdf-opacity-val">${Math.round(pdfOpacity * 100)}%</span>
          </label>
        </div>

        <div class="compare-pdf-stage" data-role="pdf-stage"></div>
      `;

      const pdfStage = stageHost.querySelector<HTMLElement>('[data-role="pdf-stage"]');
      if (pdfStage) {
        if (pdfMode === 'overlay') {
          const stack = document.createElement('div');
          stack.className = 'compare-pdf-overlay-stack';
          stack.style.width = `${rendered.width}px`;
          stack.style.height = `${rendered.height}px`;

          rendered.baseCanvas.className = 'compare-pdf-canvas compare-pdf-canvas--base';
          rendered.targetCanvas.className = 'compare-pdf-canvas compare-pdf-canvas--target';
          rendered.targetCanvas.style.opacity = String(pdfOpacity);

          stack.appendChild(rendered.baseCanvas);
          stack.appendChild(rendered.targetCanvas);
          pdfStage.appendChild(stack);
        } else if (pdfMode === 'diff') {
          const wrap = document.createElement('div');
          wrap.className = 'compare-pdf-diff-wrap';
          const legend = document.createElement('div');
          legend.className = 'compare-pdf-legend';
          legend.innerHTML =
            '<span class="legend-dot legend-dot--removed"></span> Removido (Base) &nbsp;&nbsp; <span class="legend-dot legend-dot--added"></span> Adicionado (Alvo) &nbsp;&nbsp; <span class="legend-dot legend-dot--unchanged"></span> Inalterado';
          rendered.diffCanvas.className = 'compare-pdf-canvas';
          wrap.appendChild(legend);
          wrap.appendChild(rendered.diffCanvas);
          pdfStage.appendChild(wrap);
        } else {
          const grid = document.createElement('div');
          grid.className = 'compare-pdf-side-grid';

          const leftPane = document.createElement('div');
          leftPane.className = 'compare-pdf-side-pane';
          leftPane.innerHTML = `<div class="compare-pdf-side-header">Base: ${escapeHtml(session.baseName)} ${rendered.baseMissing ? '(Página ausente)' : ''}</div>`;
          const leftScroll = document.createElement('div');
          leftScroll.className = 'compare-pdf-side-scroll';
          rendered.baseCanvas.className = 'compare-pdf-canvas';
          leftScroll.appendChild(rendered.baseCanvas);
          leftPane.appendChild(leftScroll);

          const rightPane = document.createElement('div');
          rightPane.className = 'compare-pdf-side-pane';
          rightPane.innerHTML = `<div class="compare-pdf-side-header">Alvo: ${escapeHtml(session.targetName)} ${rendered.targetMissing ? '(Página ausente)' : ''}</div>`;
          const rightScroll = document.createElement('div');
          rightScroll.className = 'compare-pdf-side-scroll';
          rendered.targetCanvas.className = 'compare-pdf-canvas';
          rightScroll.appendChild(rendered.targetCanvas);
          rightPane.appendChild(rightScroll);

          // Sincronização de scroll entre Base e Alvo
          let syncing = false;
          leftScroll.addEventListener('scroll', () => {
            if (syncing) return;
            syncing = true;
            rightScroll.scrollTop = leftScroll.scrollTop;
            rightScroll.scrollLeft = leftScroll.scrollLeft;
            syncing = false;
          });
          rightScroll.addEventListener('scroll', () => {
            if (syncing) return;
            syncing = true;
            leftScroll.scrollTop = rightScroll.scrollTop;
            leftScroll.scrollLeft = rightScroll.scrollLeft;
            syncing = false;
          });

          grid.appendChild(leftPane);
          grid.appendChild(rightPane);
          pdfStage.appendChild(grid);
        }
      }

      stageHost.querySelector('[data-pdf-nav="prev"]')?.addEventListener('click', () => {
        if (pdfPage > 1) {
          pdfPage -= 1;
          void renderPdfComparisonStage();
        }
      });
      stageHost.querySelector('[data-pdf-nav="next"]')?.addEventListener('click', () => {
        if (pdfPage < session.maxPages) {
          pdfPage += 1;
          void renderPdfComparisonStage();
        }
      });

      stageHost.querySelectorAll<HTMLButtonElement>('[data-pdf-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          pdfMode = btn.dataset.pdfMode as PdfCompareMode;
          void renderPdfComparisonStage();
        });
      });

      const opacityInput = stageHost.querySelector<HTMLInputElement>('[data-role="pdf-opacity"]');
      const opacityVal = stageHost.querySelector<HTMLElement>('[data-role="pdf-opacity-val"]');
      opacityInput?.addEventListener('input', () => {
        const pct = Number(opacityInput.value);
        pdfOpacity = pct / 100;
        if (opacityVal) opacityVal.textContent = `${pct}%`;
        const targetCanvas = stageHost.querySelector<HTMLElement>('.compare-pdf-canvas--target');
        if (targetCanvas) targetCanvas.style.opacity = String(pdfOpacity);
      });
    } finally {
      hideBusy();
    }
  }

  function renderEmptyState(): void {
    stageHost.innerHTML = `
      <div class="compare-empty-state">
        <h3>Comparativo de Revisões (Rev A ↔ Rev B)</h3>
        <p>Selecione duas revisões de uma prancha no servidor ou dois arquivos locais (<code>.dxf</code> ou <code>.pdf</code>) para visualizar diferenças geométricas por camada ou sobreposição de páginas PDF.</p>
      </div>
    `;
  }

  renderControls();
  renderEmptyState();

  return {
    setObraContext(obraId: string | null, obraLabel = ''): void {
      const changed = obraId !== activeObraId;
      activeObraId = obraId;
      activeObraLabel = obraLabel;
      if (changed) {
        selectedDocId = '';
        revisions = [];
        baseRevId = '';
        targetRevId = '';
      }
      void loadDocumentsForObra();
    },

    async openPreset(preset: {
      obraId?: string | null;
      documentId?: string | null;
      baseRevisionId?: string | null;
      targetRevisionId?: string | null;
    }): Promise<void> {
      sourceMode = 'server';
      if (preset.obraId) {
        activeObraId = preset.obraId;
      }
      await loadDocumentsForObra();
      if (preset.documentId && documents.some((d) => d.id === preset.documentId)) {
        selectedDocId = preset.documentId;
        await loadDocumentRevisions(selectedDocId);
      }
      if (preset.baseRevisionId && revisions.some((r) => r.id === preset.baseRevisionId)) {
        baseRevId = preset.baseRevisionId;
      }
      if (preset.targetRevisionId && revisions.some((r) => r.id === preset.targetRevisionId)) {
        targetRevId = preset.targetRevisionId;
      }
      renderControls();
      if (baseRevId && targetRevId && baseRevId !== targetRevId) {
        await runServerComparison();
      }
    },

    async refresh(): Promise<void> {
      await loadDocumentsForObra();
    },

    destroy(): void {
      void clearPreviousResults();
      container.innerHTML = '';
    },
  };
}
