import QRCode from 'qrcode'
import { ApiError } from '../api/client'
import {
  buildQrVerifyUrl,
  checkQrToken,
  type ActiveRevisionContext,
  type QrCheckResponse
} from '../api/revisionsApi'

export interface QrModalOptions {
  onResult?: (context: ActiveRevisionContext, result: QrCheckResponse) => void
}

export interface QrModalController {
  open: (context: ActiveRevisionContext) => Promise<void>
  openQuickLookup: (obraCode?: string | null) => void
  close: () => void
  isOpen: () => boolean
  dispose: () => void
}

/**
 * Lightweight modal displaying the visual SVG QR Code for a CAD revision
 * and live verification status from `GET /api/qr/:token`.
 */
export function createQrModal(
  mountTarget: HTMLElement,
  options: QrModalOptions = {}
): QrModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'qr-modal-backdrop'
  backdrop.dataset.role = 'qr-modal'
  backdrop.hidden = true

  backdrop.innerHTML = `
    <div class="qr-modal" role="dialog" aria-modal="true" aria-labelledby="qr-modal-title">
      <div class="qr-modal__header">
        <div>
          <h2 id="qr-modal-title" class="qr-modal__title">QR Code e Vigência</h2>
          <p class="qr-modal__subtitle" data-role="qr-modal-subtitle">—</p>
        </div>
        <button type="button" class="icon-btn" data-action="qr-close" aria-label="Fechar modal de QR Code">
          ×
        </button>
      </div>

      <div class="qr-modal__body">
        <form class="qr-lookup-form" data-role="qr-lookup-form" hidden novalidate>
          <label class="qr-lookup-form__label" for="qr-lookup-input">
            Código ou link do QR Code da prancha
          </label>
          <div class="qr-lookup-form__row">
            <input
              id="qr-lookup-input"
              type="text"
              class="qr-lookup-form__input"
              data-role="qr-lookup-input"
              placeholder="Cole o token ou URL do QR para validar vigência..."
              autocomplete="off"
            />
            <button type="submit" class="btn-primary-tech qr-lookup-form__btn" data-role="qr-lookup-submit">
              <span class="btn-dot" aria-hidden="true"></span>
              <span>Validar</span>
            </button>
          </div>
        </form>
        <div class="qr-modal__code" data-role="qr-svg-host" aria-label="QR Code da revisão"></div>
        <div class="qr-modal__url-row" data-role="qr-url-row">
          <code class="qr-modal__url" data-role="qr-url">—</code>
          <button type="button" class="layers-dock__btn" data-action="qr-recheck">
            Consultar vigência
          </button>
        </div>
        <div class="qr-modal__status-card" data-role="qr-status-card">
          <p class="panel-placeholder">Consultando status da revisão no servidor...</p>
        </div>
      </div>
    </div>
  `

  mountTarget.appendChild(backdrop)

  const subtitleEl = backdrop.querySelector<HTMLParagraphElement>('[data-role="qr-modal-subtitle"]')!
  const lookupFormEl = backdrop.querySelector<HTMLFormElement>('[data-role="qr-lookup-form"]')!
  const lookupInputEl = backdrop.querySelector<HTMLInputElement>('[data-role="qr-lookup-input"]')!
  const lookupSubmitBtn = backdrop.querySelector<HTMLButtonElement>('[data-role="qr-lookup-submit"]')!
  const svgHostEl = backdrop.querySelector<HTMLDivElement>('[data-role="qr-svg-host"]')!
  const urlRowEl = backdrop.querySelector<HTMLDivElement>('[data-role="qr-url-row"]')!
  const urlEl = backdrop.querySelector<HTMLElement>('[data-role="qr-url"]')!
  const statusCardEl = backdrop.querySelector<HTMLDivElement>('[data-role="qr-status-card"]')!
  const closeBtn = backdrop.querySelector<HTMLButtonElement>('[data-action="qr-close"]')!
  const recheckBtn = backdrop.querySelector<HTMLButtonElement>('[data-action="qr-recheck"]')!

  let activeContext: ActiveRevisionContext | null = null

  const extractQrToken = (raw: string): string => {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    const qrPathMatch = trimmed.match(/\/(?:api\/)?qr\/([^/?#]+)/i)
    if (qrPathMatch?.[1]) {
      try {
        return decodeURIComponent(qrPathMatch[1]).trim()
      } catch {
        return qrPathMatch[1].trim()
      }
    }
    return trimmed
  }

  const escapeHtml = (value: string): string =>
    value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')

  const renderQrResult = (result: QrCheckResponse): void => {
    const toneClass = result.isCurrent
      ? 'qr-status--valid'
      : result.isObsolete
        ? 'qr-status--obsolete'
        : 'qr-status--other'

    const currentRevText = result.currentRevision?.revLabel
      ? `${result.currentRevision.revLabel} (${result.currentRevision.status ?? '—'})`
      : 'Nenhuma revisão vigente'

    statusCardEl.className = `qr-modal__status-card ${toneClass}`
    statusCardEl.innerHTML = `
      <div class="qr-status__header">
        <span class="qr-status__badge" data-role="qr-result-status">${escapeHtml(result.status)}</span>
        <span class="qr-status__rev">${escapeHtml(result.checkedRevision?.revLabel ?? '—')}</span>
      </div>
      <p class="qr-status__message" data-role="qr-result-message">${escapeHtml(result.message ?? '')}</p>
      <div class="qr-status__meta">
        <span>Revisão vigente atual: <strong data-role="qr-current-rev">${escapeHtml(currentRevText)}</strong></span>
      </div>
    `
  }

  const runLiveCheck = async (): Promise<void> => {
    if (!activeContext) return
    recheckBtn.disabled = true
    statusCardEl.className = 'qr-modal__status-card'
    statusCardEl.innerHTML = `<p class="panel-placeholder">Consultando GET /api/qr/${escapeHtml(activeContext.qrToken)}...</p>`
    try {
      const result = await checkQrToken(activeContext.qrToken)
      renderQrResult(result)
      options.onResult?.(activeContext, result)
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : 'Não foi possível consultar a vigência do QR Code.'
      statusCardEl.className = 'qr-modal__status-card qr-status--obsolete'
      statusCardEl.innerHTML = `<p class="qr-status__message">${escapeHtml(msg)}</p>`
    } finally {
      recheckBtn.disabled = false
    }
  }

  const open = async (context: ActiveRevisionContext): Promise<void> => {
    activeContext = context
    lookupFormEl.hidden = true
    svgHostEl.hidden = false
    urlRowEl.hidden = false
    const verifyUrl = buildQrVerifyUrl(context.qrToken)
    subtitleEl.textContent = `${context.obraCode} · ${context.documentCode} · ${context.revLabel}`
    urlEl.textContent = verifyUrl
    backdrop.hidden = false

    try {
      const svgMarkup = await QRCode.toString(verifyUrl, {
        type: 'svg',
        width: 184,
        margin: 1,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      })
      svgHostEl.innerHTML = svgMarkup
    } catch {
      svgHostEl.innerHTML = '<p class="panel-placeholder">Não foi possível renderizar o QR Code.</p>'
    }

    await runLiveCheck()
  }

  const openQuickLookup = (obraCode?: string | null): void => {
    activeContext = null
    lookupFormEl.hidden = false
    svgHostEl.hidden = true
    urlRowEl.hidden = true
    lookupInputEl.value = ''
    subtitleEl.textContent = obraCode
      ? `${obraCode} · Validação rápida de vigência em campo`
      : 'Validação rápida de vigência de prancha em campo'
    statusCardEl.className = 'qr-modal__status-card'
    statusCardEl.innerHTML =
      '<p class="panel-placeholder">Informe o token ou cole o link lido no QR Code da prancha impressa para verificar se a revisão está <strong>VIGENTE</strong> ou <strong>OBSOLETA</strong>.</p>'
    backdrop.hidden = false
    window.setTimeout(() => lookupInputEl.focus(), 60)
  }

  const handleLookupSubmit = (event: Event): void => {
    event.preventDefault()
    const token = extractQrToken(lookupInputEl.value)
    if (!token) {
      statusCardEl.className = 'qr-modal__status-card qr-status--other'
      statusCardEl.innerHTML =
        '<p class="qr-status__message">Digite ou cole um token/URL de QR Code para consultar a vigência.</p>'
      return
    }
    void (async () => {
      lookupSubmitBtn.disabled = true
      statusCardEl.className = 'qr-modal__status-card'
      statusCardEl.innerHTML = `<p class="panel-placeholder">Consultando vigência do código ${escapeHtml(token)}...</p>`
      try {
        const result = await checkQrToken(token)
        renderQrResult(result)
      } catch (err) {
        const msg =
          err instanceof ApiError
            ? err.message
            : 'QR Code não encontrado ou indisponível no servidor.'
        statusCardEl.className = 'qr-modal__status-card qr-status--obsolete'
        statusCardEl.innerHTML = `<p class="qr-status__message">${escapeHtml(msg)}</p>`
      } finally {
        lookupSubmitBtn.disabled = false
      }
    })()
  }

  const close = (): void => {
    backdrop.hidden = true
    activeContext = null
  }

  const handleBackdropClick = (event: MouseEvent): void => {
    if (event.target === backdrop) {
      close()
    }
  }

  const onRecheckClick = (): void => {
    void runLiveCheck()
  }

  closeBtn.addEventListener('click', close)
  recheckBtn.addEventListener('click', onRecheckClick)
  lookupFormEl.addEventListener('submit', handleLookupSubmit)
  backdrop.addEventListener('click', handleBackdropClick)

  return {
    open,
    openQuickLookup,
    close,
    isOpen: () => !backdrop.hidden,
    dispose: () => {
      closeBtn.removeEventListener('click', close)
      recheckBtn.removeEventListener('click', onRecheckClick)
      lookupFormEl.removeEventListener('submit', handleLookupSubmit)
      backdrop.removeEventListener('click', handleBackdropClick)
      backdrop.remove()
    }
  }
}
