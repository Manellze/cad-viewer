import type { AcApWebworkerFiles } from '@mlightcad/cad-simple-viewer'

export const LIBREDWG_WORKER_RELATIVE_PATH = './assets/libredwg-parser-worker.js'
export const LIBREDWG_WASM_RELATIVE_PATH = './assets/libredwg-web.wasm'
export const MTEXT_WORKER_RELATIVE_PATH = './assets/mtext-renderer-worker.js'

export interface ResolvedCadWorkerUrls {
  dwgParser: string
  mtextRender: string
  libreDwgWasm: string
}

/**
 * Resolves a static asset path relative to the current document base URI.
 * Compatible with both `vite dev` and `vite build` with `base: './'`,
 * including nested deployment subpaths.
 */
export function resolveRelativeAssetUrl(relativePath: string): string {
  const baseUri =
    typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : typeof window !== 'undefined'
        ? window.location.href
        : 'http://localhost/'

  return new URL(relativePath, baseUri).href
}

export function getCadWorkerUrls(): ResolvedCadWorkerUrls {
  return {
    dwgParser: resolveRelativeAssetUrl(LIBREDWG_WORKER_RELATIVE_PATH),
    mtextRender: resolveRelativeAssetUrl(MTEXT_WORKER_RELATIVE_PATH),
    libreDwgWasm: resolveRelativeAssetUrl(LIBREDWG_WASM_RELATIVE_PATH)
  }
}

export function getWebworkerFileUrls(): AcApWebworkerFiles {
  const urls = getCadWorkerUrls()
  return {
    dwgParser: urls.dwgParser,
    mtextRender: urls.mtextRender
  }
}
