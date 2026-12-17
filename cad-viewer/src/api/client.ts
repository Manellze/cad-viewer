const AUTH_TOKEN_STORAGE_KEY = 'ac-cad-viewer:auth-token'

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
  try {
    const token = window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY)
    return token && token.trim().length > 0 ? token.trim() : null
  } catch {
    return null
  }
}

export function setAuthToken(token: string | null): void {
  try {
    if (token && token.trim().length > 0) {
      window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token.trim())
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY)
    }
  } catch {
    // Ignore storage quota/privacy restrictions.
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
    ...(options.headers ?? {})
  }
  if (isJsonBody) {
    headers['Content-Type'] = 'application/json'
  }
  if (!options.skipAuth) {
    const token = getAuthToken()
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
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

export async function apiRequestBlob(
  path: string,
  options: RequestOptions = {}
): Promise<{ blob: Blob; response: Response }> {
  const url = path.startsWith('http') ? path : `${API_BASE_URL}${path}`

  let response: Response
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: buildHeaders(options, false),
      credentials: 'include',
      signal: options.signal
    })
  } catch {
    throw new ApiError(
      0,
      'NETWORK_ERROR',
      `Não foi possível baixar o arquivo da API (${API_BASE_URL}).`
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

  const blob = await response.blob()
  return { blob, response }
}
