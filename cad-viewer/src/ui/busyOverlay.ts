export type BusyStage = 'init-wasm' | 'read-file' | 'parse-convert' | 'render' | 'complete'

export interface BusyFileMeta {
  name: string
  sizeBytes: number
}

export interface BusyProgressUpdate {
  stage: BusyStage
  message: string
  percentage: number | null
  subStage?: string
}

export interface BusyOverlayController {
  element: HTMLElement
  show: (file: BusyFileMeta, initialProgress?: BusyProgressUpdate) => void
  update: (progress: BusyProgressUpdate) => void
  hide: () => void
  isVisible: () => boolean
  dispose: () => void
}

const STEP_ORDER: Record<BusyStage, number> = {
  'init-wasm': 0,
  'read-file': 1,
  'parse-convert': 1,
  render: 2,
  complete: 3
}

function formatSizeInMb(sizeBytes: number): string {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return '0.00 MB'
  }
  const megabytes = sizeBytes / (1024 * 1024)
  return `${megabytes.toFixed(2)} MB`
}

function formatElapsedSeconds(elapsedMs: number): string {
  const seconds = Math.max(0, elapsedMs) / 1000
  if (seconds < 60) {
    return `${seconds.toFixed(1)}s`
  }
  const minutes = Math.floor(seconds / 60)
  const remainder = (seconds % 60).toFixed(1).padStart(4, '0')
  return `${minutes}m ${remainder}s`
}

/**
 * Non-blocking busy & progress overlay anchored inside the CAD viewport.
 * Displays real loading stages (WASM/Workers, DWG parsing/conversion, rendering),
 * file metadata (name + size in MB), visual progress bar, and an asynchronous elapsed timer.
 */
