import { ApiError } from '../api/client'
import { can } from '../auth/permissions'
import {
  createDiscipline,
  createDocument,
  createObra,
  fetchDocumentWithRevisions,
  formatRevisionStatusLabel,
  listDisciplines,
  listDocuments,
  listObras,
  submitRevisionForReview,
  uploadRevision,
  type ActiveRevisionContext,
  type DisciplineItem,
  type DocumentItem,
  type ObraItem,
  type PlatformUser,
  type RevisionItem
} from '../api/revisionsApi'

export interface PlatformPanelOptions {
  onOpenRevision: (context: ActiveRevisionContext) => void | Promise<void>
  onOpenQr: (context: ActiveRevisionContext) => void
  onStatusMessage?: (message: string) => void
}

export interface PlatformPanelController {
  element: HTMLElement
  setAuthenticatedUser: (user: PlatformUser | null) => Promise<void>
  setActiveRevisionId: (revisionId: string | null) => void
  openRevisionById: (documentId: string, revisionId: string) => Promise<void>
  dispose: () => void
}

type ActiveFormKind = 'none' | 'obra' | 'document' | 'revision'

function getErrorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    return error.message
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message
  }
  return fallback
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function suggestNextRevLabel(revs: readonly RevisionItem[]): string {
  if (revs.length === 0) return 'R00'
  const maxSeq = revs.reduce((acc, r) => Math.max(acc, Number(r.seq_number) || 0), -1)
  return `R${String(maxSeq + 1).padStart(2, '0')}`
}

/**
 * Sidebar panel ("Projetos") connecting the CAD/PDF/BIM viewer to the API:
 * - JWT login / logout with persisted session restoration
 * - Full CRUD & upload workflow for Obras, Disciplines, Documents and Revisions
 *   (.dwg, .dxf, .pdf, .ifc) with role-aware controls (admin / projetista)
 * - Draft submission ("Enviar para Verificação") and direct viewer opening
 */
