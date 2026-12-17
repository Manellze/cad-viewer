/**
 * adminView.ts — Tela Administrativa Completa ("Administração", exclusiva para `admin`).
 *
 * Estruturada em 3 abas internas:
 *  1. Obras: busca/filtro, "+ Nova Obra" (com 31 pastas padrão), edição e visualização de pastas.
 *  2. Usuários: busca, "+ Novo Usuário", edição (nome/papel/ativo/redefinir senha) e "Gerenciar Obras".
 *  3. Permissões por Obra: matriz Usuário ↔ Obras com checkbox "Permitir acesso", papel na obra
 *     (padrão ou override) e escopo "Todas as pastas" vs. "Pastas específicas".
 */

import {
  addObraDistributionRecipient,
  applyObraApprovalRules,
  createAdminUserApi,
  deleteAdminObra,
  deleteAdminUserApi,
  fetchAdminApprovalRules,
  fetchAdminObras,
  fetchAdminSmtpStatus,
  fetchAdminUserObras,
  fetchAdminUsers,
  fetchGlobalAuditLogs,
  fetchObraDistributionList,
  removeDistributionRecipient,
  saveAdminUserObras,
  sendAdminSmtpTest,
  updateAdminUserApi,
  type AdminApprovalRuleRow,
  type AdminDistributionRow,
  type AdminEmailLogRow,
  type AdminObraSummary,
  type AdminSmtpStatus,
  type AdminUserObraPermissionRow,
  type AdminUserSummary
} from '../api/adminApi'
import { ApiError } from '../api/client'
import {
  createObra,
  listObraFolders,
  updateObra,
  updateObraFolder,
  type ObraFolderItem,
  type PlatformUserRole
} from '../api/revisionsApi'
import { getPermissionUser } from '../auth/permissions'

export interface AdminViewOptions {
  onObrasMutated?: () => Promise<void>
  onSelectObra?: (obraId: string) => void
  onStatusMessage?: (message: string) => void
}

export interface AdminViewController {
  element: HTMLElement
  load: () => Promise<void>
  clear: () => void
  dispose: () => void
}

type AdminTab = 'obras' | 'users' | 'permissions' | 'approvals' | 'distribution' | 'audit'

