/**
 * loginView.ts — Tela de Login dedicada (AC Gestão Técnica — Blueprint Azul Dark).
 *
 * Regras:
 *  - Produção (`!import.meta.env.DEV`): exclusivamente Google OAuth (sem formulário local,
 *    sem gaveta DEV e sem badge DEV).
 *  - Desenvolvimento (`import.meta.env.DEV`): formulário local E-mail/Usuário + Senha
 *    (`POST /api/auth/local-login`), Google Auth e gaveta recolhível "Acesso Rápido DEV"
 *    com select de usuários cadastrados + 7 perfis RBAC.
 *  - Estilos 100% isolados em `src/styles/login.css` sob `.ac-login-screen`.
 */

import '../styles/login.css'
import { ApiError } from '../api/client'
import {
  fetchAuthConfig,
  fetchAuthMe,
  fetchDevQuickUsers,
  loginDevAdmin,
  loginLocalDev,
  loginWithGoogleToken,
  type AuthMeResponse,
  type PlatformUser
} from '../api/revisionsApi'

export interface LoginViewOptions {
  onAuthenticated: (auth: AuthMeResponse) => void | Promise<void>
}

export interface LoginViewController {
  element: HTMLElement
  show: (noticeMessage?: string | null) => void
  hide: () => void
  dispose: () => void
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (cfg: {
            client_id: string
            callback: (resp: { credential?: string }) => void
          }) => void
          renderButton: (el: HTMLElement, opts: Record<string, unknown>) => void
        }
      }
    }
  }
}

const FALLBACK_DEV_PROFILES: ReadonlyArray<{ label: string; email: string; span2?: boolean }> = [
  { label: 'Admin', email: 'admin@local' },
  { label: 'Projetista', email: 'projetista@local' },
  { label: 'Verificador', email: 'verificador@local' },
  { label: 'Aprovador', email: 'aprovador@local' },
  { label: 'Obra', email: 'obra@local' },
  { label: 'Orçamento', email: 'orcamento@local' },
  { label: 'Leitor', email: 'leitor@local', span2: true }
]

const GOOGLE_G_ICON = `
  <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#4285F4" d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.54-1.14 2.85-2.4 3.72v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.97z" />
    <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24z" />
    <path fill="#FBBC05" d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14z" />
    <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96z" />
  </svg>
`

