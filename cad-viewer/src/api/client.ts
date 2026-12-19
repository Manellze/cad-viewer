const LEGACY_AUTH_TOKEN_STORAGE_KEY = 'ac-cad-viewer:auth-token'

// Limpa imediatamente qualquer JWT legado salvo anteriormente no localStorage (migração para Cookie HttpOnly)
try {
  window.localStorage.removeItem(LEGACY_AUTH_TOKEN_STORAGE_KEY)
} catch {
  // Ignore storage restrictions.
}

let hasActiveCookieSession = false

export type UnauthorizedListener = (message: string) => void

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  headers?: Record<string, string>
  skipAuth?: boolean
  suppressUnauthorizedEvent?: boolean
  signal?: AbortSignal
}

function resolveApiBaseUrl(): string {
  const fromEnv = import.meta.env.VITE_API_BASE_URL
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim().replace(/\/+$/, '')
  }
  // Usa mesma origem (/api/...) via proxy do Vite (funciona em localhost e na rede local LAN sem CORS)
  return ''
}

export const API_BASE_URL = resolveApiBaseUrl()

const unauthorizedListeners = new Set<UnauthorizedListener>()

export function onApiUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

export function getAuthToken(): string | null {
  return hasActiveCookieSession ? 'http-only-session' : null
}

export function setAuthToken(token: string | null): void {
  hasActiveCookieSession = Boolean(token && token.trim().length > 0)
  try {
    window.localStorage.removeItem(LEGACY_AUTH_TOKEN_STORAGE_KEY)
  } catch {
    // Ignore storage restrictions.
  }
}

function notifyUnauthorized(message: string): void {
  const hadToken = getAuthToken() !== null
  setAuthToken(null)
  if (!hadToken) {
    return
  }
  for (const listener of unauthorizedListeners) {
    listener(message)
  }
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  let code = `HTTP_${response.status}`
  let message =
    response.status === 401
      ? 'Sessão expirada ou não autenticada. Faça login novamente.'
      : response.status === 403
        ? 'Você não possui permissão para esta operação.'
        : response.status === 404
          ? 'Recurso não encontrado na API.'
          : `Falha na comunicação com a API (HTTP ${response.status}).`
  let details: unknown

  try {
    const contentType = response.headers.get('content-type') ?? ''
    if (contentType.includes('application/json')) {
      const payload = (await response.json()) as {
        error?: string
        message?: string
        details?: unknown
      }
      if (typeof payload.error === 'string' && payload.error.trim()) {
        code = payload.error.trim()
      }
      if (typeof payload.message === 'string' && payload.message.trim()) {
        message = payload.message.trim()
      }
      details = payload.details
    }
  } catch {
    // Keep fallback Portuguese error message.
  }

  return new ApiError(response.status, code, message, details)
}

function buildHeaders(options: RequestOptions, isJsonBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'AC-Gestao-Projetos',
    ...(options.headers ?? {})
  }
  if (isJsonBody) {
    headers['Content-Type'] = 'application/json'
  }
  return headers
}

export async function apiRequestJson<T>(
  path: string,
  options: RequestOptions = {}
): Promise<T> {
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`
  const hasJsonBody = options.body !== undefined && !(options.body instanceof FormData)

  let response: Response
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: buildHeaders(options, hasJsonBody),
      body: hasJsonBody
        ? JSON.stringify(options.body)
        : options.body instanceof FormData
          ? options.body
          : undefined,
      credentials: 'include',
      signal: options.signal
    })
  } catch {
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      `Não foi possível conectar à API (${API_BASE_URL}). Verifique se o backend está ativo.`
    )
  }

  if (!response.ok) {
    const apiError = await parseErrorResponse(response)
    if (response.status === 401 && !options.skipAuth) {
      if (options.suppressUnauthorizedEvent) {
        setAuthToken(null)
      } else {
        notifyUnauthorized(apiError.message)
      }
    }
    throw apiError
  }

  return (await response.json()) as T
}

export interface BlobRequestOptions extends RequestOptions {
  timeoutMs?: number
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void
}

export async function apiRequestBlob(
  path: string,
  options: BlobRequestOptions = {}
): Promise<{ blob: Blob; response: Response }> {
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`
  const timeoutMs = options.timeoutMs ?? 30_000

  const controller = new AbortController()
  let timedOut = false
  let timerId: number | null = null

  const armTimeout = (): void => {
    if (timerId !== null) window.clearTimeout(timerId)
    if (timeoutMs > 0) {
      timerId = window.setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    }
  }
  const clearTimer = (): void => {
    if (timerId !== null) {
      window.clearTimeout(timerId)
      timerId = null
    }
  }
  const onExternalAbort = (): void => controller.abort()
  if (options.signal) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', onExternalAbort, { once: true })
  }

  armTimeout()
  let response: Response
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: buildHeaders(options, false),
      credentials: 'include',
      signal: controller.signal
    })
  } catch (err) {
    clearTimer()
    options.signal?.removeEventListener('abort', onExternalAbort)
    if (timedOut) {
      throw new ApiError(
        408,
        'DOWNLOAD_TIMEOUT',
        `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido ao conectar/baixar o arquivo do servidor. Verifique sua conexão.`
      )
    }
    const detail = err instanceof Error && err.message ? ` (${err.message})` : ''
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      `Não foi possível baixar o arquivo da API${detail}.`
    )
  }

  if (!response.ok) {
    clearTimer()
    options.signal?.removeEventListener('abort', onExternalAbort)
    const apiError = await parseErrorResponse(response)
    if (response.status === 401 && !options.skipAuth) {
      if (options.suppressUnauthorizedEvent) {
        setAuthToken(null)
      } else {
        notifyUnauthorized(apiError.message)
      }
    }
    throw apiError
  }

  try {
    const contentLengthHeader = response.headers.get('content-length')
    const totalBytes =
      contentLengthHeader && Number.isFinite(Number(contentLengthHeader)) && Number(contentLengthHeader) > 0
        ? Number(contentLengthHeader)
        : null

    if (options.onProgress && response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      const chunks: BlobPart[] = []
      let loaded = 0
      while (true) {
        armTimeout()
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          chunks.push(value)
          loaded += value.byteLength
          options.onProgress(loaded, totalBytes)
        }
      }
      clearTimer()
      const contentType = response.headers.get('content-type') || 'application/octet-stream'
      const blob = new Blob(chunks, { type: contentType })
      return { blob, response }
    }

    armTimeout()
    const blob = await response.blob()
    clearTimer()
    options.onProgress?.(blob.size, totalBytes ?? blob.size)
    return { blob, response }
  } catch (err) {
    clearTimer()
    if (timedOut) {
      throw new ApiError(
        408,
        'DOWNLOAD_TIMEOUT',
        `Tempo limite (${Math.round(timeoutMs / 1000)}s) excedido durante o download do arquivo. Tente novamente em uma conexão mais estável.`
      )
    }
    throw new ApiError(
      0,
      'DOWNLOAD_ERROR',
      err instanceof Error
        ? `Falha ao ler os dados do arquivo baixado: ${err.message}`
        : 'Falha ao ler os dados do arquivo baixado.'
    )
  } finally {
    clearTimer()
    options.signal?.removeEventListener('abort', onExternalAbort)
  }
}
