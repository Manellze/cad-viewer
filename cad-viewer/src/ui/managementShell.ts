/**
 * managementShell.ts — Base estrutural da nova interface centrada em Gestão
 * de Projetos, Contratos, Permissões, Fluxos de Validação/Autorização, Entregas,
 * Pendências e Auditoria.
 *
 * Os visualizadores técnicos (CAD @mlightcad, PDF e BIM/IFC) passam a ser
 * tratados exclusivamente como ferramentas auxiliares abertas sob demanda
 * (via overlay/modal ou modo ferramenta com retorno imediato).
 */

import type { ActiveRevisionContext, PlatformUser } from '../api/revisionsApi'

export type ManagementSectionId =
  | 'obras-pastas'
  | 'projetos-contratos'
  | 'validacao-alcadas'
  | 'pendencias'
  | 'kanban-entregas'
  | 'relatorios-auditoria'
  | 'administracao'

export type TechnicalToolKind = 'cad' | 'pdf' | 'bim'

export interface TechnicalToolLaunchRequest {
  tool: TechnicalToolKind
  context: ActiveRevisionContext | null
  file?: File
  presentation: 'modal' | 'tool-screen'
}

export interface ManagementNavItem {
  id: ManagementSectionId
  label: string
  adminOnly?: boolean
  badgeCount?: number
}

export const DEFAULT_MANAGEMENT_NAV: readonly ManagementNavItem[] = [
  { id: 'obras-pastas', label: 'Obras e Pastas' },
  { id: 'projetos-contratos', label: 'Projetos e Contratos' },
  { id: 'validacao-alcadas', label: 'Validação e Alçadas' },
  { id: 'pendencias', label: 'Apontamentos e Pendências' },
  { id: 'kanban-entregas', label: 'Kanban e Entregas' },
  { id: 'relatorios-auditoria', label: 'Relatórios e Auditoria' },
  { id: 'administracao', label: 'Administração', adminOnly: true }
]

export interface ManagementShellOptions {
  onSelectSection: (section: ManagementSectionId) => void
  onLaunchTool: (request: TechnicalToolLaunchRequest) => void
  onLogout: () => void
}

export interface ManagementShellController {
  element: HTMLElement
  contentHost: HTMLElement
  setUser: (user: PlatformUser | null) => void
  setActiveSection: (section: ManagementSectionId) => void
  setBadge: (section: ManagementSectionId, count: number) => void
  dispose: () => void
}

/**
 * Cria a casca (shell) da interface orientada à logística de gestão,
 * sem acoplar controles de desenho CAD no cabeçalho principal.
 */
export function createManagementShell(
  options: ManagementShellOptions
): ManagementShellController {
  const root = document.createElement('div')
  root.className = 'mgmt-shell'
  root.dataset.role = 'management-shell'

  root.innerHTML = `
    <aside class="mgmt-rail" aria-label="Navegação de Gestão">
      <div class="mgmt-rail__brand">
        <strong>AC Gestão Técnica</strong>
        <span>Projetos · Contratos · Obras</span>
      </div>
      <nav class="mgmt-rail__nav" data-role="mgmt-nav"></nav>
      <div class="mgmt-rail__footer">
        <div class="mgmt-rail__user" data-role="mgmt-user"></div>
        <button type="button" class="layers-dock__btn" data-action="mgmt-logout">Sair</button>
      </div>
    </aside>
    <main class="mgmt-main" data-role="mgmt-content-host"></main>
  `

  const navHost = root.querySelector<HTMLElement>('[data-role="mgmt-nav"]')!
  const userHost = root.querySelector<HTMLElement>('[data-role="mgmt-user"]')!
  const logoutBtn = root.querySelector<HTMLButtonElement>('[data-action="mgmt-logout"]')!
  const contentHost = root.querySelector<HTMLElement>('[data-role="mgmt-content-host"]')!

  let currentUser: PlatformUser | null = null
  let activeSection: ManagementSectionId = 'obras-pastas'
  const badges = new Map<ManagementSectionId, number>()

  const renderNav = (): void => {
    const isAdmin = currentUser?.role === 'admin'
    navHost.innerHTML = DEFAULT_MANAGEMENT_NAV.filter((item) => !item.adminOnly || isAdmin)
      .map((item) => {
        const count = badges.get(item.id) ?? 0
        const activeClass = item.id === activeSection ? ' is-active' : ''
        const badgeHtml =
          count > 0 ? `<span class="inbox-nav-badge">${count}</span>` : ''
        return `
          <button type="button" class="mgmt-rail__btn${activeClass}" data-section="${item.id}">
            <span>${item.label}</span>
            ${badgeHtml}
          </button>
        `
      })
      .join('')
  }

  const onNavClick = (event: MouseEvent): void => {
    const btn = (event.target instanceof HTMLElement ? event.target : null)?.closest<HTMLButtonElement>(
      '[data-section]'
    )
    if (!btn?.dataset.section) return
    activeSection = btn.dataset.section as ManagementSectionId
    renderNav()
    options.onSelectSection(activeSection)
  }

  const onLogoutClick = (): void => {
    options.onLogout()
  }

  navHost.addEventListener('click', onNavClick)
  logoutBtn.addEventListener('click', onLogoutClick)
  renderNav()

  return {
    element: root,
    contentHost,
    setUser: (user) => {
      currentUser = user
      userHost.textContent = user ? `${user.name} (${user.role})` : 'Não autenticado'
      renderNav()
    },
    setActiveSection: (section) => {
      activeSection = section
      renderNav()
    },
    setBadge: (section, count) => {
      badges.set(section, Math.max(0, Math.round(count)))
      renderNav()
    },
    dispose: () => {
      navHost.removeEventListener('click', onNavClick)
      logoutBtn.removeEventListener('click', onLogoutClick)
      root.remove()
    }
  }
}