export function createBusyOverlay(): BusyOverlayController {
  const overlay = document.createElement('div')
  overlay.className = 'busy-overlay cad-loader-overlay'
  overlay.dataset.role = 'busy-overlay'
  overlay.setAttribute('role', 'status')
  overlay.setAttribute('aria-live', 'polite')
  overlay.setAttribute('aria-busy', 'false')
  overlay.setAttribute('aria-hidden', 'true')

  overlay.innerHTML = `
    <div class="busy-card loader-card">
      <span class="corner-tick corner-tick--tl"></span>
      <span class="corner-tick corner-tick--tr"></span>
      <span class="corner-tick corner-tick--bl"></span>
      <span class="corner-tick corner-tick--br"></span>

      <div class="loader-blueprint-art" aria-hidden="true">
        <svg viewBox="0 0 400 112" width="100%" height="100%" fill="none">
          <line x1="28" y1="22" x2="372" y2="22" stroke="rgba(255,255,255,0.22)" stroke-dasharray="5 4" />
          <line x1="28" y1="90" x2="372" y2="90" stroke="rgba(255,255,255,0.22)" stroke-dasharray="5 4" />
          <line x1="65" y1="10" x2="65" y2="102" stroke="rgba(255,255,255,0.22)" stroke-dasharray="5 4" />
          <line x1="335" y1="10" x2="335" y2="102" stroke="rgba(255,255,255,0.22)" stroke-dasharray="5 4" />

          <rect class="bp-anim-stroke" x="65" y="22" width="270" height="68" stroke="#ffffff" stroke-width="1.8" />
          <line class="bp-anim-stroke" x1="165" y1="22" x2="165" y2="90" stroke="#ffffff" stroke-width="1.4" />
          <line class="bp-anim-stroke" x1="255" y1="22" x2="255" y2="90" stroke="#ffffff" stroke-width="1.4" />

          <polyline class="bp-anim-stroke" points="95,56 210,56 210,38 305,38" stroke="#facc15" stroke-width="2" />
          <circle cx="95" cy="56" r="3.5" fill="#facc15" />
          <circle cx="210" cy="56" r="3.5" fill="#facc15" />
          <circle cx="305" cy="38" r="3.5" fill="#facc15" />

          <g class="bp-scan-line">
            <line x1="18" y1="8" x2="18" y2="104" stroke="#facc15" stroke-width="1.6" />
            <rect x="8" y="8" width="10" height="96" fill="rgba(250, 204, 21, 0.12)" />
          </g>
        </svg>
      </div>

      <div class="loader-header-row">
        <div class="busy-card__heading">
          <p class="busy-card__stage loader-title">
            <span class="btn-dot" aria-hidden="true"></span>
            <span data-role="busy-stage">Preparando carregamento...</span>
          </p>
          <p class="busy-card__file loader-file-meta" data-role="busy-file">—</p>
        </div>
        <span class="busy-card__timer loader-timer-pill" data-role="busy-timer">0.0s</span>
      </div>

      <div class="busy-progress loader-progress-row">
        <div class="busy-progress__track loader-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" data-role="busy-progressbar">
          <div class="busy-progress__fill loader-fill busy-progress__fill--indeterminate" data-role="busy-fill"></div>
        </div>
        <span class="busy-progress__pct loader-pct" data-role="busy-pct">...</span>
      </div>

      <ol class="busy-steps loader-steps-row" aria-label="Etapas do carregamento">
        <li class="busy-step loader-step" data-step="0">
          <span class="busy-step__dot loader-step-dot" aria-hidden="true"></span>
          <span>Motor WASM</span>
        </li>
        <li class="busy-step loader-step" data-step="1">
          <span class="busy-step__dot loader-step-dot" aria-hidden="true"></span>
          <span>Conversão CAD</span>
        </li>
        <li class="busy-step loader-step" data-step="2">
          <span class="busy-step__dot loader-step-dot" aria-hidden="true"></span>
          <span>Renderização</span>
        </li>
      </ol>
    </div>
  `

  const stageEl = overlay.querySelector<HTMLSpanElement>('[data-role="busy-stage"]')!
  const fileEl = overlay.querySelector<HTMLParagraphElement>('[data-role="busy-file"]')!
  const timerEl = overlay.querySelector<HTMLSpanElement>('[data-role="busy-timer"]')!
  const progressbarEl = overlay.querySelector<HTMLDivElement>('[data-role="busy-progressbar"]')!
  const fillEl = overlay.querySelector<HTMLDivElement>('[data-role="busy-fill"]')!
  const pctEl = overlay.querySelector<HTMLSpanElement>('[data-role="busy-pct"]')!
  const stepItems = Array.from(overlay.querySelectorAll<HTMLLIElement>('.busy-step'))

  let visible = false
  let startedAt = 0
  let timerId: number | null = null

  const stopTimer = (): void => {
    if (timerId !== null) {
      window.clearInterval(timerId)
      timerId = null
    }
  }

  const updateElapsed = (): void => {
    timerEl.textContent = formatElapsedSeconds(performance.now() - startedAt)
  }

  const applySteps = (stage: BusyStage): void => {
    const activeIndex = STEP_ORDER[stage]
    for (let i = 0; i < stepItems.length; i += 1) {
      const item = stepItems[i]
      item.classList.toggle('busy-step--done', i < activeIndex)
      item.classList.toggle('busy-step--active', i === activeIndex)
    }
  }

  const update = (progress: BusyProgressUpdate): void => {
    stageEl.textContent = progress.message
    applySteps(progress.stage)

    if (progress.percentage !== null && Number.isFinite(progress.percentage)) {
      const clamped = Math.max(0, Math.min(100, Math.round(progress.percentage)))
      fillEl.classList.remove('busy-progress__fill--indeterminate')
      fillEl.style.width = `${clamped}%`
      pctEl.textContent = `${clamped}%`
      progressbarEl.setAttribute('aria-valuenow', String(clamped))
    } else {
      fillEl.classList.add('busy-progress__fill--indeterminate')
      fillEl.style.width = ''
      pctEl.textContent = '...'
      progressbarEl.removeAttribute('aria-valuenow')
    }
  }

  const show = (file: BusyFileMeta, initialProgress?: BusyProgressUpdate): void => {
    stopTimer()
    startedAt = performance.now()
    visible = true

    const metaLabel = `${file.name} · ${formatSizeInMb(file.sizeBytes)}`
    fileEl.textContent = metaLabel
    fileEl.title = metaLabel
    timerEl.textContent = '0.0s'

    update(
      initialProgress ?? {
        stage: 'init-wasm',
        message: 'Carregando motor WASM...',
        percentage: null
      }
    )

    overlay.classList.add('busy-overlay--visible')
    overlay.setAttribute('aria-busy', 'true')
    overlay.setAttribute('aria-hidden', 'false')

    timerId = window.setInterval(updateElapsed, 100)
  }

  const hide = (): void => {
    stopTimer()
    if (!visible) {
      return
    }
    visible = false
    overlay.classList.remove('busy-overlay--visible')
    overlay.setAttribute('aria-busy', 'false')
    overlay.setAttribute('aria-hidden', 'true')
  }

  const isVisible = (): boolean => visible

  const dispose = (): void => {
    hide()
    overlay.remove()
  }

  return {
    element: overlay,
    show,
    update,
    hide,
    isVisible,
    dispose
  }
}