const ALL_ROLES: readonly PlatformUserRole[] = [
  'admin',
  'projetista',
  'verificador',
  'aprovador',
  'obra',
  'orcamento',
  'leitor'
]

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function createAdminView(options: AdminViewOptions = {}): AdminViewController {
  const root = document.createElement('section')
  root.className = 'p2-view admin-panel-view'
  root.dataset.role = 'admin-view'

  root.innerHTML = `
    <div class="auth-view-stack">
      <section class="context-strip" aria-label="Contexto da Administração">
        <div class="context-strip-left">
          <span class="context-label">Obra</span>
          <select class="pm-filter-select auth-obra-select" data-role="adm-context-obra-select" aria-label="Selecionar obra"></select>
          <button type="button" class="btn-ghost-tech" data-action="adm-refresh">
            <span>↻</span>
            <span>Atualizar</span>
          </button>
        </div>
        <div class="context-strip-left">
          <span class="context-strip-title">Administração — Obras, Usuários, Permissões, Alçadas e Auditoria</span>
        </div>
      </section>

      <section class="pm-page-header" aria-labelledby="adminViewHeading">
        <span class="corner-tick corner-tick--tl"></span>
        <span class="corner-tick corner-tick--tr"></span>
        <span class="corner-tick corner-tick--bl"></span>
        <span class="corner-tick corner-tick--br"></span>

        <div class="pm-page-title-block">
          <div class="pm-page-kicker">
            <span>GOVERNANÇA CORPORATIVA • RBAC &amp; TRILHA DE AUDITORIA</span>
          </div>
          <h1 id="adminViewHeading" class="pm-page-title">Administração &amp; Governança</h1>
          <p class="pm-page-subtitle">Gerencie empreendimentos, perfis de acesso, matrizes de alçada técnica, distribuição e logs.</p>
        </div>

        <div class="admin-subtabs-row">
          <div class="sub-tabs-bar" role="tablist" aria-label="Abas de Administração">
            <button type="button" class="sub-tab-btn is-active" role="tab" data-admin-tab="obras" aria-selected="true">Obras</button>
            <button type="button" class="sub-tab-btn" role="tab" data-admin-tab="users" aria-selected="false">Usuários</button>
            <button type="button" class="sub-tab-btn" role="tab" data-admin-tab="permissions" aria-selected="false">Permissões por Obra/Pasta</button>
            <button type="button" class="sub-tab-btn" role="tab" data-admin-tab="approvals" aria-selected="false">Alçadas de Aprovação</button>
            <button type="button" class="sub-tab-btn" role="tab" data-admin-tab="distribution" aria-selected="false">Listas de Distribuição</button>
            <button type="button" class="sub-tab-btn" role="tab" data-admin-tab="audit" aria-selected="false">Auditoria Global</button>
          </div>
        </div>
      </section>

      <p class="auth-feedback" data-role="admin-error" hidden></p>
      <div class="draft-notice-bar" data-role="admin-success" hidden>
        <div class="draft-notice-bar__left">
          <span class="btn-dot"></span>
          <span data-role="admin-success-text"></span>
        </div>
        <span class="status-badge status-badge--active">CONCLUÍDO</span>
      </div>

      <div class="admin-tab-body" data-role="admin-tab-body"></div>
    </div>
  `

  const contextObraSelect = root.querySelector<HTMLSelectElement>('[data-role="adm-context-obra-select"]')!
  const refreshBtn = root.querySelector<HTMLButtonElement>('[data-action="adm-refresh"]')!
  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="admin-error"]')!
  const successEl = root.querySelector<HTMLDivElement>('[data-role="admin-success"]')!
  const successTextEl = root.querySelector<HTMLSpanElement>('[data-role="admin-success-text"]')!
  const bodyEl = root.querySelector<HTMLDivElement>('[data-role="admin-tab-body"]')!

  let activeTab: AdminTab = 'obras'
  let obras: AdminObraSummary[] = []
  let users: AdminUserSummary[] = []

  // Estado Aba Obras
  let obraSearch = ''
  let obraStatusFilter = ''
  let showNewObraForm = false
  let editingObraId: string | null = null
  let expandedFoldersObraId: string | null = null
  let deletingObra: AdminObraSummary | null = null
  const foldersCache = new Map<string, ObraFolderItem[]>()

  // Estado Aba Usuários
  let userSearch = ''
  let showNewUserForm = false
  let newUserMode: 'google_invite' | 'password' = 'google_invite'
  let editingUserId: string | null = null
  let deletingUser: AdminUserSummary | null = null

  // Estado Aba Permissões por Obra
  let selectedPermUserId: string = ''
  let permUserMeta: { id: string; name: string; email: string; role: PlatformUserRole } | null = null
  let permRows: AdminUserObraPermissionRow[] = []

  // Estado Abas 4, 5, 6 (Alçadas, Distribuição, Auditoria Global)
  let govObraId = ''
  let approvalRules: AdminApprovalRuleRow[] = []
  let distRows: AdminDistributionRow[] = []
  let smtpStatus: AdminSmtpStatus | null = null
  let emailLogs: AdminEmailLogRow[] = []
  let auditActionFilter = ''
  let auditRows: Array<{
    id: string
    actor_name: string | null
    actor_email: string | null
    action: string
    obra_id: string | null
    metadata: Record<string, unknown>
    created_at: string
  }> = []

  const setError = (msg: string | null): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
    if (msg) successEl.hidden = true
  }

  const setSuccess = (msg: string | null): void => {
    successEl.hidden = !msg
    successTextEl.textContent = msg ?? ''
    if (msg) errorEl.hidden = true
  }

  const renderContextObraSelect = (): void => {
    contextObraSelect.innerHTML =
      obras.length > 0
        ? obras
            .map(
              (o) =>
                `<option value="${escapeHtml(o.id)}"${o.id === govObraId ? ' selected' : ''}>${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`
            )
            .join('')
        : '<option value="">Nenhuma obra cadastrada</option>'
    if (govObraId && obras.some((o) => o.id === govObraId)) {
      contextObraSelect.value = govObraId
    }
  }

  const getObraStatusBadge = (status: string): string => {
    const normalized = status.trim().toLowerCase()
    if (normalized === 'ativa' || normalized === 'active') {
      return '<span class="status-badge status-badge--active">● ATIVA</span>'
    }
    if (normalized === 'pausada') {
      return '<span class="status-badge status-badge--paused">● PAUSADA</span>'
    }
    return `<span class="status-badge status-badge--info">● ${escapeHtml(status.toUpperCase())}</span>`
  }

  const getRoleBadge = (role: string): string => {
    const upper = escapeHtml(role.toUpperCase())
    return role === 'admin'
      ? `<span class="rev-pill">${upper}</span>`
      : `<span class="stage-pill">${upper}</span>`
  }

  const syncTabButtons = (): void => {
    root.querySelectorAll<HTMLButtonElement>('[data-admin-tab]').forEach((btn) => {
      const selected = btn.dataset.adminTab === activeTab
      btn.classList.toggle('is-active', selected)
      btn.setAttribute('aria-selected', String(selected))
    })
  }

  // ── Aba 1: Obras ──────────────────────────────────────────────────────────

  const renderObrasTab = (): void => {
    const needle = obraSearch.trim().toLowerCase()
    const filtered = obras.filter((o) => {
      if (obraStatusFilter && o.status.toLowerCase() !== obraStatusFilter) return false
      if (needle) {
        const hay = `${o.code} ${o.name} ${o.location ?? ''}`.toLowerCase()
        if (!hay.includes(needle)) return false
      }
      return true
    })

    const newObraFormHtml = showNewObraForm
      ? `
      <form class="folders-section-card admin-inline-card" data-role="adm-new-obra-form" novalidate>
        <div class="folders-toolbar">
          <span class="folders-count-label">NOVA OBRA (COM 31 PASTAS PADRÃO)</span>
          <button type="button" class="btn-ghost-tech admin-toolbar-btn" data-action="adm-cancel-new-obra">Fechar</button>
        </div>
        <div class="param-form-grid">
          <div class="param-field">
            <label>Código (opcional)</label>
            <input type="text" class="param-input" data-field="code" placeholder="Auto ou ex.: OBRA-001" />
          </div>
          <div class="param-field">
            <label>Nome da Obra *</label>
            <input type="text" class="param-input param-input--sans" data-field="name" placeholder="Residencial Mirante" required />
          </div>
          <div class="param-field">
            <label>Engenheiro Responsável</label>
            <input type="text" class="param-input param-input--sans" data-field="responsibleEngineer" placeholder="Eng. João Silva ou e-mail" />
          </div>
          <div class="param-field">
            <label>Localização</label>
            <input type="text" class="param-input param-input--sans" data-field="location" placeholder="Aracaju-SE" />
          </div>
          <div class="param-field">
            <label>Status</label>
            <select class="pm-filter-select admin-form-select" data-field="status">
              <option value="ativa">Ativa</option>
              <option value="pausada">Pausada</option>
              <option value="concluida">Concluída</option>
            </select>
          </div>
          <div class="param-field">
            <label>Tipos de Documentos / Pastas</label>
            <input type="text" class="param-input" data-field="documentTypes" value="DWG, DXF, PDF, IFC" placeholder="DWG, DXF, PDF, IFC" />
          </div>
        </div>
        <div class="param-form-footer">
          <span class="folders-summary-right">31 PASTAS PADRÃO CRIADAS EM TRANSAÇÃO</span>
          <button type="submit" class="btn-primary-tech" data-role="adm-save-obra">
            <span class="btn-dot"></span>
            <span>Criar Obra</span>
          </button>
        </div>
      </form>
    `
      : ''

    const rowsHtml = filtered
      .map((o) => {
        const isEditing = editingObraId === o.id
        const isExpanded = expandedFoldersObraId === o.id
        const cachedFolders = foldersCache.get(o.id)

        const editRowHtml = isEditing
          ? `
          <tr class="admin-edit-row">
            <td colspan="7">
              <form class="admin-inline-edit-form" data-action="adm-edit-obra-form" data-obra-id="${escapeHtml(o.id)}">
                <input type="text" class="param-input admin-inline-input" data-field="code" value="${escapeHtml(o.code)}" placeholder="Código" style="width:130px" />
                <input type="text" class="param-input param-input--sans admin-inline-input" data-field="name" value="${escapeHtml(o.name)}" placeholder="Nome" style="flex:1 1 200px" />
                <input type="text" class="param-input param-input--sans admin-inline-input" data-field="location" value="${escapeHtml(o.location ?? '')}" placeholder="Localização" style="flex:1 1 160px" />
                <select class="pm-filter-select" data-field="status" style="width:130px">
                  <option value="ativa"${o.status === 'ativa' || o.status === 'active' ? ' selected' : ''}>Ativa</option>
                  <option value="pausada"${o.status === 'pausada' ? ' selected' : ''}>Pausada</option>
                  <option value="concluida"${o.status === 'concluida' ? ' selected' : ''}>Concluída</option>
                </select>
                <button type="submit" class="btn-primary-tech admin-toolbar-btn">Salvar</button>
                <button type="button" class="btn-ghost-tech admin-toolbar-btn" data-action="adm-cancel-edit-obra">Cancelar</button>
              </form>
            </td>
          </tr>
        `
          : ''

        const foldersRowHtml = isExpanded
          ? `
          <tr class="admin-folders-row">
            <td colspan="7">
              <div class="admin-folders-preview">
                <span class="folders-count-label">PASTAS DA OBRA (${cachedFolders ? cachedFolders.length : '...'})</span>
                <div class="admin-folders-chips">
                  ${
                    !cachedFolders
                      ? '<span class="corp-tech-cell-secondary">Carregando pastas...</span>'
                      : cachedFolders
                          .map(
                            (f) =>
                              `<span class="disc-tag${f.documentCount > 0 ? ' disc-tag--active' : ''}">${escapeHtml(f.name)} (${f.documentCount})</span>`
                          )
                          .join('')
                  }
                </div>
              </div>
            </td>
          </tr>
        `
          : ''

        return `
          <tr>
            <td><span class="obra-code-tag">${escapeHtml(o.code)}</span></td>
            <td>
              <div class="admin-cell-primary">${escapeHtml(o.name)}</div>
              <div class="admin-cell-sub">${escapeHtml(o.responsible_engineer ? `Eng.: ${o.responsible_engineer}` : 'Sem eng. responsável')}</div>
            </td>
            <td class="corp-tech-cell-secondary">${escapeHtml(o.location ?? '—')}</td>
            <td>${getObraStatusBadge(o.status)}</td>
            <td class="corp-tech-cell-mono corp-tech-cell-center admin-cell-primary">${o.foldersCount}</td>
            <td>
              <div class="admin-members-cell">
                <span class="corp-tech-cell-mono">${o.membersCount} / ${o.documentsCount}</span>
                ${o.approvedCount > 0 ? `<span class="status-badge status-badge--active">${o.approvedCount} VIG.</span>` : ''}
              </div>
            </td>
            <td class="corp-tech-cell-actions">
              <div class="admin-row-actions-group">
                <button type="button" class="btn-kanban-sm" data-action="adm-toggle-edit-obra" data-obra-id="${escapeHtml(o.id)}">Editar</button>
                <button type="button" class="btn-kanban-sm btn-kanban-sm--primary" data-action="adm-toggle-folders" data-obra-id="${escapeHtml(o.id)}">
                  ${isExpanded ? 'Ocultar Pastas' : 'Pastas'}
                </button>
                <button type="button" class="btn-reject-tech admin-btn-xs" data-action="adm-open-delete-obra" data-obra-id="${escapeHtml(o.id)}">Excluir</button>
              </div>
            </td>
          </tr>
          ${editRowHtml}
          ${foldersRowHtml}
        `
      })
      .join('')

    const deleteModalHtml = deletingObra
      ? `
      <div class="pm-modal-backdrop" data-role="adm-delete-obra-modal" role="dialog" aria-modal="true" aria-labelledby="adm-del-title">
        <div class="pm-modal-card admin-modal-card">
          <span class="corner-tick corner-tick--tl"></span>
          <span class="corner-tick corner-tick--tr"></span>
          <span class="corner-tick corner-tick--bl"></span>
          <span class="corner-tick corner-tick--br"></span>
          <div class="pm-modal-card__head">
            <h3 id="adm-del-title" class="admin-danger-title">Excluir Obra Definitivamente</h3>
            <button type="button" class="btn-ghost-tech admin-toolbar-btn" data-action="adm-cancel-delete-obra">Fechar</button>
          </div>
          <div class="admin-modal-body">
            <p class="admin-modal-text">
              Esta ação excluirá permanentemente a obra <strong>${escapeHtml(deletingObra.name)}</strong> (${escapeHtml(deletingObra.code)}),
              suas <strong>${deletingObra.foldersCount} pastas</strong>, permissões, pranchas, revisões, apontamentos, tarefas Kanban e arquivos físicos no servidor.
            </p>
            ${
              deletingObra.approvedCount > 0
                ? `<div class="admin-danger-callout">
                    <strong>ATENÇÃO REFORÇADA:</strong> esta obra possui <strong>${deletingObra.approvedCount} revisão(ões) Vigente(s)</strong> aprovada(s) para obra. A exclusão será executada com confirmação forçada e registrada no log de auditoria (<code>OBRA_DELETED</code>).
                  </div>`
                : ''
            }
            <div class="param-field">
              <label>Digite exatamente o nome da obra para confirmar: <strong>${escapeHtml(deletingObra.name)}</strong></label>
              <input type="text" class="param-input param-input--sans" data-role="adm-delete-confirm-input" placeholder="${escapeHtml(deletingObra.name)}" autocomplete="off" />
            </div>
          </div>
          <div class="pm-modal-card__foot">
            <button type="button" class="btn-ghost-tech" data-action="adm-cancel-delete-obra">Cancelar</button>
            <button type="button" class="btn-reject-tech" data-action="adm-confirm-delete-obra" data-role="adm-confirm-delete-obra" disabled>
              ${deletingObra.approvedCount > 0 ? 'Confirmar Exclusão Forçada' : 'Excluir Obra Definitivamente'}
            </button>
          </div>
        </div>
      </div>
    `
      : ''

    const obrasContentHtml =
      obras.length === 0
        ? `
        <div class="empty-blueprint-state" data-role="adm-obras-empty">
          <div class="empty-icon-box">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2">
              <path d="M3 21h18M5 21V7l8-4v18M19 21V11l-6-4" />
            </svg>
          </div>
          <div class="pm-page-kicker" style="justify-content:center"><span>NENHUMA OBRA CADASTRADA</span></div>
          <div class="empty-blueprint-title">Cadastre a primeira obra</div>
          <p class="pm-page-subtitle" style="max-width:460px">
            Ao criar uma obra, o sistema gera automaticamente as 31 pastas padrão e libera a gestão de permissões para projetistas e engenheiros.
          </p>
          <button type="button" class="btn-primary-tech" data-action="adm-open-new-obra">
            <span class="btn-dot"></span>
            <span>+ Cadastrar Primeira Obra</span>
          </button>
        </div>
      `
        : `
        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Código</th>
                <th>Nome / Engenheiro</th>
                <th>Localização</th>
                <th>Status</th>
                <th class="corp-tech-th-center">Pastas</th>
                <th>Membros / Pranchas</th>
                <th class="corp-tech-th-right">Ações</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml || '<tr><td colspan="7" class="report-empty-cell">Nenhuma obra encontrada para os filtros selecionados.</td></tr>'}
            </tbody>
          </table>
        </div>
      `

    bodyEl.innerHTML = `
      ${newObraFormHtml}
      <section class="folders-section-card" aria-label="Gestão Administrativa de Obras">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <div class="pm-search-box">
              <svg class="pm-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input type="search" class="pm-search-input admin-search-wide" data-role="adm-obra-search" placeholder="Buscar obra por código, nome ou engenheiro..." value="${escapeHtml(obraSearch)}" />
            </div>
            <select class="pm-filter-select" data-role="adm-obra-status" aria-label="Filtrar por status">
              <option value="">Todos os status</option>
              <option value="ativa"${obraStatusFilter === 'ativa' ? ' selected' : ''}>Ativa</option>
              <option value="pausada"${obraStatusFilter === 'pausada' ? ' selected' : ''}>Pausada</option>
              <option value="concluida"${obraStatusFilter === 'concluida' ? ' selected' : ''}>Concluída</option>
            </select>
          </div>
          <button type="button" class="btn-primary-tech" data-action="adm-open-new-obra">
            <span class="btn-dot"></span>
            <span>+ Nova Obra</span>
          </button>
        </div>
        ${obrasContentHtml}
      </section>
      ${deleteModalHtml}
    `
  }

  // ── Aba 2: Usuários ───────────────────────────────────────────────────────

  const renderUsersTab = (): void => {
    const needle = userSearch.trim().toLowerCase()
    const filtered = users.filter((u) => {
      if (!needle) return true
      return `${u.name} ${u.email} ${u.role}`.toLowerCase().includes(needle)
    })

    const isInviteMode = newUserMode === 'google_invite'
    const initialObrasChecksHtml =
      isInviteMode && obras.length > 0
        ? `
        <div class="admin-invite-obras-box">
          <span class="admin-invite-obras-label">Obras iniciais liberadas (opcional — usuários Admin têm acesso global):</span>
          <div class="admin-invite-obras-grid">
            ${obras
              .map(
                (o) => `
              <label class="compare-toggle admin-folder-check">
                <input type="checkbox" data-invite-obra-id="${escapeHtml(o.id)}" />
                <span><strong>${escapeHtml(o.code)}</strong> — ${escapeHtml(o.name)}</span>
              </label>
            `
              )
              .join('')}
          </div>
        </div>
      `
        : ''

    const newUserFormHtml = showNewUserForm
      ? `
      <form class="folders-section-card admin-inline-card" data-role="adm-new-user-form" novalidate>
        <div class="folders-toolbar">
          <div class="admin-user-mode-tabs" role="tablist" aria-label="Modo de cadastro de usuário">
            <button
              type="button"
              class="admin-mode-tab${isInviteMode ? ' is-active' : ''}"
              data-action="adm-user-mode"
              data-mode="google_invite"
              role="tab"
              aria-selected="${String(isInviteMode)}"
            >
              Convidar via Google Auth (Recomendado)
            </button>
            <button
              type="button"
              class="admin-mode-tab${!isInviteMode ? ' is-active' : ''}"
              data-action="adm-user-mode"
              data-mode="password"
              role="tab"
              aria-selected="${String(!isInviteMode)}"
            >
              Criar Usuário com Senha (Avulso)
            </button>
          </div>
          <button type="button" class="btn-ghost-tech admin-toolbar-btn" data-action="adm-cancel-new-user">Fechar</button>
        </div>

        ${
          isInviteMode
            ? `
          <div class="param-form-grid admin-invite-grid">
            <div class="param-field">
              <label>E-mail (Google corporativo ou externo) *</label>
              <input type="email" class="param-input" data-field="email" placeholder="projetista@gmail.com ou nome@acengenhariase.com.br" required />
            </div>
            <div class="param-field">
              <label>Nome (opcional — preenchido no 1º login Google)</label>
              <input type="text" class="param-input param-input--sans" data-field="name" placeholder="Ex.: João Projetista (opcional)" />
            </div>
            <div class="param-field">
              <label>Perfil Global *</label>
              <select class="pm-filter-select admin-form-select" data-field="role">
                ${ALL_ROLES.map((r) => `<option value="${r}"${r === 'projetista' ? ' selected' : ''}>${r.toUpperCase()}</option>`).join('')}
              </select>
            </div>
          </div>
          ${initialObrasChecksHtml}
          <div class="admin-invite-hint">
            <span class="btn-dot" aria-hidden="true"></span>
            <span>Para contas externas (ex.: <code>@gmail.com</code> ou escritórios parceiros), certifique-se de que o Google OAuth está configurado como <strong>'Externo'</strong> no Google Cloud Console.</span>
          </div>
          <div class="param-form-footer">
            <span class="folders-summary-right">STATUS INICIAL: ● CONVITE PENDENTE ATÉ O 1º LOGIN GOOGLE</span>
            <button type="submit" class="btn-primary-tech" data-role="adm-save-user">
              <span class="btn-dot"></span>
              <span>Convidar via Google Auth</span>
            </button>
          </div>
        `
            : `
          <div class="param-form-grid">
            <div class="param-field">
              <label>Nome *</label>
              <input type="text" class="param-input param-input--sans" data-field="name" placeholder="Nome completo" required />
            </div>
            <div class="param-field">
              <label>E-mail *</label>
              <input type="email" class="param-input" data-field="email" placeholder="usuario@empresa.com" required />
            </div>
            <div class="param-field">
              <label>Senha inicial (mín. 6) *</label>
              <input type="password" class="param-input" data-field="password" placeholder="••••••" required />
            </div>
            <div class="param-field">
              <label>Perfil Global *</label>
              <select class="pm-filter-select admin-form-select" data-field="role">
                ${ALL_ROLES.map((r) => `<option value="${r}">${r.toUpperCase()}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="param-form-footer">
            <span class="folders-summary-right">PERMISSÕES GRANULARES CONFIGURÁVEIS POR OBRA</span>
            <button type="submit" class="btn-primary-tech" data-role="adm-save-user">
              <span class="btn-dot"></span>
              <span>Criar Usuário</span>
            </button>
          </div>
        `
        }
      </form>
    `
      : ''

    const rowsHtml = filtered
      .map((u) => {
        const isEditing = editingUserId === u.id
        const editRowHtml = isEditing
          ? `
          <tr class="admin-edit-row">
            <td colspan="6">
              <form class="admin-inline-edit-form" data-action="adm-edit-user-form" data-user-id="${escapeHtml(u.id)}">
                <input type="text" class="param-input param-input--sans admin-inline-input" data-field="name" value="${escapeHtml(u.name)}" placeholder="Nome" style="flex:1 1 180px" />
                <select class="pm-filter-select" data-field="role" style="width:140px">
                  ${ALL_ROLES.map((r) => `<option value="${r}"${r === u.role ? ' selected' : ''}>${r.toUpperCase()}</option>`).join('')}
                </select>
                <select class="pm-filter-select" data-field="isActive" style="width:115px">
                  <option value="true"${u.is_active ? ' selected' : ''}>Ativo</option>
                  <option value="false"${!u.is_active ? ' selected' : ''}>Inativo</option>
                </select>
                <input type="password" class="param-input admin-inline-input" data-field="password" placeholder="Nova senha (opcional)" style="width:185px" />
                <button type="submit" class="btn-primary-tech admin-toolbar-btn">Salvar</button>
                <button type="button" class="btn-ghost-tech admin-toolbar-btn" data-action="adm-cancel-edit-user">Cancelar</button>
              </form>
            </td>
          </tr>
        `
          : ''

        const isSelf = u.id === getPermissionUser()?.id
        const isPendingInvite = u.is_active && u.invite_status === 'CONVITE_PENDENTE'
        const statusBadgeClass = !u.is_active || u.invite_status === 'INATIVO'
          ? 'status-badge--danger'
          : isPendingInvite
            ? 'status-badge--paused'
            : 'status-badge--active'
        const statusBadgeLabel = !u.is_active || u.invite_status === 'INATIVO'
          ? '● INATIVO'
          : isPendingInvite
            ? '● CONVITE PENDENTE'
            : '● ATIVO'
        return `
          <tr>
            <td class="admin-cell-primary">${escapeHtml(u.name)}</td>
            <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(u.email)}</td>
            <td>${getRoleBadge(u.role)}</td>
            <td>
              <span class="status-badge ${statusBadgeClass}">
                ${statusBadgeLabel}
              </span>
            </td>
            <td class="corp-tech-cell-mono corp-tech-cell-secondary">${u.role === 'admin' ? 'Todas (Admin)' : `${u.membershipsCount} obra(s)`}</td>
            <td class="corp-tech-cell-actions">
              <div class="admin-row-actions-group">
                <button type="button" class="btn-kanban-sm" data-action="adm-toggle-edit-user" data-user-id="${escapeHtml(u.id)}">Editar</button>
                <button type="button" class="btn-kanban-sm btn-kanban-sm--primary" data-action="adm-manage-user-obras" data-user-id="${escapeHtml(u.id)}">Gerenciar Obras</button>
                <button type="button" class="btn-reject-tech admin-btn-xs" data-action="adm-open-delete-user" data-user-id="${escapeHtml(u.id)}"${isSelf ? ' disabled title="Você não pode excluir sua própria conta de administrador"' : ''}>Excluir</button>
              </div>
            </td>
          </tr>
          ${editRowHtml}
        `
      })
      .join('')

    const deleteUserModalHtml = deletingUser
      ? `
      <div class="pm-modal-backdrop" data-role="adm-delete-user-modal" role="dialog" aria-modal="true" aria-labelledby="adm-del-user-title">
        <div class="pm-modal-card admin-modal-card">
          <span class="corner-tick corner-tick--tl"></span>
          <span class="corner-tick corner-tick--tr"></span>
          <span class="corner-tick corner-tick--bl"></span>
          <span class="corner-tick corner-tick--br"></span>
          <div class="pm-modal-card__head">
            <h3 id="adm-del-user-title" class="admin-danger-title">Excluir Usuário</h3>
            <button type="button" class="btn-ghost-tech admin-toolbar-btn" data-action="adm-cancel-delete-user">Fechar</button>
          </div>
          <div class="admin-modal-body">
            <p class="admin-modal-text">
              Deseja excluir permanentemente o usuário <strong>${escapeHtml(deletingUser.name)}</strong>
              (<code>${escapeHtml(deletingUser.email)}</code> · <strong>${escapeHtml(deletingUser.role)}</strong>)?
            </p>
            <p class="admin-cell-sub">
              Os vínculos de acesso a obras e alçadas serão removidos, o histórico documental será preservado e o evento <code>USER_DELETED</code> será gravado na auditoria. Se quiser apenas bloquear o login mantendo o cadastro, use <strong>Editar → Inativo</strong>.
            </p>
          </div>
          <div class="pm-modal-card__foot">
            <button type="button" class="btn-ghost-tech" data-action="adm-cancel-delete-user">Cancelar</button>
            <button type="button" class="btn-reject-tech" data-action="adm-confirm-delete-user" data-role="adm-confirm-delete-user">
              Excluir Usuário
            </button>
          </div>
        </div>
      </div>
    `
      : ''

    bodyEl.innerHTML = `
      ${newUserFormHtml}
      <section class="folders-section-card" aria-label="Usuários e Perfis RBAC">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">USUÁRIOS CADASTRADOS &amp; PERFIS RBAC</span>
            <span class="folders-count-badge">${filtered.length} usuário(s)</span>
            <div class="pm-search-box">
              <svg class="pm-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input type="search" class="pm-search-input admin-search-wide" data-role="adm-user-search" placeholder="Buscar usuário por nome, e-mail ou papel..." value="${escapeHtml(userSearch)}" />
            </div>
          </div>
          <div class="admin-users-toolbar-actions">
            <button type="button" class="btn-primary-tech" data-action="adm-open-invite-user">
              <span class="btn-dot"></span>
              <span>Convidar via Google Auth</span>
            </button>
            <button type="button" class="btn-ghost-tech" data-action="adm-open-new-user">
              <span>+ Novo Usuário (Senha)</span>
            </button>
          </div>
        </div>

        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Usuário</th>
                <th>E-mail Corporativo</th>
                <th>Perfil Global</th>
                <th>Status</th>
                <th>Acesso</th>
                <th class="corp-tech-th-right">Ações</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml || '<tr><td colspan="6" class="report-empty-cell">Nenhum usuário encontrado.</td></tr>'}
            </tbody>
          </table>
        </div>
      </section>
      ${deleteUserModalHtml}
    `
  }

  // ── Aba 3: Permissões por Obra ────────────────────────────────────────────

  const renderPermissionsTab = (): void => {
    const userOpts = users
      .map(
        (u) =>
          `<option value="${escapeHtml(u.id)}"${u.id === selectedPermUserId ? ' selected' : ''}>${escapeHtml(u.name)} (${escapeHtml(u.email)} · ${escapeHtml(u.role)})</option>`
      )
      .join('')

    const isAdminTarget = permUserMeta?.role === 'admin'

    const matrixCards = permRows
      .map((row, idx) => {
        const isSpecific = row.allowedFolders !== null
        const folderChecks = row.folders
          .map((f) => {
            const checked =
              row.allowedFolders !== null &&
              (row.allowedFolders.includes(f.id) || row.allowedFolders.includes(f.name))
            return `
              <label class="compare-toggle admin-folder-check">
                <input type="checkbox" data-perm-folder-idx="${idx}" data-folder-id="${escapeHtml(f.id)}" ${checked ? 'checked' : ''} />
                <span>${escapeHtml(f.name)}</span>
              </label>
            `
          })
          .join('')

        return `
          <div class="admin-perm-card ${row.hasAccess ? 'is-granted' : ''}" data-perm-idx="${idx}">
            <div class="admin-perm-card__top">
              <label class="admin-perm-check-label">
                <input type="checkbox" class="budget-check" data-perm-access="${idx}" ${row.hasAccess ? 'checked' : ''} />
                <span class="obra-code-tag">${escapeHtml(row.code)}</span>
                <strong>${escapeHtml(row.name)}</strong>
              </label>
              ${getObraStatusBadge(row.status)}
            </div>

            ${
              row.hasAccess
                ? `
              <div class="admin-perm-card__controls">
                <div class="param-field">
                  <label>Papel nesta obra</label>
                  <select class="pm-filter-select admin-form-select" data-perm-role="${idx}">
                    <option value="">Padrão do usuário (${escapeHtml(permUserMeta?.role ?? '')})</option>
                    ${ALL_ROLES.map((r) => `<option value="${r}"${row.roleOverride === r ? ' selected' : ''}>${r.toUpperCase()}</option>`).join('')}
                  </select>
                </div>

                <div class="param-field">
                  <label>Escopo de pastas</label>
                  <div class="admin-scope-radios">
                    <label class="toggle-check-pill admin-scope-pill">
                      <input type="radio" name="scope-${idx}" value="all" data-perm-scope="${idx}" ${!isSpecific ? 'checked' : ''} />
                      <span>Todas as pastas (${row.folders.length})</span>
                    </label>
                    <label class="toggle-check-pill admin-scope-pill">
                      <input type="radio" name="scope-${idx}" value="specific" data-perm-scope="${idx}" ${isSpecific ? 'checked' : ''} />
                      <span>Pastas específicas</span>
                    </label>
                  </div>
                </div>
              </div>

              ${
                isSpecific
                  ? `
                <div class="admin-folders-matrix">
                  ${folderChecks || '<span class="corp-tech-cell-secondary">Sem pastas registradas nesta obra.</span>'}
                </div>
              `
                  : ''
              }
            `
                : '<p class="admin-cell-sub" style="margin:0">Sem acesso a esta obra.</p>'
            }
          </div>
        `
      })
      .join('')

    bodyEl.innerHTML = `
      <section class="folders-section-card" aria-label="Matriz de Permissões">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">ESCOPO GRANULAR POR OBRA E DISCIPLINA</span>
            <select class="pm-filter-select" data-role="adm-perm-user-select" style="min-width:280px" aria-label="Selecionar usuário">
              ${userOpts || '<option value="">Nenhum usuário</option>'}
            </select>
          </div>
          <button type="button" class="btn-primary-tech" data-action="adm-save-permissions" ${!selectedPermUserId ? 'disabled' : ''}>
            <span class="btn-dot"></span>
            <span>Salvar Permissões</span>
          </button>
        </div>

        <div class="admin-perm-body">
          ${
            isAdminTarget
              ? '<div class="draft-notice-bar"><div class="draft-notice-bar__left"><span class="btn-dot"></span><span>Usuários com papel <strong>admin</strong> possuem acesso global automático a todas as obras e pastas.</span></div><span class="rev-pill">ADMIN GLOBAL</span></div>'
              : ''
          }

          <div class="admin-perm-list">
            ${matrixCards || '<p class="report-empty-cell">Nenhuma obra cadastrada para configurar permissões.</p>'}
          </div>
        </div>
      </section>
    `
  }

  const renderApprovalsTab = (): void => {
    const obraOpts = obras
      .map((o) => `<option value="${escapeHtml(o.id)}"${o.id === govObraId ? ' selected' : ''}>${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`)
      .join('')
    const engineerUsers = users.filter((u) => ['admin', 'verificador', 'aprovador'].includes(u.role))
    const userOpts = (selected: string | null) =>
      [
        '<option value="">Qualquer engenheiro do papel</option>',
        ...engineerUsers.map(
          (u) => `<option value="${escapeHtml(u.id)}"${u.id === selected ? ' selected' : ''}>${escapeHtml(u.name)} (${escapeHtml(u.role)})</option>`
        )
      ].join('')

    const rowsHtml = approvalRules
      .map(
        (r) => `
        <tr>
          <td><span class="disc-tag">${escapeHtml(r.folderName)}</span></td>
          <td>
            <select class="pm-filter-select admin-table-select" data-rule-mode="${escapeHtml(r.folderId)}">
              <option value="two_step"${r.approvalMode === 'two_step' ? ' selected' : ''}>2 etapas (Verificador + Aprovador Final)</option>
              <option value="one_step"${r.approvalMode === 'one_step' ? ' selected' : ''}>1 etapa (Aprovador Direto)</option>
            </select>
          </td>
          <td>
            <select class="pm-filter-select admin-table-select" data-rule-verifier="${escapeHtml(r.folderId)}" ${r.approvalMode === 'one_step' ? 'disabled' : ''}>
              ${userOpts(r.verifierUserId)}
            </select>
          </td>
          <td>
            <select class="pm-filter-select admin-table-select" data-rule-approver="${escapeHtml(r.folderId)}">
              ${userOpts(r.approverUserId)}
            </select>
          </td>
          <td class="corp-tech-cell-actions">
            <button type="button" class="btn-kanban-sm btn-kanban-sm--primary" data-action="adm-save-rule" data-folder-id="${escapeHtml(r.folderId)}">Salvar</button>
          </td>
        </tr>
      `
      )
      .join('')

    const bulkVerifierOpts = [
      '<option value="">Qualquer verificador vinculado</option>',
      ...engineerUsers.map((u) => `<option value="${escapeHtml(u.id)}">${escapeHtml(u.name)} (${escapeHtml(u.role)})</option>`)
    ].join('')
    const bulkApproverOpts = [
      '<option value="">Qualquer aprovador vinculado</option>',
      ...engineerUsers.map((u) => `<option value="${escapeHtml(u.id)}">${escapeHtml(u.name)} (${escapeHtml(u.role)})</option>`)
    ].join('')

    bodyEl.innerHTML = `
      ${
        govObraId
          ? `
        <form class="folders-section-card admin-inline-card" data-role="adm-bulk-rules-form" novalidate>
          <div class="folders-toolbar">
            <div class="folders-toolbar-left">
              <span class="folders-count-label">DEFINIR VERIFICADOR E APROVADOR PADRÃO PARA TODA A OBRA</span>
              <select class="pm-filter-select" data-role="adm-gov-obra-select" aria-label="Selecionar obra">${obraOpts || '<option value="">Sem obras</option>'}</select>
            </div>
            <span class="folders-summary-right" style="color:var(--accent-yellow)">APENAS REVISÃO APPROVED FICA VIGENTE</span>
          </div>
          <div class="param-form-grid admin-grid-3">
            <div class="param-field">
              <label>Fluxo de Alçada</label>
              <select class="pm-filter-select admin-form-select" data-field="approvalMode">
                <option value="two_step">2 etapas (Verificador → Aprovador Final)</option>
                <option value="one_step">1 etapa (Aprovador Direto)</option>
              </select>
            </div>
            <div class="param-field">
              <label>Engenheiro Verificador da Obra</label>
              <select class="pm-filter-select admin-form-select" data-field="verifierUserId">${bulkVerifierOpts}</select>
            </div>
            <div class="param-field">
              <label>Engenheiro Aprovador da Obra</label>
              <select class="pm-filter-select admin-form-select" data-field="approverUserId">${bulkApproverOpts}</select>
            </div>
          </div>
          <div class="param-form-footer">
            <span class="folders-summary-right">O MESMO VERIFICADOR OU APROVADOR PODE ATUAR EM MÚLTIPLAS OBRAS</span>
            <button type="submit" class="btn-primary-tech" data-role="adm-bulk-rules-btn">
              <span class="btn-dot"></span>
              <span>Aplicar Alçada à Obra (Todas as Pastas)</span>
            </button>
          </div>
        </form>
      `
          : ''
      }

      <section class="folders-section-card" aria-label="Matriz de Alçadas">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">FLUXO DE VIGÊNCIA POR PASTA: IN_REVIEW → VERIFIED → APPROVED</span>
            <span class="folders-count-badge">${approvalRules.length} pasta(s)</span>
          </div>
          ${!govObraId ? `<select class="pm-filter-select" data-role="adm-gov-obra-select">${obraOpts || '<option value="">Sem obras</option>'}</select>` : '<span class="folders-summary-right">EDIÇÃO GRANULAR POR DISCIPLINA</span>'}
        </div>
        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Pasta / Disciplina</th>
                <th>Fluxo de Alçada</th>
                <th>Engenheiro Verificador</th>
                <th>Engenheiro Aprovador</th>
                <th class="corp-tech-th-right">Ações</th>
              </tr>
            </thead>
            <tbody>${rowsHtml || '<tr><td colspan="5" class="report-empty-cell">Selecione uma obra para configurar alçadas.</td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `
  }

  const renderDistributionTab = (): void => {
    const obraOpts = obras
      .map((o) => `<option value="${escapeHtml(o.id)}"${o.id === govObraId ? ' selected' : ''}>${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`)
      .join('')

    const rowsHtml = distRows
      .map(
        (d) => `
        <tr>
          <td class="admin-cell-primary">${escapeHtml(d.recipient_name)}</td>
          <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(d.recipient_email)}</td>
          <td><span class="disc-tag">${escapeHtml(d.role_label ?? 'GERAL')}</span></td>
          <td>
            <span class="status-badge ${d.notify_on_obsolete ? 'status-badge--active' : 'status-badge--info'}">
              ${d.notify_on_obsolete ? 'VIGENTE + OBSOLETA' : 'SOMENTE VIGENTE'}
            </span>
          </td>
          <td class="corp-tech-cell-actions">
            <button type="button" class="btn-reject-tech admin-btn-xs" data-action="adm-del-dist" data-dist-id="${escapeHtml(d.id)}">Remover</button>
          </td>
        </tr>
      `
      )
      .join('')

    bodyEl.innerHTML = `
      <form class="folders-section-card admin-inline-card" data-role="adm-dist-form" novalidate>
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">ADICIONAR DESTINATÁRIO DE NOTIFICAÇÃO (VIGENTE / OBSOLETA)</span>
            <select class="pm-filter-select" data-role="adm-gov-obra-select" aria-label="Selecionar obra">${obraOpts || '<option value="">Sem obras</option>'}</select>
          </div>
          <span class="folders-summary-right">NOTIFICAÇÃO AUTOMÁTICA POR OBRA</span>
        </div>
        <div class="param-form-grid admin-grid-3">
          <div class="param-field">
            <label>Nome / Setor *</label>
            <input type="text" class="param-input param-input--sans" data-field="recipientName" placeholder="Ex.: Equipe Canteiro" required />
          </div>
          <div class="param-field">
            <label>E-mail *</label>
            <input type="email" class="param-input" data-field="recipientEmail" placeholder="email@obra.com" required />
          </div>
          <div class="param-field">
            <label>Função</label>
            <input type="text" class="param-input param-input--sans" data-field="roleLabel" placeholder="Ex.: Eng. Obra, Canteiro" />
          </div>
        </div>
        <div class="param-form-footer">
          <label class="toggle-check-pill admin-scope-pill">
            <input type="checkbox" data-field="notifyOnObsolete" checked />
            <span>Notificar quando revisão tornar-se Obsoleta</span>
          </label>
          <button type="submit" class="btn-primary-tech">
            <span class="btn-dot"></span>
            <span>Adicionar à Lista</span>
          </button>
        </div>
      </form>

      <section class="folders-section-card admin-inline-card" aria-label="Listas de Distribuição">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">GRUPOS DE NOTIFICAÇÃO AUTOMÁTICA</span>
            <span class="folders-count-badge">${distRows.length} destinatário(s)</span>
          </div>
          <span class="folders-summary-right">DISPARO EM REVISÃO APPROVED / OBSOLETE</span>
        </div>
        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Destinatário</th>
                <th>E-mail</th>
                <th>Função</th>
                <th>Gatilho</th>
                <th class="corp-tech-th-right">Ações</th>
              </tr>
            </thead>
            <tbody>${rowsHtml || '<tr><td colspan="5" class="report-empty-cell">Nenhum destinatário configurado nesta obra.</td></tr>'}</tbody>
          </table>
        </div>
      </section>

      <section class="folders-section-card" data-role="adm-smtp-card" aria-label="Status SMTP e Logs de Envio">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">STATUS SMTP &amp; TESTE DE NOTIFICAÇÕES POR E-MAIL</span>
            <span class="status-badge ${smtpStatus?.configured ? 'status-badge--active' : 'status-badge--paused'}">
              ${smtpStatus?.configured ? '● SMTP CONFIGURADO' : '● FALLBACK DEV'}
            </span>
          </div>
          <span class="folders-summary-right">EMAIL_LOGS</span>
        </div>

        <div class="admin-smtp-body">
          <p class="admin-cell-sub" style="margin:0">
            ${
              smtpStatus?.configured
                ? `Servidor: <code>${escapeHtml(smtpStatus.host ?? '')}:${smtpStatus.port}</code> (${smtpStatus.secure ? 'TLS/SSL' : 'STARTTLS'}) · Remetente: <code>${escapeHtml(smtpStatus.from)}</code>`
                : `Modo Fallback DEV (<code>skipped_no_smtp</code>): configure <code>SMTP_HOST</code>, <code>SMTP_USER</code> e <code>SMTP_PASS</code> no <code>backend/.env</code> para envios reais.`
            }
          </p>

          <form class="admin-inline-edit-form" data-role="adm-smtp-test-form" novalidate>
            <input
              type="email"
              class="param-input admin-inline-input"
              data-field="testEmail"
              placeholder="E-mail de destino (vazio = seu e-mail de admin)"
              style="flex:1 1 280px"
            />
            <button type="submit" class="btn-primary-tech" data-role="adm-smtp-test-btn">
              <span class="btn-dot"></span>
              <span>Enviar E-mail de Teste</span>
            </button>
          </form>
        </div>

        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Data / Hora</th>
                <th>Evento</th>
                <th>Destinatário</th>
                <th>Assunto</th>
                <th class="corp-tech-th-right">Status</th>
              </tr>
            </thead>
            <tbody>
              ${
                emailLogs.length === 0
                  ? '<tr><td colspan="5" class="report-empty-cell">Nenhum registro em email_logs ainda.</td></tr>'
                  : emailLogs
                      .map((log) => {
                        const badgeClass =
                          log.status === 'sent'
                            ? 'status-badge--active'
                            : log.status === 'failed'
                              ? 'status-badge--danger'
                              : 'status-badge--paused'
                        return `
                          <tr>
                            <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(new Date(log.created_at).toLocaleString('pt-BR'))}</td>
                            <td><span class="obra-code-tag">${escapeHtml(log.event_type)}</span></td>
                            <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(log.recipient_email)}</td>
                            <td class="corp-tech-cell-secondary" title="${escapeHtml(log.error_message ?? log.subject)}">
                              ${escapeHtml(log.subject)}${log.error_message ? ` <em>(${escapeHtml(log.error_message)})</em>` : ''}
                            </td>
                            <td class="corp-tech-cell-actions"><span class="status-badge ${badgeClass}">${escapeHtml(log.status.toUpperCase())}</span></td>
                          </tr>
                        `
                      })
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </section>
    `
  }

  const renderAuditTab = (): void => {
    const obraOpts = [
      '<option value="">Todas as obras</option>',
      ...obras.map((o) => `<option value="${escapeHtml(o.id)}"${o.id === govObraId ? ' selected' : ''}>${escapeHtml(o.code)} — ${escapeHtml(o.name)}</option>`)
    ].join('')

    const rowsHtml = auditRows
      .map(
        (l) => `
        <tr>
          <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(new Date(l.created_at).toLocaleString('pt-BR'))}</td>
          <td><span class="obra-code-tag">${escapeHtml(l.action)}</span></td>
          <td>
            <div class="admin-cell-primary">${escapeHtml(l.actor_name ?? 'Sistema')}</div>
            ${l.actor_email ? `<div class="admin-cell-sub">${escapeHtml(l.actor_email)}</div>` : ''}
          </td>
          <td class="corp-tech-cell-mono corp-tech-cell-secondary">${escapeHtml(JSON.stringify(l.metadata ?? {}).slice(0, 110))}</td>
        </tr>
      `
      )
      .join('')

    bodyEl.innerHTML = `
      <section class="folders-section-card" aria-label="Trilha de Auditoria Global">
        <div class="folders-toolbar">
          <div class="folders-toolbar-left">
            <span class="folders-count-label">TRILHA DE AUDITORIA IMUTÁVEL</span>
            <span class="folders-count-badge">${auditRows.length} evento(s)</span>
            <select class="pm-filter-select" data-role="adm-gov-obra-select" aria-label="Filtrar obra na auditoria">${obraOpts}</select>
            <div class="pm-search-box">
              <svg class="pm-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input type="search" class="pm-search-input admin-search-wide" data-role="adm-audit-action" placeholder="Filtrar ação (ex.: REVISION_APPROVED, PLOT_EMITTED)..." value="${escapeHtml(auditActionFilter)}" />
            </div>
          </div>
          <button type="button" class="btn-ghost-tech" data-action="adm-refresh-audit">
            <span>Filtrar</span>
          </button>
        </div>

        <div class="table-responsive-wrap">
          <table class="corp-tech-table">
            <thead>
              <tr>
                <th>Data / Hora</th>
                <th>Evento</th>
                <th>Usuário</th>
                <th>Detalhes</th>
              </tr>
            </thead>
            <tbody>${rowsHtml || '<tr><td colspan="4" class="report-empty-cell">Nenhum registro de auditoria encontrado.</td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `
  }

  const renderActiveTab = (): void => {
    syncTabButtons()
    if (activeTab === 'obras') renderObrasTab()
    else if (activeTab === 'users') renderUsersTab()
    else if (activeTab === 'permissions') renderPermissionsTab()
    else if (activeTab === 'approvals') renderApprovalsTab()
    else if (activeTab === 'distribution') renderDistributionTab()
    else renderAuditTab()
  }

  const loadGovernanceTabData = async (): Promise<void> => {
    if (!govObraId && obras.length > 0 && activeTab !== 'audit') {
      govObraId = obras[0].id
    }
    try {
      setError(null)
      if (activeTab === 'approvals' && govObraId) {
        approvalRules = await fetchAdminApprovalRules(govObraId)
      } else if (activeTab === 'distribution') {
        const [smtpData, loadedDist] = await Promise.all([
          fetchAdminSmtpStatus(),
          govObraId ? fetchObraDistributionList(govObraId) : Promise.resolve([] as AdminDistributionRow[])
        ])
        smtpStatus = smtpData.smtp
        emailLogs = smtpData.logs
        distRows = loadedDist
      } else if (activeTab === 'audit') {
        auditRows = await fetchGlobalAuditLogs({
          obraId: govObraId || undefined,
          action: auditActionFilter.trim() || undefined
        })
      }
      renderActiveTab()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao carregar dados de governança.')
    }
  }

  const loadPermissionsForUser = async (userId: string): Promise<void> => {
    if (!userId) {
      permUserMeta = null
      permRows = []
      renderPermissionsTab()
      return
    }
    try {
      setError(null)
      const data = await fetchAdminUserObras(userId)
      permUserMeta = data.user
      permRows = data.obras
      renderPermissionsTab()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao carregar permissões do usuário.')
    }
  }

  const refreshData = async (): Promise<void> => {
    try {
      setError(null)
      const [loadedObras, loadedUsers] = await Promise.all([
        fetchAdminObras(),
        fetchAdminUsers()
      ])
      obras = loadedObras
      users = loadedUsers
      if (!govObraId && obras.length > 0) {
        govObraId = obras[0].id
      }
      renderContextObraSelect()

      if (!selectedPermUserId || !users.some((u) => u.id === selectedPermUserId)) {
        const nonAdmin = users.find((u) => u.role !== 'admin') ?? users[0]
        selectedPermUserId = nonAdmin?.id ?? ''
      }

      if (activeTab === 'permissions' && selectedPermUserId) {
        await loadPermissionsForUser(selectedPermUserId)
      } else {
        renderActiveTab()
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao carregar dados administrativos.')
    }
  }

  // ── Eventos de Tabs ───────────────────────────────────────────────────────

  root.querySelectorAll<HTMLButtonElement>('[data-admin-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.adminTab as AdminTab
      setError(null)
      setSuccess(null)
      if (activeTab === 'permissions' && selectedPermUserId) {
        syncTabButtons()
        void loadPermissionsForUser(selectedPermUserId)
      } else if (activeTab === 'approvals' || activeTab === 'distribution' || activeTab === 'audit') {
        syncTabButtons()
        void loadGovernanceTabData()
      } else {
        renderActiveTab()
      }
    })
  })

  // ── Delegação de Eventos no Corpo das Abas ────────────────────────────────

  bodyEl.addEventListener('input', (e) => {
    const target = e.target
    if (!(target instanceof HTMLInputElement)) return
    if (target.dataset.role === 'adm-obra-search') {
      obraSearch = target.value
      renderObrasTab()
    } else if (target.dataset.role === 'adm-user-search') {
      userSearch = target.value
      renderUsersTab()
    } else if (target.dataset.role === 'adm-audit-action') {
      auditActionFilter = target.value
    } else if (target.dataset.role === 'adm-delete-confirm-input' && deletingObra) {
      const confirmBtn = bodyEl.querySelector<HTMLButtonElement>('[data-role="adm-confirm-delete-obra"]')
      if (confirmBtn) {
        confirmBtn.disabled = target.value.trim() !== deletingObra.name.trim()
      }
    }
  })

  bodyEl.addEventListener('change', (e) => {
    const target = e.target
    if (target instanceof HTMLSelectElement) {
      if (target.dataset.role === 'adm-gov-obra-select') {
        govObraId = target.value
        void loadGovernanceTabData()
        return
      }
      if (target.dataset.role === 'adm-obra-status') {
        obraStatusFilter = target.value
        renderObrasTab()
        return
      }
      if (target.dataset.role === 'adm-perm-user-select') {
        selectedPermUserId = target.value
        void loadPermissionsForUser(selectedPermUserId)
        return
      }
      if (target.dataset.permRole !== undefined) {
        const idx = Number(target.dataset.permRole)
        if (permRows[idx]) {
          permRows[idx].roleOverride = (target.value || null) as PlatformUserRole | null
        }
        return
      }
    }

    if (target instanceof HTMLInputElement) {
      if (target.dataset.permAccess !== undefined) {
        const idx = Number(target.dataset.permAccess)
        if (permRows[idx]) {
          permRows[idx].hasAccess = target.checked
          if (target.checked && permRows[idx].allowedFolders === undefined) {
            permRows[idx].allowedFolders = null
          }
          renderPermissionsTab()
        }
        return
      }
      if (target.dataset.permScope !== undefined) {
        const idx = Number(target.dataset.permScope)
        if (permRows[idx]) {
          permRows[idx].allowedFolders = target.value === 'all' ? null : []
          renderPermissionsTab()
        }
        return
      }
      if (target.dataset.permFolderIdx !== undefined && target.dataset.folderId) {
        const idx = Number(target.dataset.permFolderIdx)
        const fId = target.dataset.folderId
        const row = permRows[idx]
        if (row) {
          const current = new Set(row.allowedFolders ?? [])
          if (target.checked) current.add(fId)
          else current.delete(fId)
          row.allowedFolders = Array.from(current)
        }
      }
    }
  })

  bodyEl.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>(
      '[data-action]'
    )
    if (!btn) return
    const action = btn.dataset.action

    if (action === 'adm-open-new-obra') {
      showNewObraForm = !showNewObraForm
      renderObrasTab()
    } else if (action === 'adm-cancel-new-obra') {
      showNewObraForm = false
      renderObrasTab()
    } else if (action === 'adm-toggle-edit-obra' && btn.dataset.obraId) {
      editingObraId = editingObraId === btn.dataset.obraId ? null : btn.dataset.obraId
      renderObrasTab()
    } else if (action === 'adm-cancel-edit-obra') {
      editingObraId = null
      renderObrasTab()
    } else if (action === 'adm-open-delete-obra' && btn.dataset.obraId) {
      deletingObra = obras.find((o) => o.id === btn.dataset.obraId) ?? null
      setError(null)
      renderObrasTab()
    } else if (action === 'adm-cancel-delete-obra') {
      deletingObra = null
      renderObrasTab()
    } else if (action === 'adm-confirm-delete-obra' && deletingObra) {
      const targetObra = deletingObra
      const confirmInput = bodyEl.querySelector<HTMLInputElement>('[data-role="adm-delete-confirm-input"]')
      if (!confirmInput || confirmInput.value.trim() !== targetObra.name.trim()) {
        setError(`Digite exatamente "${targetObra.name}" para confirmar a exclusão.`)
        return
      }
      const prevLabel = btn.textContent
      btn.disabled = true
      btn.textContent = 'Excluindo...'
      void (async () => {
        try {
          const res = await deleteAdminObra(targetObra.id, targetObra.approvedCount > 0)
          deletingObra = null
          foldersCache.delete(targetObra.id)
          if (govObraId === targetObra.id) govObraId = ''
          setSuccess(
            `Obra "${res.name}" (${res.code}) excluída com sucesso (${res.deletedFilesCount} arquivo(s) removido(s)) e registrada na auditoria.`
          )
          options.onStatusMessage?.(`Obra "${res.name}" excluída.`)
          await refreshData()
          await options.onObrasMutated?.()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao excluir obra.')
        } finally {
          btn.disabled = false
          btn.textContent = prevLabel
        }
      })()
    } else if (action === 'adm-toggle-folders' && btn.dataset.obraId) {
      const obraId = btn.dataset.obraId
      if (expandedFoldersObraId === obraId) {
        expandedFoldersObraId = null
        renderObrasTab()
        return
      }
      expandedFoldersObraId = obraId
      renderObrasTab()
      if (!foldersCache.has(obraId)) {
        void listObraFolders(obraId)
          .then((list) => {
            foldersCache.set(obraId, list)
            renderObrasTab()
          })
          .catch(() => {})
      }
    } else if (action === 'adm-open-invite-user') {
      if (showNewUserForm && newUserMode === 'google_invite') {
        showNewUserForm = false
      } else {
        newUserMode = 'google_invite'
        showNewUserForm = true
      }
      renderUsersTab()
    } else if (action === 'adm-open-new-user') {
      if (showNewUserForm && newUserMode === 'password') {
        showNewUserForm = false
      } else {
        newUserMode = 'password'
        showNewUserForm = true
      }
      renderUsersTab()
    } else if (action === 'adm-user-mode') {
      const nextMode = btn.dataset.mode === 'password' ? 'password' : 'google_invite'
      newUserMode = nextMode
      renderUsersTab()
    } else if (action === 'adm-cancel-new-user') {
      showNewUserForm = false
      renderUsersTab()
    } else if (action === 'adm-toggle-edit-user' && btn.dataset.userId) {
      editingUserId = editingUserId === btn.dataset.userId ? null : btn.dataset.userId
      renderUsersTab()
    } else if (action === 'adm-cancel-edit-user') {
      editingUserId = null
      renderUsersTab()
    } else if (action === 'adm-open-delete-user' && btn.dataset.userId) {
      deletingUser = users.find((u) => u.id === btn.dataset.userId) ?? null
      setError(null)
      renderUsersTab()
    } else if (action === 'adm-cancel-delete-user') {
      deletingUser = null
      renderUsersTab()
    } else if (action === 'adm-confirm-delete-user' && deletingUser) {
      const targetUser = deletingUser
      const prevText = btn.textContent
      btn.disabled = true
      btn.textContent = 'Excluindo...'
      void (async () => {
        try {
          const res = await deleteAdminUserApi(targetUser.id)
          deletingUser = null
          if (editingUserId === targetUser.id) editingUserId = null
          setSuccess(`Usuário "${res.user.name}" (${res.user.email}) excluído com sucesso e registrado na auditoria.`)
          options.onStatusMessage?.(`Usuário "${res.user.name}" excluído.`)
          await refreshData()
        } catch (err) {
          deletingUser = null
          renderUsersTab()
          setError(err instanceof Error ? err.message : 'Falha ao excluir usuário.')
        } finally {
          btn.disabled = false
          btn.textContent = prevText
        }
      })()
    } else if (action === 'adm-manage-user-obras' && btn.dataset.userId) {
      selectedPermUserId = btn.dataset.userId
      activeTab = 'permissions'
      syncTabButtons()
      void loadPermissionsForUser(selectedPermUserId)
    } else if (action === 'adm-save-rule' && btn.dataset.folderId && govObraId) {
      const fId = btn.dataset.folderId
      const modeSel = bodyEl.querySelector<HTMLSelectElement>(`[data-rule-mode="${fId}"]`)
      const verSel = bodyEl.querySelector<HTMLSelectElement>(`[data-rule-verifier="${fId}"]`)
      const aprSel = bodyEl.querySelector<HTMLSelectElement>(`[data-rule-approver="${fId}"]`)
      btn.disabled = true
      void (async () => {
        try {
          await updateObraFolder(govObraId, fId, {
            approvalMode: (modeSel?.value === 'one_step' ? 'one_step' : 'two_step'),
            verifierUserId: verSel?.value || null,
            approverUserId: aprSel?.value || null
          })
          setSuccess('Regra de alçada da pasta atualizada.')
          await loadGovernanceTabData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao salvar alçada.')
        } finally {
          btn.disabled = false
        }
      })()
    } else if (action === 'adm-del-dist' && btn.dataset.distId) {
      btn.disabled = true
      void (async () => {
        try {
          await removeDistributionRecipient(btn.dataset.distId!)
          setSuccess('Destinatário removido da lista de distribuição.')
          await loadGovernanceTabData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao remover destinatário.')
        } finally {
          btn.disabled = false
        }
      })()
    } else if (action === 'adm-refresh-audit') {
      void loadGovernanceTabData()
    } else if (action === 'adm-save-permissions' && selectedPermUserId) {
      btn.disabled = true
      btn.textContent = 'Salvando...'
      setError(null)
      void (async () => {
        try {
          const payload = permRows
            .filter((r) => r.hasAccess)
            .map((r) => ({
              obraId: r.obraId,
              roleOverride: r.roleOverride,
              allowedFolders: r.allowedFolders
            }))
          const res = await saveAdminUserObras(selectedPermUserId, payload)
          const msg = `Permissões salvas (${res.grantedObrasCount} obra(s) autorizada(s)) e registradas no audit_logs.`
          setSuccess(msg)
          options.onStatusMessage?.(msg)
          await refreshData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao salvar permissões.')
        } finally {
          btn.disabled = false
          btn.textContent = 'Salvar Permissões'
        }
      })()
    }
  })

  bodyEl.addEventListener('submit', (e) => {
    const form = e.target
    if (!(form instanceof HTMLFormElement)) return

    if (form.dataset.role === 'adm-bulk-rules-form' && govObraId) {
      e.preventDefault()
      const approvalMode =
        form.querySelector<HTMLSelectElement>('[data-field="approvalMode"]')?.value === 'one_step'
          ? 'one_step'
          : 'two_step'
      const verifierUserId =
        form.querySelector<HTMLSelectElement>('[data-field="verifierUserId"]')?.value || null
      const approverUserId =
        form.querySelector<HTMLSelectElement>('[data-field="approverUserId"]')?.value || null
      const btn = form.querySelector<HTMLButtonElement>('[data-role="adm-bulk-rules-btn"]')!
      const prevText = btn.textContent
      btn.disabled = true
      btn.textContent = 'Aplicando...'
      void (async () => {
        try {
          const res = await applyObraApprovalRules(govObraId, {
            approvalMode,
            verifierUserId,
            approverUserId
          })
          setSuccess(
            `Alçada aplicada a ${res.foldersUpdated} pasta(s) da obra e vínculos de acesso atualizados.`
          )
          await loadGovernanceTabData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao aplicar alçada à obra.')
        } finally {
          btn.disabled = false
          btn.textContent = prevText
        }
      })()
      return
    }

    if (form.dataset.role === 'adm-smtp-test-form') {
      e.preventDefault()
      const testEmail = form.querySelector<HTMLInputElement>('[data-field="testEmail"]')?.value.trim() || undefined
      const btn = form.querySelector<HTMLButtonElement>('[data-role="adm-smtp-test-btn"]')!
      const prevText = btn.textContent
      btn.disabled = true
      btn.textContent = 'Testando SMTP...'
      void (async () => {
        try {
          const res = await sendAdminSmtpTest(testEmail)
          if (res.status === 'sent') {
            setSuccess(`E-mail de teste enviado via SMTP para ${res.recipientEmail}.`)
          } else if (res.status === 'skipped') {
            setSuccess(
              `SMTP não configurado em DEV (status: skipped_no_smtp). Tentativa registrada em email_logs para ${res.recipientEmail}.`
            )
          } else {
            setError(`Falha no envio SMTP para ${res.recipientEmail}: ${res.errorMessage ?? 'erro desconhecido'}`)
          }
          await loadGovernanceTabData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao executar teste SMTP.')
        } finally {
          btn.disabled = false
          btn.textContent = prevText
        }
      })()
      return
    }

    if (form.dataset.role === 'adm-dist-form' && govObraId) {
      e.preventDefault()
      const recipientName = form.querySelector<HTMLInputElement>('[data-field="recipientName"]')!.value.trim()
      const recipientEmail = form.querySelector<HTMLInputElement>('[data-field="recipientEmail"]')!.value.trim()
      const roleLabel = form.querySelector<HTMLInputElement>('[data-field="roleLabel"]')!.value.trim()
      const notifyOnObsolete = form.querySelector<HTMLInputElement>('[data-field="notifyOnObsolete"]')!.checked
      if (!recipientName || !recipientEmail) {
        setError('Informe nome e e-mail do destinatário.')
        return
      }
      void (async () => {
        try {
          await addObraDistributionRecipient(govObraId, {
            recipientName,
            recipientEmail,
            roleLabel: roleLabel || null,
            notifyOnObsolete
          })
          setSuccess(`Destinatário ${recipientEmail} adicionado à lista de distribuição.`)
          await loadGovernanceTabData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao adicionar destinatário.')
        }
      })()
      return
    }

    if (form.dataset.role === 'adm-new-obra-form') {
      e.preventDefault()
      const code = form.querySelector<HTMLInputElement>('[data-field="code"]')!.value.trim()
      const name = form.querySelector<HTMLInputElement>('[data-field="name"]')!.value.trim()
      const responsibleEngineer = form.querySelector<HTMLInputElement>('[data-field="responsibleEngineer"]')?.value.trim() || null
      const location = form.querySelector<HTMLInputElement>('[data-field="location"]')!.value.trim()
      const status = form.querySelector<HTMLSelectElement>('[data-field="status"]')!
        .value as 'ativa' | 'pausada' | 'concluida'
      const rawDocTypes = form.querySelector<HTMLInputElement>('[data-field="documentTypes"]')?.value ?? ''
      const documentTypes = rawDocTypes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const btn = form.querySelector<HTMLButtonElement>('[data-role="adm-save-obra"]')!
      if (!name) {
        setError('Informe o nome da obra.')
        return
      }
      void (async () => {
        btn.disabled = true
        try {
          const created = await createObra({
            code,
            name,
            responsibleEngineer,
            location: location || null,
            status,
            documentTypes
          })
          showNewObraForm = false
          setSuccess(`Obra ${created.code} — ${created.name} criada com as 31 pastas padrão.`)
          await refreshData()
          await options.onObrasMutated?.()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao criar obra.')
        } finally {
          btn.disabled = false
        }
      })()
      return
    }

    if (form.dataset.action === 'adm-edit-obra-form' && form.dataset.obraId) {
      e.preventDefault()
      const obraId = form.dataset.obraId
      const code = form.querySelector<HTMLInputElement>('[data-field="code"]')!.value.trim()
      const name = form.querySelector<HTMLInputElement>('[data-field="name"]')!.value.trim()
      const location = form.querySelector<HTMLInputElement>('[data-field="location"]')!.value.trim()
      const status = form.querySelector<HTMLSelectElement>('[data-field="status"]')!
        .value as 'ativa' | 'pausada' | 'concluida'
      const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]')
      if (btn) btn.disabled = true
      void (async () => {
        try {
          await updateObra(obraId, { code, name, location: location || null, status } as {
            name?: string
            location?: string | null
            status?: 'ativa' | 'pausada' | 'concluida'
          })
          editingObraId = null
          setSuccess('Dados da obra atualizados.')
          await refreshData()
          await options.onObrasMutated?.()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao atualizar obra.')
        } finally {
          if (btn) btn.disabled = false
        }
      })()
      return
    }

    if (form.dataset.role === 'adm-new-user-form') {
      e.preventDefault()
      const name = form.querySelector<HTMLInputElement>('[data-field="name"]')?.value.trim() ?? ''
      const email = form.querySelector<HTMLInputElement>('[data-field="email"]')?.value.trim() ?? ''
      const password = form.querySelector<HTMLInputElement>('[data-field="password"]')?.value ?? ''
      const role = form.querySelector<HTMLSelectElement>('[data-field="role"]')!.value as PlatformUserRole
      const btn = form.querySelector<HTMLButtonElement>('[data-role="adm-save-user"]')!

      if (newUserMode === 'google_invite') {
        if (!email || !email.includes('@')) {
          setError('Informe um e-mail válido para convidar via Google Auth.')
          return
        }
        const initialObraIds = Array.from(
          form.querySelectorAll<HTMLInputElement>('[data-invite-obra-id]:checked')
        )
          .map((input) => input.dataset.inviteObraId ?? '')
          .filter(Boolean)

        void (async () => {
          btn.disabled = true
          try {
            const { user: created, emailDelivery } = await createAdminUserApi({
              authMode: 'google_invite',
              email,
              ...(name ? { name } : {}),
              role,
              initialObraIds
            })
            showNewUserForm = false
            if (emailDelivery?.status === 'sent') {
              setSuccess(
                `Convite Google Auth criado e e-mail enviado para ${created.email} (${created.role.toUpperCase()}).`
              )
            } else if (emailDelivery?.status === 'failed') {
              setError(
                `Convite criado para ${created.email}, mas o envio do e-mail SMTP falhou: ${emailDelivery.errorMessage || 'erro desconhecido'}. O usuário já pode acessar manualmente via Google Auth.`
              )
            } else {
              setSuccess(
                `Convite Google Auth criado para ${created.email} (${created.role.toUpperCase()}). Aviso: e-mail não disparado pois o SMTP não está configurado no servidor.`
              )
            }
            await refreshData()
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Falha ao convidar usuário.')
          } finally {
            btn.disabled = false
          }
        })()
        return
      }

      if (!name || !email || password.length < 6) {
        setError('Preencha nome, e-mail válido e senha (mín. 6 caracteres).')
        return
      }
      void (async () => {
        btn.disabled = true
        try {
          const { user: created } = await createAdminUserApi({
            authMode: 'password',
            name,
            email,
            password,
            role
          })
          showNewUserForm = false
          setSuccess(`Usuário ${created.name} (${created.role}) cadastrado com sucesso.`)
          await refreshData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao cadastrar usuário.')
        } finally {
          btn.disabled = false
        }
      })()
      return
    }

    if (form.dataset.action === 'adm-edit-user-form' && form.dataset.userId) {
      e.preventDefault()
      const userId = form.dataset.userId
      const name = form.querySelector<HTMLInputElement>('[data-field="name"]')!.value.trim()
      const role = form.querySelector<HTMLSelectElement>('[data-field="role"]')!.value as PlatformUserRole
      const isActive = form.querySelector<HTMLSelectElement>('[data-field="isActive"]')!.value === 'true'
      const password = form.querySelector<HTMLInputElement>('[data-field="password"]')!.value
      const btn = form.querySelector<HTMLButtonElement>('button[type="submit"]')
      if (btn) btn.disabled = true
      void (async () => {
        try {
          await updateAdminUserApi(userId, {
            name,
            role,
            isActive,
            ...(password.trim().length > 0 ? { password } : {})
          })
          editingUserId = null
          setSuccess('Usuário atualizado com sucesso.')
          await refreshData()
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Falha ao atualizar usuário.')
        } finally {
          if (btn) btn.disabled = false
        }
      })()
    }
  })

  const onContextObraChange = (): void => {
    govObraId = contextObraSelect.value
    if (govObraId) {
      options.onSelectObra?.(govObraId)
    }
    if (activeTab === 'approvals' || activeTab === 'distribution' || activeTab === 'audit') {
      void loadGovernanceTabData()
    }
  }

  const onRefreshAdminClick = (): void => {
    void refreshData().then(() => {
      if (activeTab === 'approvals' || activeTab === 'distribution' || activeTab === 'audit') {
        void loadGovernanceTabData()
      }
      options.onStatusMessage?.('Painel administrativo atualizado.')
    })
  }

  contextObraSelect.addEventListener('change', onContextObraChange)
  refreshBtn.addEventListener('click', onRefreshAdminClick)

  return {
    element: root,
    load: refreshData,
    clear: () => {
      obras = []
      users = []
      permRows = []
      permUserMeta = null
      foldersCache.clear()
      renderContextObraSelect()
      bodyEl.innerHTML = ''
    },
    dispose: () => {
      contextObraSelect.removeEventListener('change', onContextObraChange)
      refreshBtn.removeEventListener('click', onRefreshAdminClick)
      root.remove()
    }
  }
}
