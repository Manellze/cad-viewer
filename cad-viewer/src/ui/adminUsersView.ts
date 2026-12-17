/**
 * adminUsersView.ts — Tela "Usuários & Permissões" (exclusiva para `admin`).
 *
 * Permite cadastrar usuários, alterar papel (`role`), ativar/desativar contas
 * e gerenciar vínculos por obra/disciplina (`obra_memberships`).
 */

import { ApiError } from '../api/client'
import type {
  DisciplineItem,
  ObraItem,
  PlatformUserRole
} from '../api/revisionsApi'
import {
  createAdminUser,
  deleteObraMembership,
  listAdminUsers,
  listObraMemberships,
  updateAdminUser,
  upsertObraMembership,
  type AdminMembershipItem,
  type AdminUserItem
} from '../api/usersApi'

export interface AdminUsersViewOptions {
  onStatusMessage?: (message: string) => void
}

export interface AdminUsersViewController {
  element: HTMLElement
  load: (ctx: {
    obraId: string | null
    obras: readonly ObraItem[]
    disciplines: readonly DisciplineItem[]
  }) => Promise<void>
  clear: () => void
  dispose: () => void
}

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

export function createAdminUsersView(
  options: AdminUsersViewOptions = {}
): AdminUsersViewController {
  const root = document.createElement('section')
  root.className = 'p2-view admin-users-view'
  root.dataset.role = 'admin-users-view'

  root.innerHTML = `
    <p class="platform-error" data-role="adm-error" hidden></p>
    <p class="platform-success" data-role="adm-success" hidden></p>

    <div class="admin-grid">
      <div class="admin-card">
        <div class="admin-card__head">
          <h3>Usuários do Sistema</h3>
          <span class="panel-card__badge" data-role="adm-users-count">0</span>
        </div>

        <form class="admin-form" data-role="adm-create-user-form" novalidate>
          <div class="admin-form__grid">
            <input type="text" class="layers-dock__filter" data-field="name" placeholder="Nome completo *" required />
            <input type="email" class="layers-dock__filter" data-field="email" placeholder="E-mail *" required />
            <input type="password" class="layers-dock__filter" data-field="password" placeholder="Senha inicial (min 6) *" required />
            <select class="platform-select" data-field="role" aria-label="Papel do usuário">
              ${ALL_ROLES.map((r) => `<option value="${r}">${r}</option>`).join('')}
            </select>
          </div>
          <button type="submit" class="btn btn--primary platform-submit-btn" data-action="adm-create-user">
            + Cadastrar usuário
          </button>
        </form>

        <div class="admin-table-scroll">
          <table class="compare-layers-table">
            <thead>
              <tr>
                <th>Usuário</th>
                <th>Papel</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody data-role="adm-users-tbody"></tbody>
          </table>
        </div>
      </div>

      <div class="admin-card">
        <div class="admin-card__head">
          <h3>Vínculos na Obra (obra_memberships)</h3>
          <span class="panel-card__badge" data-role="adm-members-count">0</span>
        </div>

        <form class="admin-form" data-role="adm-membership-form" novalidate>
          <div class="admin-form__grid">
            <select class="platform-select" data-field="m-user" aria-label="Selecionar usuário"></select>
            <select class="platform-select" data-field="m-role-override" aria-label="Sobrescrever papel na obra">
              <option value="">Papel padrão do usuário</option>
              ${ALL_ROLES.map((r) => `<option value="${r}">Override: ${r}</option>`).join('')}
            </select>
          </div>
          <div class="admin-disc-checks" data-role="adm-disc-checks"></div>
          <button type="submit" class="btn btn--primary platform-submit-btn" data-action="adm-save-membership">
            Salvar vínculo na obra
          </button>
        </form>

        <div class="admin-table-scroll">
          <table class="compare-layers-table">
            <thead>
              <tr>
                <th>Usuário</th>
                <th>Papel efetivo</th>
                <th>Disciplinas</th>
                <th></th>
              </tr>
            </thead>
            <tbody data-role="adm-members-tbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `

  const errorEl = root.querySelector<HTMLParagraphElement>('[data-role="adm-error"]')!
  const successEl = root.querySelector<HTMLParagraphElement>('[data-role="adm-success"]')!
  const usersCountEl = root.querySelector<HTMLSpanElement>('[data-role="adm-users-count"]')!
  const membersCountEl = root.querySelector<HTMLSpanElement>('[data-role="adm-members-count"]')!
  const createUserForm = root.querySelector<HTMLFormElement>('[data-role="adm-create-user-form"]')!
  const usersTbody = root.querySelector<HTMLTableSectionElement>('[data-role="adm-users-tbody"]')!
  const membershipForm = root.querySelector<HTMLFormElement>('[data-role="adm-membership-form"]')!
  const memberUserSelect = membershipForm.querySelector<HTMLSelectElement>('[data-field="m-user"]')!
  const memberRoleSelect = membershipForm.querySelector<HTMLSelectElement>('[data-field="m-role-override"]')!
  const discChecksEl = root.querySelector<HTMLDivElement>('[data-role="adm-disc-checks"]')!
  const membersTbody = root.querySelector<HTMLTableSectionElement>('[data-role="adm-members-tbody"]')!

  let activeObraId: string | null = null
  let disciplines: readonly DisciplineItem[] = []
  let users: AdminUserItem[] = []
  let memberships: AdminMembershipItem[] = []

  const setError = (msg: string | null): void => {
    errorEl.hidden = !msg
    errorEl.textContent = msg ?? ''
    if (msg) successEl.hidden = true
  }

  const setSuccess = (msg: string | null): void => {
    successEl.hidden = !msg
    successEl.textContent = msg ?? ''
    if (msg) errorEl.hidden = true
  }

  const renderUsers = (): void => {
    usersCountEl.textContent = String(users.length)
    memberUserSelect.innerHTML = users
      .map(
        (u) =>
          `<option value="${escapeHtml(u.id)}">${escapeHtml(u.name)} (${escapeHtml(u.email)} · ${escapeHtml(u.role)})</option>`
      )
      .join('')

    usersTbody.innerHTML = users
      .map((u) => {
        const roleOpts = ALL_ROLES.map(
          (r) => `<option value="${r}"${r === u.role ? ' selected' : ''}>${r}</option>`
        ).join('')
        return `
          <tr>
            <td>
              <strong>${escapeHtml(u.name)}</strong><br/>
              <span class="compare-files-caption">${escapeHtml(u.email)}</span>
            </td>
            <td>
              <select class="annotation-card__status-select" data-action="adm-change-role" data-user-id="${escapeHtml(u.id)}">
                ${roleOpts}
              </select>
            </td>
            <td>
              <button type="button" class="layers-dock__btn ${u.is_active ? 'platform-btn--accent' : ''}" data-action="adm-toggle-active" data-user-id="${escapeHtml(u.id)}" data-active="${String(u.is_active)}">
                ${u.is_active ? 'Ativo' : 'Inativo'}
              </button>
            </td>
          </tr>
        `
      })
      .join('')
  }

  const renderMemberships = (): void => {
    membersCountEl.textContent = String(memberships.length)
    discChecksEl.innerHTML = disciplines.length
      ? `<span class="compare-files-caption">Disciplinas permitidas (nenhuma marcada = todas):</span><div class="admin-disc-row">${disciplines
          .map(
            (d) =>
              `<label class="compare-toggle"><input type="checkbox" data-disc-id="${escapeHtml(d.id)}" /><span>${escapeHtml(d.code)}</span></label>`
          )
          .join('')}</div>`
      : '<span class="compare-files-caption">Sem disciplinas cadastradas.</span>'

    if (memberships.length === 0) {
      membersTbody.innerHTML = '<tr><td colspan="4">Nenhum usuário vinculado a esta obra.</td></tr>'
      return
    }

    membersTbody.innerHTML = memberships
      .map((m) => {
        const effRole = m.role_override ?? m.user_role
        const discLabels =
          Array.isArray(m.disciplines_allowed) && m.disciplines_allowed.length > 0
            ? m.disciplines_allowed
                .map((id) => disciplines.find((d) => d.id === id)?.code ?? id.slice(0, 6))
                .join(', ')
            : 'Todas'
        return `
          <tr>
            <td>
              <strong>${escapeHtml(m.user_name)}</strong><br/>
              <span class="compare-files-caption">${escapeHtml(m.user_email)}</span>
            </td>
            <td><span class="inbox-tag">${escapeHtml(effRole)}</span></td>
            <td>${escapeHtml(discLabels)}</td>
            <td>
              <button type="button" class="layers-dock__btn" data-action="adm-del-membership" data-user-id="${escapeHtml(m.user_id)}">Remover</button>
            </td>
          </tr>
        `
      })
      .join('')
  }

  const refreshAll = async (): Promise<void> => {
    try {
      setError(null)
      users = await listAdminUsers()
      renderUsers()
      if (activeObraId) {
        memberships = await listObraMemberships(activeObraId)
      } else {
        memberships = []
      }
      renderMemberships()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return
      setError(err instanceof Error ? err.message : 'Falha ao carregar usuários e vínculos.')
    }
  }

  createUserForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const name = createUserForm.querySelector<HTMLInputElement>('[data-field="name"]')!.value.trim()
    const email = createUserForm.querySelector<HTMLInputElement>('[data-field="email"]')!.value.trim()
    const password = createUserForm.querySelector<HTMLInputElement>('[data-field="password"]')!.value
    const role = createUserForm.querySelector<HTMLSelectElement>('[data-field="role"]')!.value as PlatformUserRole
    const btn = createUserForm.querySelector<HTMLButtonElement>('[data-action="adm-create-user"]')!

    if (!name || !email || password.length < 6) {
      setError('Preencha nome, e-mail válido e senha (mínimo 6 caracteres).')
      return
    }

    void (async () => {
      btn.disabled = true
      setError(null)
      try {
        const created = await createAdminUser({ name, email, password, role })
        createUserForm.reset()
        await refreshAll()
        const msg = `Usuário ${created.name} (${created.role}) cadastrado.`
        setSuccess(msg)
        options.onStatusMessage?.(msg)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao cadastrar usuário.')
      } finally {
        btn.disabled = false
      }
    })()
  })

  usersTbody.addEventListener('change', (e) => {
    const sel = e.target
    if (!(sel instanceof HTMLSelectElement) || sel.dataset.action !== 'adm-change-role') return
    const userId = sel.dataset.userId
    if (!userId) return
    sel.disabled = true
    void (async () => {
      try {
        await updateAdminUser(userId, { role: sel.value as PlatformUserRole })
        await refreshAll()
        setSuccess('Papel do usuário atualizado e registrado no audit_logs.')
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao atualizar papel.')
        await refreshAll()
      } finally {
        sel.disabled = false
      }
    })()
  })

  usersTbody.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>(
      '[data-action="adm-toggle-active"]'
    )
    if (!btn?.dataset.userId) return
    const nextActive = btn.dataset.active !== 'true'
    btn.disabled = true
    void (async () => {
      try {
        await updateAdminUser(btn.dataset.userId!, { isActive: nextActive })
        await refreshAll()
        setSuccess(`Conta ${nextActive ? 'ativada' : 'desativada'} com sucesso.`)
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao alterar status da conta.')
      } finally {
        btn.disabled = false
      }
    })()
  })

  membershipForm.addEventListener('submit', (e) => {
    e.preventDefault()
    if (!activeObraId) {
      setError('Selecione uma obra no topo da tela para vincular usuários.')
      return
    }
    const userId = memberUserSelect.value
    const roleOverride = (memberRoleSelect.value || null) as PlatformUserRole | null
    const checkedDiscs = Array.from(
      discChecksEl.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')
    )
      .map((cb) => cb.dataset.discId ?? '')
      .filter(Boolean)
    const btn = membershipForm.querySelector<HTMLButtonElement>('[data-action="adm-save-membership"]')!

    void (async () => {
      btn.disabled = true
      setError(null)
      try {
        await upsertObraMembership(activeObraId!, {
          userId,
          roleOverride,
          disciplinesAllowed: checkedDiscs
        })
        await refreshAll()
        setSuccess('Vínculo do usuário na obra salvo com sucesso.')
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao salvar vínculo.')
      } finally {
        btn.disabled = false
      }
    })()
  })

  membersTbody.addEventListener('click', (e) => {
    const btn = (e.target instanceof HTMLElement ? e.target : null)?.closest<HTMLButtonElement>(
      '[data-action="adm-del-membership"]'
    )
    if (!btn?.dataset.userId || !activeObraId) return
    btn.disabled = true
    void (async () => {
      try {
        await deleteObraMembership(activeObraId!, btn.dataset.userId!)
        await refreshAll()
        setSuccess('Vínculo removido da obra.')
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Falha ao remover vínculo.')
      } finally {
        btn.disabled = false
      }
    })()
  })

  return {
    element: root,
    load: async (ctx) => {
      activeObraId = ctx.obraId
      disciplines = ctx.disciplines
      await refreshAll()
    },
    clear: () => {
      users = []
      memberships = []
      usersTbody.innerHTML = ''
      membersTbody.innerHTML = ''
    },
    dispose: () => {
      root.remove()
    }
  }
}