const BLUEPRINT_BACKGROUND_SVG = `
  <div class="ac-blueprint-stage" aria-hidden="true">
    <svg class="ac-blueprint-svg" viewBox="0 0 1600 940" preserveAspectRatio="xMidYMid slice" fill="none" xmlns="http://www.w3.org/2000/svg">
      <rect x="24" y="20" width="1552" height="900" stroke="#ffffff" stroke-opacity="0.22" stroke-width="1" />

      <g stroke="#ffffff" stroke-opacity="0.2" stroke-width="0.9" stroke-dasharray="6 6">
        <line x1="120" y1="75" x2="120" y2="870" />
        <line x1="430" y1="75" x2="430" y2="870" />
        <line x1="1170" y1="75" x2="1170" y2="870" />
        <line x1="1480" y1="75" x2="1480" y2="870" />
        <line x1="65" y1="225" x2="515" y2="225" />
        <line x1="65" y1="725" x2="515" y2="725" />
        <line x1="1085" y1="225" x2="1535" y2="225" />
        <line x1="1085" y1="725" x2="1535" y2="725" />
      </g>

      <!-- LADO ESQUERDO: PLANTA BAIXA DWG 2D -->
      <g>
        <g stroke="#ffffff" stroke-opacity="0.85" stroke-width="1.2" font-family="JetBrains Mono, monospace" font-size="10.5" font-weight="700" fill="#ffffff" text-anchor="middle">
          <circle cx="120" cy="130" r="13" fill="rgba(8,55,120,0.65)" />
          <text x="120" y="134" stroke="none">A</text>
          <line x1="120" y1="143" x2="120" y2="225" stroke-dasharray="3 3" stroke-opacity="0.55" />

          <circle cx="430" cy="130" r="13" fill="rgba(8,55,120,0.65)" />
          <text x="430" y="134" stroke="none">B</text>
          <line x1="430" y1="143" x2="430" y2="225" stroke-dasharray="3 3" stroke-opacity="0.55" />

          <circle cx="62" cy="225" r="13" fill="rgba(8,55,120,0.65)" />
          <text x="62" y="229" stroke="none">01</text>

          <circle cx="62" cy="725" r="13" fill="rgba(8,55,120,0.65)" />
          <text x="62" y="729" stroke="none">02</text>
        </g>

        <g stroke="#ffffff" stroke-linecap="square">
          <rect x="120" y="225" width="310" height="500" stroke-opacity="0.92" stroke-width="2" fill="rgba(255,255,255,0.04)" />
          <rect x="130" y="235" width="290" height="480" stroke-opacity="0.58" stroke-width="1.1" />

          <line x1="190" y1="225" x2="360" y2="225" stroke="#0b4694" stroke-width="3.2" />
          <line x1="190" y1="228" x2="280" y2="228" stroke="#ffffff" stroke-width="1.4" />
          <line x1="270" y1="232" x2="360" y2="232" stroke="#ffffff" stroke-width="1.4" />

          <line x1="130" y1="405" x2="295" y2="405" stroke-opacity="0.85" stroke-width="1.6" />
          <line x1="345" y1="405" x2="420" y2="405" stroke-opacity="0.85" stroke-width="1.6" />
          <line x1="275" y1="235" x2="275" y2="355" stroke-opacity="0.78" stroke-width="1.4" />
          <line x1="275" y1="405" x2="275" y2="575" stroke-opacity="0.85" stroke-width="1.6" />
          <line x1="130" y1="575" x2="225" y2="575" stroke-opacity="0.85" stroke-width="1.6" />
          <line x1="275" y1="575" x2="420" y2="575" stroke-opacity="0.85" stroke-width="1.6" />

          <path d="M 295 405 A 50 50 0 0 1 345 355" stroke-opacity="0.68" stroke-width="1.1" stroke-dasharray="3 3" />
          <line x1="345" y1="405" x2="345" y2="355" stroke-opacity="0.88" stroke-width="1.3" />

          <path d="M 225 575 A 50 50 0 0 0 275 625" stroke-opacity="0.68" stroke-width="1.1" stroke-dasharray="3 3" />
          <line x1="275" y1="575" x2="275" y2="625" stroke-opacity="0.88" stroke-width="1.3" />
        </g>

        <g fill="#ffffff" stroke="#ffffff" stroke-width="1">
          <rect x="115" y="220" width="12" height="12" />
          <rect x="269" y="220" width="12" height="12" />
          <rect x="423" y="220" width="12" height="12" />
          <rect x="115" y="399" width="12" height="12" />
          <rect x="269" y="399" width="12" height="12" />
          <rect x="423" y="399" width="12" height="12" />
          <rect x="115" y="718" width="12" height="12" />
          <rect x="269" y="718" width="12" height="12" />
          <rect x="423" y="718" width="12" height="12" />
        </g>

        <g font-family="JetBrains Mono, monospace" font-size="10" fill="#ffffff" fill-opacity="0.72" text-anchor="middle">
          <text x="202" y="320">SALA TÉCNICA</text>
          <text x="348" y="320">VARANDA</text>
          <text x="202" y="492">SUÍTE 01</text>
          <text x="348" y="492">HALL</text>
          <text x="275" y="655">ÁREA DE SERVIÇO</text>
        </g>

        <g fill="none" stroke-linecap="round">
          <line x1="120" y1="180" x2="120" y2="214" stroke="#facc15" stroke-opacity="0.75" stroke-width="1.1" />
          <line x1="430" y1="180" x2="430" y2="214" stroke="#facc15" stroke-opacity="0.75" stroke-width="1.1" />
          <line x1="104" y1="190" x2="446" y2="190" stroke="#facc15" stroke-opacity="0.55" stroke-width="1.3" />
          <line class="ac-yellow-beam-forward" x1="104" y1="190" x2="446" y2="190" stroke="#facc15" stroke-width="2.6" />
          <line x1="115" y1="195" x2="125" y2="185" stroke="#facc15" stroke-width="1.8" />
          <line x1="270" y1="195" x2="280" y2="185" stroke="#facc15" stroke-width="1.8" />
          <line x1="425" y1="195" x2="435" y2="185" stroke="#facc15" stroke-width="1.8" />

          <line x1="84" y1="225" x2="110" y2="225" stroke="#facc15" stroke-opacity="0.75" stroke-width="1.1" />
          <line x1="84" y1="405" x2="110" y2="405" stroke="#facc15" stroke-opacity="0.75" stroke-width="1.1" />
          <line x1="84" y1="725" x2="110" y2="725" stroke="#facc15" stroke-opacity="0.75" stroke-width="1.1" />
          <line x1="92" y1="210" x2="92" y2="740" stroke="#facc15" stroke-opacity="0.55" stroke-width="1.3" />
          <line class="ac-yellow-beam-reverse" x1="92" y1="210" x2="92" y2="740" stroke="#facc15" stroke-width="2.6" />
          <line x1="87" y1="230" x2="97" y2="220" stroke="#facc15" stroke-width="1.8" />
          <line x1="87" y1="410" x2="97" y2="400" stroke="#facc15" stroke-width="1.8" />
          <line x1="87" y1="730" x2="97" y2="720" stroke="#facc15" stroke-width="1.8" />

          <path d="M 130 715 L 275 575 L 420 405 L 495 405" stroke="#facc15" stroke-opacity="0.38" stroke-width="1.3" stroke-dasharray="5 5" />
          <path class="ac-yellow-beam-forward" d="M 130 715 L 275 575 L 420 405 L 495 405" stroke="#facc15" stroke-width="2.4" />
        </g>

        <g font-family="JetBrains Mono, monospace" font-size="10.5" font-weight="700" fill="#facc15" text-anchor="middle">
          <text x="198" y="179">2.50m</text>
          <text x="352" y="179">2.50m</text>
          <text x="78" y="318" transform="rotate(-90 78 318)">2.40m</text>
          <text x="78" y="568" transform="rotate(-90 78 568)">4.10m</text>

          <rect x="269" y="569" width="12" height="12" fill="none" stroke="#facc15" stroke-width="1.6" />
          <circle cx="275" cy="575" r="3.2" fill="#facc15" />

          <circle class="ac-yellow-node-pulse" cx="420" cy="405" r="9.5" fill="none" stroke="#facc15" stroke-width="1.4" />
          <circle cx="420" cy="405" r="3.8" fill="#facc15" />
          <circle cx="495" cy="405" r="3" fill="#facc15" />
        </g>
      </g>

      <!-- LADO DIREITO: PERSPECTIVA ISOMÉTRICA ESTRUTURAL BIM 3D -->
      <g>
        <g stroke="#ffffff" stroke-linejoin="round">
          <polygon points="1330,618 1515,714 1330,810 1145,714" stroke-opacity="0.82" stroke-width="1.7" fill="rgba(255,255,255,0.04)" />
          <polygon points="1330,592 1515,688 1330,784 1145,688" stroke-opacity="0.62" stroke-width="1.2" fill="rgba(255,255,255,0.03)" />
          <line x1="1145" y1="688" x2="1145" y2="714" stroke-opacity="0.82" stroke-width="1.5" />
          <line x1="1330" y1="784" x2="1330" y2="810" stroke-opacity="0.82" stroke-width="1.5" />
          <line x1="1515" y1="688" x2="1515" y2="714" stroke-opacity="0.82" stroke-width="1.5" />

          <polygon points="1330,500 1475,575 1330,650 1185,575" stroke-opacity="0.85" stroke-width="1.5" fill="rgba(255,255,255,0.04)" />
          <polygon points="1330,408 1475,483 1330,558 1185,483" stroke-opacity="0.88" stroke-width="1.5" fill="rgba(255,255,255,0.05)" />
          <polygon points="1330,316 1475,391 1330,466 1185,391" stroke-opacity="0.90" stroke-width="1.5" fill="rgba(255,255,255,0.05)" />
          <polygon points="1330,224 1475,299 1330,374 1185,299" stroke-opacity="0.96" stroke-width="1.9" fill="rgba(255,255,255,0.08)" />
          <polygon points="1330,211 1475,286 1330,361 1185,286" stroke-opacity="0.72" stroke-width="1.2" />

          <line x1="1330" y1="224" x2="1330" y2="592" stroke-opacity="0.38" stroke-width="1.1" />
          <line x1="1475" y1="286" x2="1475" y2="666" stroke-opacity="0.92" stroke-width="1.8" />
          <line x1="1330" y1="361" x2="1330" y2="741" stroke-opacity="0.95" stroke-width="1.9" />
          <line x1="1185" y1="286" x2="1185" y2="666" stroke-opacity="0.92" stroke-width="1.8" />
          <line x1="1257" y1="323" x2="1257" y2="703" stroke-opacity="0.52" stroke-width="1.2" />
          <line x1="1402" y1="323" x2="1402" y2="703" stroke-opacity="0.52" stroke-width="1.2" />

          <polygon points="1330,188 1372,210 1330,232 1288,210" stroke-opacity="0.9" stroke-width="1.4" fill="rgba(255,255,255,0.09)" />
          <line x1="1288" y1="210" x2="1288" y2="630" stroke-opacity="0.52" stroke-width="1.1" stroke-dasharray="4 3" />
          <line x1="1372" y1="210" x2="1372" y2="630" stroke-opacity="0.52" stroke-width="1.1" stroke-dasharray="4 3" />
          <line x1="1330" y1="232" x2="1330" y2="652" stroke-opacity="0.62" stroke-width="1.2" />
        </g>

        <g fill="none" stroke-linecap="round" stroke-linejoin="round">
          <path d="M 1105 299 L 1185 299 L 1330 224 L 1475 299 L 1330 374 L 1330 741"
            stroke="#facc15" stroke-opacity="0.38" stroke-width="1.3" />
          <path class="ac-yellow-beam-forward" d="M 1105 299 L 1185 299 L 1330 224 L 1475 299 L 1330 374 L 1330 741"
            stroke="#facc15" stroke-width="2.6" />

          <path d="M 1475 483 L 1330 558 L 1185 483 L 1105 483"
            stroke="#facc15" stroke-opacity="0.36" stroke-width="1.3" />
          <path class="ac-yellow-beam-reverse" d="M 1475 483 L 1330 558 L 1185 483 L 1105 483"
            stroke="#facc15" stroke-width="2.4" />
        </g>

        <g>
          <circle cx="1330" cy="224" r="4" fill="#facc15" />
          <circle class="ac-yellow-node-pulse" cx="1330" cy="224" r="10.5" fill="none" stroke="#facc15" stroke-width="1.3" />

          <circle cx="1330" cy="558" r="4" fill="#facc15" />
          <circle class="ac-yellow-node-pulse" cx="1330" cy="558" r="10" fill="none" stroke="#facc15" stroke-width="1.3" />

          <circle cx="1105" cy="299" r="3" fill="#facc15" />
          <circle cx="1105" cy="483" r="3" fill="#facc15" />

          <g font-family="JetBrains Mono, monospace" font-size="10" text-anchor="start">
            <line x1="1484" y1="299" x2="1504" y2="299" stroke="#facc15" stroke-width="1.4" />
            <text x="1509" y="302" fill="#facc15" font-weight="700">+12.80m</text>

            <line x1="1484" y1="483" x2="1504" y2="483" stroke="#ffffff" stroke-opacity="0.7" stroke-width="1.1" />
            <text x="1509" y="486" fill="#ffffff" fill-opacity="0.9">+06.40m</text>

            <line x1="1522" y1="688" x2="1540" y2="688" stroke="#ffffff" stroke-opacity="0.7" stroke-width="1.1" />
            <text x="1544" y="691" fill="#ffffff" fill-opacity="0.9">±00.00m</text>
          </g>
        </g>
      </g>
    </svg>
  </div>
`

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function getErrorText(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error && error.message.trim()) return error.message
  return 'Falha ao autenticar. Verifique a conexão com a API.'
}

function loadGoogleGsiScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) {
      resolve()
      return
    }
    const existing = document.querySelector<HTMLScriptElement>('script[data-gsi="true"]')
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true })
      existing.addEventListener('error', () => reject(new Error('Falha ao carregar Google Auth')), {
        once: true
      })
      return
    }
    const script = document.createElement('script')
    script.src = 'https://accounts.google.com/gsi/client'
    script.async = true
    script.defer = true
    script.dataset.gsi = 'true'
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Falha ao carregar Google Auth'))
    document.head.appendChild(script)
  })
}

export function createLoginView(options: LoginViewOptions): LoginViewController {
  const screen = document.createElement('div')
  screen.className = 'ac-login-screen'
  screen.dataset.role = 'login-screen'

  const isDev = Boolean(import.meta.env.DEV)

  screen.innerHTML = `
    ${BLUEPRINT_BACKGROUND_SVG}

    <main class="ac-login-viewport">
      <div class="ac-login-frame-outer">
        <span class="ac-cad-crosshair ac-cad-crosshair--tl" aria-hidden="true"></span>
        <span class="ac-cad-crosshair ac-cad-crosshair--tr" aria-hidden="true"></span>
        <span class="ac-cad-crosshair ac-cad-crosshair--bl" aria-hidden="true"></span>
        <span class="ac-cad-crosshair ac-cad-crosshair--br" aria-hidden="true"></span>

        <section class="ac-login-card" aria-labelledby="login-title">
          <span class="ac-card-tick ac-card-tick--tl" aria-hidden="true"></span>
          <span class="ac-card-tick ac-card-tick--tr" aria-hidden="true"></span>
          <span class="ac-card-tick ac-card-tick--bl" aria-hidden="true"></span>
          <span class="ac-card-tick ac-card-tick--br" aria-hidden="true"></span>

          <div class="ac-titleblock-strip">
            <span>PRANCHA <strong>AC-00</strong> • AUTENTICAÇÃO</span>
            <span>ESC 1:50</span>
          </div>

          <header class="ac-card-header">
            <div class="ac-brand-lockup">
              <div class="ac-brand-emblem" aria-hidden="true">
                <svg width="34" height="34" viewBox="0 0 64 64" fill="none">
                  <rect width="64" height="64" rx="14" fill="#091d3d" />
                  <rect x="2" y="2" width="60" height="60" rx="12" stroke="#1d63c8" stroke-width="2" stroke-opacity="0.7" />
                  <path d="M16 46L32 15L48 46" stroke="#ffffff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" />
                  <path d="M23 36H41" stroke="#facc15" stroke-width="5.5" stroke-linecap="round" />
                  <rect x="48" y="8" width="8" height="8" rx="1.5" fill="#facc15" />
                </svg>
              </div>
              <div>
                <h1 id="login-title" class="ac-card-title">AC Gestão de Projetos</h1>
                <p class="ac-card-subtitle">AC ENGENHARIA • Governança, BIM &amp; Obras</p>
              </div>
            </div>
            ${isDev ? '<span class="ac-env-pill" data-role="env-badge">DEV</span>' : ''}
          </header>

          <div class="ac-card-body">
            <div class="ac-status-strip" data-role="login-status-strip" role="status" hidden>
              <div class="ac-status-strip-left">
                <span class="ac-status-dot" aria-hidden="true"></span>
                <span class="ac-status-text" data-role="login-status-text"></span>
              </div>
              <button type="button" class="ac-dismiss-btn" data-action="dismiss-status" aria-label="Fechar aviso">×</button>
            </div>

            <form data-role="login-local-form" novalidate>
              ${
                isDev
                  ? `
                <div class="ac-field-group">
                  <div class="ac-field-label-row">
                    <label for="ac-login-identifier" class="ac-field-label">E-mail ou Usuário (DEV)</label>
                    <span class="ac-field-hint">IDENTIFICADOR</span>
                  </div>
                  <div class="ac-input-wrap">
                    <svg class="ac-input-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
                      <circle cx="12" cy="7" r="4" />
                    </svg>
                    <input
                      id="ac-login-identifier"
                      type="text"
                      class="ac-text-input"
                      data-field="identifier"
                      autocomplete="username"
                      placeholder="ex.: admin@local ou seu.usuario"
                      required
                    />
                  </div>
                </div>

                <div class="ac-field-group">
                  <div class="ac-field-label-row">
                    <label for="ac-login-password" class="ac-field-label">Senha</label>
                    <span class="ac-field-hint">CRED. LOCAL</span>
                  </div>
                  <div class="ac-input-wrap">
                    <svg class="ac-input-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                      <rect x="3" y="11" width="18" height="11" rx="2" />
                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                    </svg>
                    <input
                      id="ac-login-password"
                      type="password"
                      class="ac-text-input ac-text-input--pass"
                      data-field="password"
                      autocomplete="current-password"
                      placeholder="Digite sua senha local"
                      required
                    />
                    <button type="button" class="ac-pass-toggle-btn" data-action="toggle-password" aria-label="Mostrar ou ocultar senha">
                      <svg data-role="eye-open" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                      <svg data-role="eye-closed" width="16" height="16" class="is-hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                        <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                      </svg>
                    </button>
                  </div>
                </div>

                <button type="submit" class="ac-primary-btn" data-role="login-local-submit">
                  <span data-role="login-submit-label">Acessar Sistema</span>
                  <span class="ac-primary-btn-dot" aria-hidden="true"></span>
                </button>

                <div class="ac-divider-row">
                  <span class="ac-divider-line"></span>
                  <span>ou</span>
                  <span class="ac-divider-line"></span>
                </div>
              `
                  : ''
              }

              <div class="ac-google-slot" data-role="google-btn-slot">
                <button type="button" class="ac-google-btn" disabled>
                  ${GOOGLE_G_ICON}
                  <span>${isDev ? 'Entrar com Google' : 'Continuar com Google Workspace'}</span>
                </button>
              </div>
              <p class="ac-sso-note" data-role="google-status-hint">
                ${
                  isDev
                    ? 'Autenticação corporativa via <strong>Google Auth</strong> (sessão de 8 horas)'
                    : 'Acesso corporativo único via <strong>Google Auth</strong> (sessão de 8 horas)'
                }
              </p>
            </form>

            ${
              isDev
                ? `
              <div class="ac-dev-drawer" data-role="login-dev-presets">
                <button type="button" class="ac-dev-drawer-toggle" data-action="toggle-dev-drawer" aria-expanded="false">
                  <span class="ac-dev-drawer-left">
                    <span class="ac-brand-mini-dot" aria-hidden="true"></span>
                    <span>Acesso Rápido DEV</span>
                  </span>
                  <span class="ac-dev-drawer-action" data-role="dev-drawer-label">Abrir</span>
                </button>

                <div class="ac-dev-drawer-panel" data-role="dev-drawer-panel" hidden>
                  <div class="ac-dev-select-row">
                    <select class="ac-dev-select" data-role="dev-user-select" aria-label="Selecionar usuário cadastrado para teste rápido">
                      <option value="">Carregando usuários...</option>
                    </select>
                    <button type="button" class="ac-dev-mini-btn" data-action="dev-select-login">Entrar</button>
                  </div>

                  <div class="ac-roles-grid" data-role="dev-quick-chips">
                    ${FALLBACK_DEV_PROFILES.map(
                      (p) =>
                        `<button type="button" class="ac-role-chip${p.span2 ? ' ac-role-chip--span2' : ''}" data-dev-login-email="${p.email}">${p.label}</button>`
                    ).join('')}
                  </div>
                </div>
              </div>
            `
                : ''
            }
          </div>

          <footer class="ac-card-footer">
            <span>AC ENGENHARIA LTDA</span>
            <span>REV.00 • RBAC</span>
          </footer>
        </section>
      </div>
    </main>
  `

  const statusStrip = screen.querySelector<HTMLDivElement>('[data-role="login-status-strip"]')!
  const statusText = screen.querySelector<HTMLSpanElement>('[data-role="login-status-text"]')!
  const dismissStatusBtn = screen.querySelector<HTMLButtonElement>('[data-action="dismiss-status"]')!
  const googleSlot = screen.querySelector<HTMLDivElement>('[data-role="google-btn-slot"]')!
  const googleHint = screen.querySelector<HTMLParagraphElement>('[data-role="google-status-hint"]')!
  const localForm = screen.querySelector<HTMLFormElement>('[data-role="login-local-form"]')
  const localSubmitBtn = screen.querySelector<HTMLButtonElement>('[data-role="login-local-submit"]')
  const localSubmitLabel = screen.querySelector<HTMLSpanElement>('[data-role="login-submit-label"]')
  const identifierInput = screen.querySelector<HTMLInputElement>('[data-field="identifier"]')
  const passwordInput = screen.querySelector<HTMLInputElement>('[data-field="password"]')
  const togglePassBtn = screen.querySelector<HTMLButtonElement>('[data-action="toggle-password"]')
  const eyeOpenIcon = screen.querySelector<SVGElement>('[data-role="eye-open"]')
  const eyeClosedIcon = screen.querySelector<SVGElement>('[data-role="eye-closed"]')
  const drawerToggleBtn = screen.querySelector<HTMLButtonElement>('[data-action="toggle-dev-drawer"]')
  const drawerLabel = screen.querySelector<HTMLSpanElement>('[data-role="dev-drawer-label"]')
  const drawerPanel = screen.querySelector<HTMLDivElement>('[data-role="dev-drawer-panel"]')
  const devUserSelect = screen.querySelector<HTMLSelectElement>('[data-role="dev-user-select"]')

  let googleInitialized = false
  let drawerOpen = false

  const setStatus = (msg: string | null, kind: 'notice' | 'error' = 'notice'): void => {
    if (!msg) {
      statusStrip.hidden = true
      statusText.textContent = ''
      statusStrip.classList.remove('ac-status-strip--error')
      return
    }
    statusStrip.hidden = false
    statusText.textContent = msg
    statusStrip.classList.toggle('ac-status-strip--error', kind === 'error')
  }

  const completeAuth = async (fallbackUser: AuthMeResponse['user']): Promise<void> => {
    const me = await fetchAuthMe({ suppressUnauthorizedEvent: true }).catch(() => ({
      user: fallbackUser,
      memberships: []
    }))
    await options.onAuthenticated(me)
  }

  const loadDevUsers = async (): Promise<void> => {
    if (!isDev || !devUserSelect) return
    try {
      const users: PlatformUser[] = await fetchDevQuickUsers()
      if (users.length === 0) {
        devUserSelect.innerHTML = '<option value="">Nenhum usuário ativo cadastrado</option>'
        return
      }
      devUserSelect.innerHTML = [
        '<option value="">Escolha um usuário cadastrado...</option>',
        ...users.map(
          (u) =>
            `<option value="${escapeHtml(u.email)}">${escapeHtml(u.name)} (${escapeHtml(u.role)}) — ${escapeHtml(u.email)}</option>`
        )
      ].join('')
    } catch {
      devUserSelect.innerHTML = [
        '<option value="">Escolha um perfil padrão...</option>',
        ...FALLBACK_DEV_PROFILES.map(
          (p) => `<option value="${p.email}">${p.label} — ${p.email}</option>`
        )
      ].join('')
    }
  }

  const initGoogleButton = async (): Promise<void> => {
    if (googleInitialized) return
    googleInitialized = true
    try {
      const cfg = await fetchAuthConfig()
      if (!cfg.googleClientId) {
        googleSlot.innerHTML = `
          <button
            type="button"
            class="ac-google-btn"
            disabled
            title="Configure GOOGLE_CLIENT_ID no backend/.env para ativar Google OAuth"
          >
            ${GOOGLE_G_ICON}
            <span>${isDev ? 'Entrar com Google (configure GOOGLE_CLIENT_ID)' : 'Continuar com Google Workspace'}</span>
          </button>
        `
        return
      }
      await loadGoogleGsiScript()
      window.google?.accounts?.id?.initialize({
        client_id: cfg.googleClientId,
        callback: (resp) => {
          if (!resp.credential) {
            setStatus('Google Auth não retornou credencial válida.', 'error')
            return
          }
          setStatus(null)
          void (async () => {
            try {
              const res = await loginWithGoogleToken(resp.credential!)
              await completeAuth(res.user)
            } catch (err) {
              setStatus(getErrorText(err), 'error')
            }
          })()
        }
      })
      googleSlot.innerHTML = ''
      window.google?.accounts?.id?.renderButton(googleSlot, {
        theme: 'outline',
        size: 'large',
        width: 364,
        text: 'signin_with',
        locale: 'pt-BR'
      })
      googleHint.innerHTML = `Autenticação corporativa via <strong>Google Auth</strong> (sessão de ${escapeHtml(cfg.sessionDuration)})`
    } catch {
      googleSlot.innerHTML = `
        <button type="button" class="ac-google-btn" disabled>
          ${GOOGLE_G_ICON}
          <span>Google Auth indisponível no momento</span>
        </button>
      `
    }
  }

  const runDevQuickLogin = async (email: string, triggerBtn: HTMLButtonElement): Promise<void> => {
    const prevText = triggerBtn.textContent
    triggerBtn.disabled = true
    triggerBtn.textContent = 'Entrando...'
    setStatus(null)
    try {
      const res = await loginDevAdmin(email)
      await completeAuth(res.user)
    } catch (err) {
      setStatus(getErrorText(err), 'error')
    } finally {
      triggerBtn.disabled = false
      triggerBtn.textContent = prevText
    }
  }

  const onLocalSubmit = (e: SubmitEvent): void => {
    e.preventDefault()
    if (!isDev || !identifierInput || !passwordInput || !localSubmitBtn) return
    const identifier = identifierInput.value.trim()
    const password = passwordInput.value
    if (!identifier || !password) {
      setStatus('Informe e-mail/usuário e senha para acessar.', 'error')
      return
    }

    localSubmitBtn.disabled = true
    if (localSubmitLabel) localSubmitLabel.textContent = 'Autenticando...'
    setStatus(null)

    void (async () => {
      try {
        const res = await loginLocalDev(identifier, password)
        passwordInput.value = ''
        await completeAuth(res.user)
      } catch (err) {
        setStatus(getErrorText(err), 'error')
      } finally {
        localSubmitBtn.disabled = false
        if (localSubmitLabel) localSubmitLabel.textContent = 'Acessar Sistema'
      }
    })()
  }

  const onTogglePassword = (): void => {
    if (!passwordInput) return
    const reveal = passwordInput.type === 'password'
    passwordInput.type = reveal ? 'text' : 'password'
    eyeOpenIcon?.classList.toggle('is-hidden', reveal)
    eyeClosedIcon?.classList.toggle('is-hidden', !reveal)
  }

  const onToggleDrawer = (): void => {
    if (!drawerPanel || !drawerToggleBtn || !drawerLabel) return
    drawerOpen = !drawerOpen
    drawerPanel.hidden = !drawerOpen
    drawerLabel.textContent = drawerOpen ? 'Fechar' : 'Abrir'
    drawerToggleBtn.setAttribute('aria-expanded', String(drawerOpen))
  }

  const onScreenClick = (e: MouseEvent): void => {
    const target = e.target instanceof HTMLElement ? e.target : null
    if (!target) return

    const selectBtn = target.closest<HTMLButtonElement>('[data-action="dev-select-login"]')
    if (selectBtn && devUserSelect) {
      const selectedEmail = devUserSelect.value.trim()
      if (!selectedEmail) {
        setStatus('Selecione um usuário cadastrado na lista para entrar.', 'error')
        return
      }
      void runDevQuickLogin(selectedEmail, selectBtn)
      return
    }

    const chip = target.closest<HTMLButtonElement>('[data-dev-login-email]')
    if (chip?.dataset.devLoginEmail) {
      void runDevQuickLogin(chip.dataset.devLoginEmail, chip)
    }
  }

  const onDismissStatus = (): void => setStatus(null)

  dismissStatusBtn.addEventListener('click', onDismissStatus)
  togglePassBtn?.addEventListener('click', onTogglePassword)
  drawerToggleBtn?.addEventListener('click', onToggleDrawer)
  localForm?.addEventListener('submit', onLocalSubmit)
  screen.addEventListener('click', onScreenClick)

  return {
    element: screen,
    show: (noticeMessage?: string | null) => {
      setStatus(noticeMessage ?? null, 'notice')
      screen.hidden = false
      void initGoogleButton()
      void loadDevUsers()
      if (isDev && identifierInput) {
        window.setTimeout(() => identifierInput.focus(), 40)
      }
    },
    hide: () => {
      setStatus(null)
      if (passwordInput) {
        passwordInput.value = ''
        passwordInput.type = 'password'
        eyeOpenIcon?.classList.remove('is-hidden')
        eyeClosedIcon?.classList.add('is-hidden')
      }
      if (drawerPanel && drawerToggleBtn && drawerLabel) {
        drawerOpen = false
        drawerPanel.hidden = true
        drawerLabel.textContent = 'Abrir'
        drawerToggleBtn.setAttribute('aria-expanded', 'false')
      }
      screen.hidden = true
    },
    dispose: () => {
      dismissStatusBtn.removeEventListener('click', onDismissStatus)
      togglePassBtn?.removeEventListener('click', onTogglePassword)
      drawerToggleBtn?.removeEventListener('click', onToggleDrawer)
      localForm?.removeEventListener('submit', onLocalSubmit)
      screen.removeEventListener('click', onScreenClick)
      screen.remove()
    }
  }
}
