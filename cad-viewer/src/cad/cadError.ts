import type { AcDbOpenDatabaseErrorCode } from '@mlightcad/data-model'
import type { SupportedFormat } from '../state/appState'

export type CadErrorCategory =
  | 'WORKER_UNAVAILABLE'
  | 'WASM_LOAD_FAILED'
  | 'UNSUPPORTED_VERSION'
  | 'CORRUPT_FILE'
  | 'WEBGL_CONTEXT_LOST'
  | 'UNKNOWN_ERROR'

export interface CadViewerErrorInit {
  category: CadErrorCategory
  title: string
  message: string
  guidance: string
  technicalDetail?: string
  originalCause?: unknown
}

export interface CadErrorContext {
  fileName?: string
  format?: SupportedFormat
  openErrorCode?: AcDbOpenDatabaseErrorCode
  openErrorMessage?: string
}

/**
 * Structured CAD error with user-facing Portuguese messaging, actionable guidance,
 * and preserved technical cause for `console.error` diagnostics.
 */
export class CadViewerError extends Error {
  readonly category: CadErrorCategory
  readonly title: string
  readonly guidance: string
  readonly technicalDetail?: string
  readonly originalCause?: unknown

  constructor(init: CadViewerErrorInit) {
    super(init.message)
    this.name = 'CadViewerError'
    this.category = init.category
    this.title = init.title
    this.guidance = init.guidance
    this.technicalDetail = init.technicalDetail
    this.originalCause = init.originalCause
  }
}

export function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim()
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim()
  }
  return ''
}

export function createCadError(
  category: CadErrorCategory,
  context: CadErrorContext = {},
  originalCause?: unknown
): CadViewerError {
  const fileLabel = context.fileName ? `"${context.fileName}"` : 'o arquivo selecionado'
  const rawDetail =
    context.openErrorMessage?.trim() ||
    extractErrorMessage(originalCause) ||
    undefined

  switch (category) {
    case 'WORKER_UNAVAILABLE':
      return new CadViewerError({
        category,
        title: 'Falha ao iniciar Web Workers',
        message: 'Os Web Workers do visualizador CAD não responderam ou foram interrompidos.',
        guidance: 'Recarregue a página ou verifique se os arquivos em assets/ estão disponíveis.',
        technicalDetail: rawDetail,
        originalCause
      })

    case 'WASM_LOAD_FAILED':
      return new CadViewerError({
        category,
        title: 'Falha ao carregar o motor WASM',
        message: 'Não foi possível carregar ou inicializar o módulo WebAssembly do decodificador DWG.',
        guidance: 'Verifique a conexão/servidor local para assets/libredwg-web.wasm e recarregue a página.',
        technicalDetail: rawDetail,
        originalCause
      })

    case 'UNSUPPORTED_VERSION':
      return new CadViewerError({
        category,
        title: 'Versão DWG/DXF não suportada',
        message: `A versão do arquivo ${fileLabel} não é suportada pelo conversor atual.`,
        guidance: 'Salve o desenho em formato AutoCAD 2013/2018 (.dwg) ou DXF ASCII e tente novamente.',
        technicalDetail: rawDetail,
        originalCause
      })

    case 'CORRUPT_FILE':
      return new CadViewerError({
        category,
        title: 'Arquivo corrompido ou inválido',
        message: `Não foi possível ler ${fileLabel}. O arquivo está vazio, corrompido ou não é um DWG/DXF válido.`,
        guidance: 'Confirme que o arquivo não foi renomeado manualmente e tente abrir outro desenho.',
        technicalDetail: rawDetail,
        originalCause
      })

    case 'WEBGL_CONTEXT_LOST':
      return new CadViewerError({
        category,
        title: 'Contexto gráfico WebGL perdido',
        message: 'O navegador perdeu o contexto WebGL usado para renderizar o desenho no canvas.',
        guidance: 'Aguarde a restauração automática ou recarregue a página para retomar a visualização.',
        technicalDetail: rawDetail,
        originalCause
      })

    case 'UNKNOWN_ERROR':
    default:
      return new CadViewerError({
        category: 'UNKNOWN_ERROR',
        title: 'Não foi possível abrir o desenho',
        message: `Ocorreu um erro inesperado ao processar ${fileLabel}.`,
        guidance: 'Tente outro arquivo .dwg/.dxf ou consulte o console do navegador para detalhes técnicos.',
        technicalDetail: rawDetail,
        originalCause
      })
  }
}

/**
 * Classifies any thrown value or SDK open-file error code into a `CadViewerError`
 * with friendly Portuguese messages and preserved diagnostic details.
 */
export function classifyCadError(
  error: unknown,
  context: CadErrorContext = {}
): CadViewerError {
  if (error instanceof CadViewerError) {
    return error
  }

  const combinedText = [
    context.openErrorMessage ?? '',
    extractErrorMessage(error)
  ]
    .join(' ')
    .toLowerCase()

  // 1. WebGL context loss
  if (
    combinedText.includes('webglcontextlost') ||
    combinedText.includes('context lost') ||
    combinedText.includes('webgl') && combinedText.includes('context')
  ) {
    return createCadError('WEBGL_CONTEXT_LOST', context, error)
  }

  // 2. WASM loading / instantiation / memory failures
  if (
    combinedText.includes('wasm') ||
    combinedText.includes('webassembly') ||
    combinedText.includes('libredwg-web.wasm') ||
    combinedText.includes('out of wasm memory')
  ) {
    return createCadError('WASM_LOAD_FAILED', context, error)
  }

  // 3. Worker unavailable / timeout / OOM
  if (
    context.openErrorCode === 'worker_error' ||
    context.openErrorCode === 'worker_timeout' ||
    context.openErrorCode === 'worker_oom' ||
    combinedText.includes('web worker') ||
    combinedText.includes('workers do mlightcad') ||
    combinedText.includes('postmessage') ||
    combinedText.includes('worker failed') ||
    combinedText.includes('worker timeout')
  ) {
    return createCadError('WORKER_UNAVAILABLE', context, error)
  }

  // 4. Unsupported DWG / DXF version
  if (
    combinedText.includes('unsupported version') ||
    combinedText.includes('version not supported') ||
    combinedText.includes('versão') && combinedText.includes('não suportada') ||
    combinedText.includes('unsupported dwg') ||
    combinedText.includes('unsupported dxf')
  ) {
    return createCadError('UNSUPPORTED_VERSION', context, error)
  }

  // 5. Corrupt, empty, truncated, or invalid CAD file
  if (
    context.openErrorCode === 'parse_failed' ||
    combinedText.includes('corrompido') ||
    combinedText.includes('assinatura binária') ||
    combinedText.includes('estrutura dxf') ||
    combinedText.includes('0 bytes') ||
    combinedText.includes('está vazio') ||
    combinedText.includes('corrupt') ||
    combinedText.includes('malformed') ||
    combinedText.includes('invalid dwg') ||
    combinedText.includes('invalid dxf') ||
    combinedText.includes('unexpected end') ||
    combinedText.includes('parse failed') ||
    combinedText.includes('failed to decode')
  ) {
    return createCadError('CORRUPT_FILE', context, error)
  }

  return createCadError('UNKNOWN_ERROR', context, error)
}
