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
        <div class="qr-modal__code" data-role="qr-svg-host" aria-label="QR Code da revisão"></div>
        <div class="qr-modal__url-row">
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
  const svgHostEl = backdrop.querySelector<HTMLDivElement>('[data-role="qr-svg-host"]')!
  const urlEl = backdrop.querySelector<HTMLElement>('[data-role="qr-url"]')!
  const statusCardEl = backdrop.querySelector<HTMLDivElement>('[data-role="qr-status-card"]')!
  const closeBtn = backdrop.querySelector<HTMLButtonElement>('[data-action="qr-close"]')!
  const recheckBtn = backdrop.querySelector<HTMLButtonElement>('[data-action="qr-recheck"]')!

  let activeContext: ActiveRevisionContext | null = null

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
  backdrop.addEventListener('click', handleBackdropClick)

  return {
    open,
    close,
    isOpen: () => !backdrop.hidden,
    dispose: () => {
      closeBtn.removeEventListener('click', close)
      recheckBtn.removeEventListener('click', onRecheckClick)
      backdrop.removeEventListener('click', handleBackdropClick)
      backdrop.remove()
    }
  }
}