export function createPlatformPanel(options: PlatformPanelOptions): PlatformPanelController {
  const section = document.createElement('section')
  section.className = 'panel-card panel-card--grow platform-panel'
  section.dataset.role = 'platform-panel'

  section.innerHTML = `
    <div class="panel-card__header">
      <h2 class="panel-card__title">Projetos (API)</h2>
      <span class="panel-card__badge" data-role="platform-auth-badge">Offline</span>
    </div>

    <div class="platform-workspace" data-role="platform-workspace" hidden>
      <div class="platform-user-bar">
        <div class="platform-user-bar__info">
          <span class="platform-user-bar__name" data-role="platform-user-name">—</span>
          <span class="platform-user-bar__role" data-role="platform-user-role">—</span>
        </div>
        <div class="platform-user-bar__actions">
          <button type="button" class="layers-dock__btn" data-action="platform-refresh" title="Atualizar lista de obras e revisões">
            Atualizar
          </button>
        </div>
      </div>

      <p class="platform-error" data-role="platform-error" hidden></p>
      <p class="platform-success" data-role="platform-success" hidden></p>

      <div class="platform-selectors">
        <div class="platform-field">
          <div class="platform-field__header">
            <span class="platform-field__label">Obra</span>
            <button
              type="button"
              class="platform-mini-btn"
              data-action="platform-new-obra"
              title="Cadastrar nova obra"
              hidden
            >
              + Nova Obra
            </button>
          </div>
          <select class="platform-select" data-role="platform-obra-select"></select>
        </div>

        <label class="platform-field">
          <span class="platform-field__label">Disciplina (filtro)</span>
          <select class="platform-select" data-role="platform-discipline-select"></select>
        </label>

        <div class="platform-field">
          <div class="platform-field__header">
            <span class="platform-field__label">Prancha / Documento</span>
            <button
              type="button"
              class="platform-mini-btn"
              data-action="platform-new-doc"
              title="Cadastrar nova prancha ou documento na obra"
              hidden
            >
              + Nova Prancha
            </button>
          </div>
          <select class="platform-select" data-role="platform-document-select"></select>
        </div>
      </div>

      <div class="platform-form-drawer" data-role="platform-form-drawer" hidden></div>

      <div class="platform-revisions">
        <div class="quantity-group-section__header">
          <span class="quantity-group-section__title">Revisões</span>
          <div class="platform-rev-header-actions">
            <button
              type="button"
              class="platform-mini-btn platform-mini-btn--primary"
              data-action="platform-new-rev"
              title="Enviar nova revisão (.dwg, .dxf, .pdf, .ifc)"
              hidden
            >
              + Nova Revisão
            </button>
            <span class="quantity-group-section__count" data-role="platform-revisions-count">0</span>
          </div>
        </div>
        <ul class="platform-revisions__list" data-role="platform-revisions-list"></ul>
      </div>
    </div>
  `

  const authBadge = section.querySelector<HTMLSpanElement>('[data-role="platform-auth-badge"]')!

  const workspaceEl = section.querySelector<HTMLDivElement>('[data-role="platform-workspace"]')!
  const userNameEl = section.querySelector<HTMLSpanElement>('[data-role="platform-user-name"]')!
  const userRoleEl = section.querySelector<HTMLSpanElement>('[data-role="platform-user-role"]')!
  const refreshBtn = section.querySelector<HTMLButtonElement>('[data-action="platform-refresh"]')!
  const workspaceErrorEl = section.querySelector<HTMLParagraphElement>('[data-role="platform-error"]')!
  const workspaceSuccessEl = section.querySelector<HTMLParagraphElement>('[data-role="platform-success"]')!

  const newObraBtn = section.querySelector<HTMLButtonElement>('[data-action="platform-new-obra"]')!
  const newDocBtn = section.querySelector<HTMLButtonElement>('[data-action="platform-new-doc"]')!
  const newRevBtn = section.querySelector<HTMLButtonElement>('[data-action="platform-new-rev"]')!
  const formDrawerEl = section.querySelector<HTMLDivElement>('[data-role="platform-form-drawer"]')!

  const obraSelect = section.querySelector<HTMLSelectElement>('[data-role="platform-obra-select"]')!
  const disciplineSelect = section.querySelector<HTMLSelectElement>('[data-role="platform-discipline-select"]')!
  const documentSelect = section.querySelector<HTMLSelectElement>('[data-role="platform-document-select"]')!
  const revisionsCountEl = section.querySelector<HTMLSpanElement>('[data-role="platform-revisions-count"]')!
  const revisionsListEl = section.querySelector<HTMLUListElement>('[data-role="platform-revisions-list"]')!

  let currentUser: PlatformUser | null = null
  let obras: ObraItem[] = []
  let disciplines: DisciplineItem[] = []
  let documents: DocumentItem[] = []
  let selectedDoc: DocumentItem | null = null
  let revisions: RevisionItem[] = []
  let activeRevisionId: string | null = null
  let activeForm: ActiveFormKind = 'none'
  let showQuickDiscipline = false

  const canWrite = (): boolean => {
    if (!currentUser) return false
    return currentUser.role === 'admin' || currentUser.role === 'projetista'
  }

  const setWorkspaceError = (msg: string | null): void => {
    workspaceErrorEl.hidden = !msg
    workspaceErrorEl.textContent = msg ?? ''
    if (msg) {
      workspaceSuccessEl.hidden = true
    }
  }

  const setWorkspaceSuccess = (msg: string | null): void => {
    workspaceSuccessEl.hidden = !msg
    workspaceSuccessEl.textContent = msg ?? ''
    if (msg) {
      workspaceErrorEl.hidden = true
    }
  }

  const syncWriteButtons = (): void => {
    const obraId = obraSelect.value || null
    newObraBtn.hidden = !can('manage_obras')
    newDocBtn.hidden = !can('create_document', { obraId })
    newDocBtn.disabled = !obraId
    newRevBtn.hidden = !can('upload_revision', { obraId })
    newRevBtn.disabled = !selectedDoc
  }

  const closeFormDrawer = (): void => {
    activeForm = 'none'
    showQuickDiscipline = false
    formDrawerEl.hidden = true
    formDrawerEl.innerHTML = ''
  }

  const renderFormDrawer = (): void => {
    if (activeForm === 'none') {
      formDrawerEl.hidden = true
      formDrawerEl.innerHTML = ''
      return
    }

    formDrawerEl.hidden = false

    if (activeForm === 'obra') {
      formDrawerEl.innerHTML = `
        <form class="platform-inline-form" data-role="form-create-obra" novalidate>
          <div class="platform-inline-form__title">Nova Obra</div>
          <label class="platform-field">
            <span class="platform-field__label">Código *</span>
            <input type="text" class="layers-dock__filter" data-field="obra-code" placeholder="EX.: OBRA-002" required />
          </label>
          <label class="platform-field">
            <span class="platform-field__label">Nome *</span>
            <input type="text" class="layers-dock__filter" data-field="obra-name" placeholder="Residencial Aurora" required />
          </label>
          <label class="platform-field">
            <span class="platform-field__label">Localização</span>
            <input type="text" class="layers-dock__filter" data-field="obra-location" placeholder="São Paulo - SP" />
          </label>
          <div class="platform-inline-form__actions">
            <button type="button" class="layers-dock__btn" data-action="close-drawer">Cancelar</button>
            <button type="submit" class="btn btn--primary platform-submit-btn" data-role="drawer-submit">Criar Obra</button>
          </div>
        </form>
      `

      const form = formDrawerEl.querySelector<HTMLFormElement>('[data-role="form-create-obra"]')!
      const submitBtn = form.querySelector<HTMLButtonElement>('[data-role="drawer-submit"]')!
      form.querySelector('[data-action="close-drawer"]')?.addEventListener('click', closeFormDrawer)

      form.addEventListener('submit', (e) => {
        e.preventDefault()
        const code = form.querySelector<HTMLInputElement>('[data-field="obra-code"]')!.value.trim()
        const name = form.querySelector<HTMLInputElement>('[data-field="obra-name"]')!.value.trim()
        const location = form.querySelector<HTMLInputElement>('[data-field="obra-location"]')!.value.trim()

        if (!code || !name) {
          setWorkspaceError('Preencha o código e o nome da obra.')
          return
        }

        void (async () => {
          submitBtn.disabled = true
          submitBtn.textContent = 'Salvando...'
          setWorkspaceError(null)
          try {
            const created = await createObra({ code, name, location: location || null })
            closeFormDrawer()
            await loadCatalog(created.id)
            const msg = `Obra ${created.code} — ${created.name} cadastrada com sucesso.`
            setWorkspaceSuccess(msg)
            options.onStatusMessage?.(msg)
          } catch (err) {
            setWorkspaceError(getErrorText(err, 'Falha ao cadastrar nova obra.'))
          } finally {
            submitBtn.disabled = false
            submitBtn.textContent = 'Criar Obra'
          }
        })()
      })
      return
    }

    if (activeForm === 'document') {
      const needsDisc = disciplines.length === 0 || showQuickDiscipline
      const discOptions = disciplines.length
        ? disciplines
            .map(
              (d) =>
                `<option value="${escapeHtml(d.id)}" ${d.id === disciplineSelect.value ? 'selected' : ''}>${escapeHtml(d.code)} — ${escapeHtml(d.name)}</option>`
            )
            .join('')
        : '<option value="">Nenhuma disciplina cadastrada</option>'

      formDrawerEl.innerHTML = `
        <form class="platform-inline-form" data-role="form-create-doc" novalidate>
          <div class="platform-inline-form__title">Nova Prancha / Documento</div>
          <div class="platform-field">
            <div class="platform-field__header">
              <span class="platform-field__label">Disciplina *</span>
              ${
                can('manage_disciplines')
                  ? `<button type="button" class="platform-mini-btn" data-action="toggle-quick-disc">${needsDisc ? 'Fechar nova disciplina' : '+ Disciplina'}</button>`
                  : ''
              }
            </div>
            <select class="platform-select" data-field="doc-discipline">${discOptions}</select>
          </div>
          ${
            needsDisc && can('manage_disciplines')
              ? `
            <div class="platform-subbox" data-role="quick-discipline-box">
              <div class="platform-subbox__title">Cadastro rápido de disciplina</div>
              <div class="platform-subbox__grid">
                <input type="text" class="layers-dock__filter" data-field="disc-code" placeholder="Código (ex.: ELE)" />
                <input type="text" class="layers-dock__filter" data-field="disc-name" placeholder="Nome (ex.: Elétrica)" />
              </div>
              <button type="button" class="layers-dock__btn" data-action="save-quick-disc">Salvar disciplina</button>
            </div>
          `
              : ''
          }
          <label class="platform-field">
            <span class="platform-field__label">Código da prancha *</span>
            <input type="text" class="layers-dock__filter" data-field="doc-code" placeholder="EX.: ARQ-PR-01" required />
          </label>
          <label class="platform-field">
            <span class="platform-field__label">Título *</span>
            <input type="text" class="layers-dock__filter" data-field="doc-title" placeholder="Planta Baixa Térreo" required />
          </label>
          <div class="platform-inline-form__actions">
            <button type="button" class="layers-dock__btn" data-action="close-drawer">Cancelar</button>
            <button type="submit" class="btn btn--primary platform-submit-btn" data-role="drawer-submit">Criar Prancha</button>
          </div>
        </form>
      `

      const form = formDrawerEl.querySelector<HTMLFormElement>('[data-role="form-create-doc"]')!
      const submitBtn = form.querySelector<HTMLButtonElement>('[data-role="drawer-submit"]')!
      form.querySelector('[data-action="close-drawer"]')?.addEventListener('click', closeFormDrawer)

      form.querySelector('[data-action="toggle-quick-disc"]')?.addEventListener('click', () => {
        showQuickDiscipline = !showQuickDiscipline
        renderFormDrawer()
      })

      form.querySelector<HTMLButtonElement>('[data-action="save-quick-disc"]')?.addEventListener('click', (ev) => {
        const btn = ev.currentTarget as HTMLButtonElement
        const dCode = form.querySelector<HTMLInputElement>('[data-field="disc-code"]')?.value.trim() ?? ''
        const dName = form.querySelector<HTMLInputElement>('[data-field="disc-name"]')?.value.trim() ?? ''
        if (!dCode || !dName) {
          setWorkspaceError('Informe código e nome da nova disciplina.')
          return
        }
        void (async () => {
          btn.disabled = true
          btn.textContent = 'Salvando...'
          setWorkspaceError(null)
          try {
            const createdDisc = await createDiscipline({ code: dCode, name: dName })
            disciplines = [...disciplines, createdDisc].sort((a, b) => a.code.localeCompare(b.code))
            const prevDiscFilter = disciplineSelect.value
            disciplineSelect.innerHTML = [
              '<option value="">Todas as disciplinas</option>',
              ...disciplines.map((d) => `<option value="${d.id}">${d.code} — ${d.name}</option>`)
            ].join('')
            disciplineSelect.value = prevDiscFilter
            showQuickDiscipline = false
            renderFormDrawer()
            const sel = formDrawerEl.querySelector<HTMLSelectElement>('[data-field="doc-discipline"]')
            if (sel) sel.value = createdDisc.id
            setWorkspaceSuccess(`Disciplina ${createdDisc.code} — ${createdDisc.name} cadastrada.`)
          } catch (err) {
            setWorkspaceError(getErrorText(err, 'Falha ao cadastrar disciplina.'))
          } finally {
            btn.disabled = false
            btn.textContent = 'Salvar disciplina'
          }
        })()
      })

      form.addEventListener('submit', (e) => {
        e.preventDefault()
        const obraId = obraSelect.value
        const disciplineId = form.querySelector<HTMLSelectElement>('[data-field="doc-discipline"]')!.value
        const code = form.querySelector<HTMLInputElement>('[data-field="doc-code"]')!.value.trim()
        const title = form.querySelector<HTMLInputElement>('[data-field="doc-title"]')!.value.trim()

        if (!obraId) {
          setWorkspaceError('Selecione uma obra antes de criar a prancha.')
          return
        }
        if (!disciplineId) {
          setWorkspaceError('Selecione ou cadastre uma disciplina.')
          return
        }
        if (!code || !title) {
          setWorkspaceError('Preencha o código e o título da prancha.')
          return
        }

        void (async () => {
          submitBtn.disabled = true
          submitBtn.textContent = 'Salvando...'
          setWorkspaceError(null)
          try {
            const created = await createDocument(obraId, { disciplineId, code, title })
            closeFormDrawer()
            if (disciplineSelect.value && disciplineSelect.value !== disciplineId) {
              disciplineSelect.value = ''
            }
            await loadDocumentsForSelection(created.id)
            const msg = `Prancha ${created.code} — ${created.title} criada com sucesso.`
            setWorkspaceSuccess(msg)
            options.onStatusMessage?.(msg)
          } catch (err) {
            setWorkspaceError(getErrorText(err, 'Falha ao criar prancha/documento.'))
          } finally {
            submitBtn.disabled = false
            submitBtn.textContent = 'Criar Prancha'
          }
        })()
      })
      return
    }

    if (activeForm === 'revision' && selectedDoc) {
      const suggestedLabel = suggestNextRevLabel(revisions)
      formDrawerEl.innerHTML = `
        <form class="platform-inline-form" data-role="form-upload-rev" novalidate>
          <div class="platform-inline-form__title">Nova Revisão — ${escapeHtml(selectedDoc.code)}</div>
          <label class="platform-field">
            <span class="platform-field__label">Arquivo (.dwg, .dxf, .pdf, .ifc) *</span>
            <input type="file" class="platform-file-input" data-field="rev-file" accept=".dwg,.dxf,.pdf,.ifc" required />
          </label>
          <label class="platform-field">
            <span class="platform-field__label">Código da Revisão (rev_label)</span>
            <input type="text" class="layers-dock__filter" data-field="rev-label" value="${escapeHtml(suggestedLabel)}" placeholder="R00" />
          </label>
          <label class="platform-field">
            <span class="platform-field__label">Status inicial</span>
            <select class="platform-select" data-field="rev-mode">
              <option value="draft" selected>Salvar como Rascunho (draft)</option>
              <option value="in_review">Enviar para Verificação (in_review)</option>
            </select>
          </label>
          <div class="platform-inline-form__actions">
            <button type="button" class="layers-dock__btn" data-action="close-drawer">Cancelar</button>
            <button type="submit" class="btn btn--primary platform-submit-btn" data-role="drawer-submit">Enviar Revisão</button>
          </div>
        </form>
      `

      const form = formDrawerEl.querySelector<HTMLFormElement>('[data-role="form-upload-rev"]')!
      const submitBtn = form.querySelector<HTMLButtonElement>('[data-role="drawer-submit"]')!
      form.querySelector('[data-action="close-drawer"]')?.addEventListener('click', closeFormDrawer)

      form.addEventListener('submit', (e) => {
        e.preventDefault()
        if (!selectedDoc) return
        const docId = selectedDoc.id
        const fileInput = form.querySelector<HTMLInputElement>('[data-field="rev-file"]')!
        const file = fileInput.files?.[0]
        const revLabel = form.querySelector<HTMLInputElement>('[data-field="rev-label"]')!.value.trim()
        const mode = form.querySelector<HTMLSelectElement>('[data-field="rev-mode"]')!.value

        if (!file) {
          setWorkspaceError('Selecione um arquivo (.dwg, .dxf, .pdf ou .ifc) para enviar.')
          return
        }

        void (async () => {
          submitBtn.disabled = true
          submitBtn.textContent = 'Enviando...'
          setWorkspaceError(null)
          try {
            const uploaded = await uploadRevision(docId, {
              file,
              revLabel: revLabel || undefined,
              submitForReview: mode === 'in_review'
            })
            closeFormDrawer()
            await loadRevisionsForSelectedDoc()
            const statusText = uploaded.status === 'in_review' ? 'enviada para verificação' : 'salva como rascunho'
            const msg = `Revisão ${uploaded.rev_label} (${uploaded.file_name}) ${statusText}.`
            setWorkspaceSuccess(msg)
            options.onStatusMessage?.(msg)
          } catch (err) {
            setWorkspaceError(getErrorText(err, 'Falha ao enviar arquivo da revisão.'))
          } finally {
            submitBtn.disabled = false
            submitBtn.textContent = 'Enviar Revisão'
          }
        })()
      })
    }
  }

  const syncAuthView = (): void => {
    const loggedIn = currentUser !== null
    workspaceEl.hidden = !loggedIn
    if (currentUser) {
      authBadge.textContent = 'Conectado'
      authBadge.className = 'panel-card__badge panel-card__badge--dxf'
      userNameEl.textContent = currentUser.name
      userRoleEl.textContent = currentUser.role
    } else {
      authBadge.textContent = 'Offline'
      authBadge.className = 'panel-card__badge'
      userNameEl.textContent = '—'
      userRoleEl.textContent = '—'
      closeFormDrawer()
    }
    syncWriteButtons()
  }

  const buildRevisionContext = (
    doc: DocumentItem,
    rev: RevisionItem,
    allRevs: readonly RevisionItem[]
  ): ActiveRevisionContext => {
    const obra = obras.find((o) => o.id === doc.obra_id)
    const disc = disciplines.find((d) => d.id === doc.discipline_id)
    const currentRev =
      allRevs.find((r) => r.id === doc.current_revision_id) ??
      allRevs.find((r) => r.status === 'approved') ??
      null

    return {
      obraId: doc.obra_id,
      obraCode: obra?.code ?? 'OBRA',
      obraName: obra?.name ?? '',
      disciplineId: doc.discipline_id,
      disciplineCode: doc.discipline_code || disc?.code || 'DISC',
      documentId: doc.id,
      documentCode: doc.code,
      documentTitle: doc.title,
      revisionId: rev.id,
      revLabel: rev.rev_label,
      status: rev.status,
      fileName: rev.file_name,
      fileSha256: rev.file_sha256,
      qrToken: rev.qr_token,
      currentRevisionId: doc.current_revision_id ?? currentRev?.id ?? null,
      currentRevLabel: currentRev?.rev_label ?? doc.current_rev_label ?? null
    }
  }

  const renderRevisions = (): void => {
    revisionsCountEl.textContent = String(revisions.length)
    syncWriteButtons()
    if (!selectedDoc || revisions.length === 0) {
      revisionsListEl.innerHTML = `<li class="panel-placeholder">Nenhuma revisão disponível para este documento.${canWrite() && selectedDoc ? ' Clique em "+ Nova Revisão" para enviar um arquivo.' : ''}</li>`
      return
    }

    const obraId = selectedDoc?.obra_id ?? obraSelect.value ?? null
    const canSubmit = can('submit_revision', { obraId })
    const fragment = document.createDocumentFragment()
    for (const rev of revisions) {
      const li = document.createElement('li')
      li.className = `platform-rev-item${rev.id === activeRevisionId ? ' platform-rev-item--active' : ''}`
      li.dataset.role = 'platform-revision-item'
      li.dataset.revisionId = rev.id
      li.dataset.revisionStatus = rev.status

      const statusLabel = formatRevisionStatusLabel(rev.status)
      const isDraft = rev.status === 'draft'
      const draftActionsHtml =
        isDraft && canSubmit
          ? `
            <button type="button" class="layers-dock__btn platform-btn--accent" data-action="platform-submit-rev" data-rev-id="${rev.id}">
              Enviar para Verificação
            </button>
            <button type="button" class="layers-dock__btn" data-action="platform-replace-rev" data-rev-id="${rev.id}">
              Substituir / Nova Revisão
            </button>
          `
          : ''

      li.innerHTML = `
        <div class="platform-rev-item__top">
          <span class="platform-rev-item__label">${escapeHtml(rev.rev_label)}</span>
          <span class="rev-status-pill rev-status-pill--${rev.status}">${escapeHtml(statusLabel)}</span>
        </div>
        <div class="platform-rev-item__file" title="${escapeHtml(rev.file_name)}">${escapeHtml(rev.file_name)}</div>
        <div class="platform-rev-item__actions">
          <button type="button" class="layers-dock__btn" data-action="platform-open-rev" data-rev-id="${rev.id}">
            Abrir no Visualizador
          </button>
          <button type="button" class="layers-dock__btn" data-action="platform-qr-rev" data-rev-id="${rev.id}">
            QR / Vigência
          </button>
          ${draftActionsHtml}
        </div>
      `
      fragment.appendChild(li)
    }
    revisionsListEl.replaceChildren(fragment)
  }

  const loadRevisionsForSelectedDoc = async (): Promise<void> => {
    const docId = documentSelect.value
    if (!docId) {
      selectedDoc = null
      revisions = []
      renderRevisions()
      return
    }

    try {
      setWorkspaceError(null)
      const data = await fetchDocumentWithRevisions(docId)
      selectedDoc = data.document
      revisions = data.revisions
      renderRevisions()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setWorkspaceError(getErrorText(err, 'Falha ao carregar revisões do documento.'))
    }
  }

  const loadDocumentsForSelection = async (selectDocId?: string): Promise<void> => {
    const obraId = obraSelect.value
    const disciplineId = disciplineSelect.value || undefined
    syncWriteButtons()
    if (!obraId) {
      documents = []
      documentSelect.innerHTML = '<option value="">Nenhuma prancha</option>'
      selectedDoc = null
      revisions = []
      renderRevisions()
      return
    }

    try {
      setWorkspaceError(null)
      documents = await listDocuments(obraId, disciplineId)
      if (documents.length === 0) {
        documentSelect.innerHTML = '<option value="">Nenhuma prancha encontrada</option>'
        selectedDoc = null
        revisions = []
        renderRevisions()
        return
      }

      const targetDocId = selectDocId ?? documentSelect.value
      documentSelect.innerHTML = documents
        .map(
          (doc) =>
            `<option value="${doc.id}">${escapeHtml(doc.code)} — ${escapeHtml(doc.title)}</option>`
        )
        .join('')
      if (targetDocId && documents.some((d) => d.id === targetDocId)) {
        documentSelect.value = targetDocId
      }
      await loadRevisionsForSelectedDoc()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setWorkspaceError(getErrorText(err, 'Falha ao listar documentos da obra.'))
    }
  }

  const loadCatalog = async (selectObraId?: string): Promise<void> => {
    try {
      setWorkspaceError(null)
      const [loadedObras, loadedDisciplines] = await Promise.all([
        listObras(),
        listDisciplines()
      ])
      obras = loadedObras
      disciplines = loadedDisciplines

      const targetObraId = selectObraId ?? obraSelect.value
      obraSelect.innerHTML =
        obras.length > 0
          ? obras.map((o) => `<option value="${o.id}">${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`).join('')
          : '<option value="">Nenhuma obra vinculada</option>'
      if (targetObraId && obras.some((o) => o.id === targetObraId)) {
        obraSelect.value = targetObraId
      }

      const prevDiscId = disciplineSelect.value
      disciplineSelect.innerHTML = [
        '<option value="">Todas as disciplinas</option>',
        ...disciplines.map((d) => `<option value="${d.id}">${escapeHtml(d.code)} — ${escapeHtml(d.name)}</option>`)
      ].join('')
      if (prevDiscId && disciplines.some((d) => d.id === prevDiscId)) {
        disciplineSelect.value = prevDiscId
      }

      await loadDocumentsForSelection()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setWorkspaceError(getErrorText(err, 'Falha ao carregar obras e disciplinas.'))
    }
  }

  const setAuthenticatedUser = async (user: PlatformUser | null): Promise<void> => {
    currentUser = user
    if (!user) {
      obras = []
      documents = []
      selectedDoc = null
      revisions = []
      activeRevisionId = null
      closeFormDrawer()
      syncAuthView()
      renderRevisions()
      return
    }
    syncAuthView()
    await loadCatalog()
  }

  const handleSubmitDraftRevision = async (revId: string, btn: HTMLButtonElement): Promise<void> => {
    btn.disabled = true
    const originalText = btn.textContent
    btn.textContent = 'Enviando...'
    setWorkspaceError(null)
    try {
      const updated = await submitRevisionForReview(revId)
      await loadRevisionsForSelectedDoc()
      const msg = `Revisão ${updated.rev_label} enviada para verificação (Em análise).`
      setWorkspaceSuccess(msg)
      options.onStatusMessage?.(msg)
    } catch (err) {
      setWorkspaceError(getErrorText(err, 'Falha ao enviar revisão para verificação.'))
    } finally {
      btn.disabled = false
      btn.textContent = originalText
    }
  }

  const handleRevisionsClick = (event: MouseEvent): void => {
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target || !selectedDoc) {
      return
    }
    const openBtn = target.closest<HTMLButtonElement>('[data-action="platform-open-rev"]')
    if (openBtn?.dataset.revId) {
      void openRevisionById(selectedDoc.id, openBtn.dataset.revId)
      return
    }
    const qrBtn = target.closest<HTMLButtonElement>('[data-action="platform-qr-rev"]')
    if (qrBtn?.dataset.revId) {
      const rev = revisions.find((r) => r.id === qrBtn.dataset.revId)
      if (rev) {
        options.onOpenQr(buildRevisionContext(selectedDoc, rev, revisions))
      }
      return
    }
    const submitBtn = target.closest<HTMLButtonElement>('[data-action="platform-submit-rev"]')
    if (submitBtn?.dataset.revId) {
      void handleSubmitDraftRevision(submitBtn.dataset.revId, submitBtn)
      return
    }
    const replaceBtn = target.closest<HTMLButtonElement>('[data-action="platform-replace-rev"]')
    if (replaceBtn?.dataset.revId) {
      activeForm = 'revision'
      renderFormDrawer()
      formDrawerEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
  }

  const openRevisionById = async (documentId: string, revisionId: string): Promise<void> => {
    if (!currentUser) {
      return
    }
    try {
      const data = await fetchDocumentWithRevisions(documentId)
      selectedDoc = data.document
      revisions = data.revisions
      if (documents.some((d) => d.id === documentId)) {
        documentSelect.value = documentId
      }
      renderRevisions()
      const targetRev = revisions.find((r) => r.id === revisionId)
      if (targetRev) {
        await options.onOpenRevision(buildRevisionContext(data.document, targetRev, revisions))
      }
    } catch (err) {
      setWorkspaceError(getErrorText(err, 'Falha ao abrir revisão solicitada.'))
    }
  }

  const onObraChange = (): void => {
    closeFormDrawer()
    setWorkspaceSuccess(null)
    void loadDocumentsForSelection()
  }
  const onDisciplineChange = (): void => {
    closeFormDrawer()
    void loadDocumentsForSelection()
  }
  const onDocumentChange = (): void => {
    closeFormDrawer()
    void loadRevisionsForSelectedDoc()
  }
  const onRefreshClick = (): void => {
    setWorkspaceSuccess(null)
    void loadCatalog()
  }
  const onNewObraClick = (): void => {
    setWorkspaceError(null)
    setWorkspaceSuccess(null)
    activeForm = activeForm === 'obra' ? 'none' : 'obra'
    renderFormDrawer()
  }
  const onNewDocClick = (): void => {
    setWorkspaceError(null)
    setWorkspaceSuccess(null)
    activeForm = activeForm === 'document' ? 'none' : 'document'
    showQuickDiscipline = disciplines.length === 0
    renderFormDrawer()
  }
  const onNewRevClick = (): void => {
    setWorkspaceError(null)
    setWorkspaceSuccess(null)
    activeForm = activeForm === 'revision' ? 'none' : 'revision'
    renderFormDrawer()
  }

  obraSelect.addEventListener('change', onObraChange)
  disciplineSelect.addEventListener('change', onDisciplineChange)
  documentSelect.addEventListener('change', onDocumentChange)
  refreshBtn.addEventListener('click', onRefreshClick)
  newObraBtn.addEventListener('click', onNewObraClick)
  newDocBtn.addEventListener('click', onNewDocClick)
  newRevBtn.addEventListener('click', onNewRevClick)
  revisionsListEl.addEventListener('click', handleRevisionsClick)

  syncAuthView()

  return {
    element: section,
    setAuthenticatedUser,
    setActiveRevisionId: (revisionId) => {
      activeRevisionId = revisionId
      renderRevisions()
    },
    openRevisionById,
    dispose: () => {
      obraSelect.removeEventListener('change', onObraChange)
      disciplineSelect.removeEventListener('change', onDisciplineChange)
      documentSelect.removeEventListener('change', onDocumentChange)
      refreshBtn.removeEventListener('click', onRefreshClick)
      newObraBtn.removeEventListener('click', onNewObraClick)
      newDocBtn.removeEventListener('click', onNewDocClick)
      newRevBtn.removeEventListener('click', onNewRevClick)
      revisionsListEl.removeEventListener('click', handleRevisionsClick)
      section.remove()
    }
  }
}
