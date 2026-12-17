import {
  AcDbDatabaseConverterManager,
  AcDbFileType,
  AcDbNativeDxfConverter
} from '@mlightcad/data-model'
import { AcDbLibreDwgConverter } from '@mlightcad/libredwg-converter'
import { getCadWorkerUrls } from './workerUrls'

let dwgConverterRegistered = false

/**
 * Registers the LibreDWG converter (worker-backed) with AcDbDatabaseConverterManager.
 * Must be invoked before AcApDocManager.createInstance().
 */
export function registerDwgConverter(parserWorkerUrl?: string): void {
  if (dwgConverterRegistered) {
    return
  }

  const workerUrl = parserWorkerUrl ?? getCadWorkerUrls().dwgParser
  const converter = new AcDbLibreDwgConverter({
    parserWorkerUrl: workerUrl,
    useWorker: true
  })

  AcDbDatabaseConverterManager.instance.register(AcDbFileType.DWG, converter)
  dwgConverterRegistered = true
}

/**
 * Ensures the built-in native DXF converter from `@mlightcad/data-model` is registered
 * for `AcDbFileType.DXF` without spawning extra Web Workers (`useWorker: false`).
 */
export function registerDxfConverter(): void {
  const manager = AcDbDatabaseConverterManager.instance
  if (!manager.get(AcDbFileType.DXF)) {
    manager.register(AcDbFileType.DXF, new AcDbNativeDxfConverter({ useWorker: false }))
  }
}

/**
 * Registers both DWG (LibreDWG worker) and native DXF converters in `AcDbDatabaseConverterManager`.
 * Must be invoked before `AcApDocManager.createInstance()`.
 */
export function registerCadConverters(parserWorkerUrl?: string): void {
  registerDwgConverter(parserWorkerUrl)
  registerDxfConverter()
}

export function isDwgConverterRegistered(): boolean {
  return dwgConverterRegistered
}

export function isDxfConverterRegistered(): boolean {
  return AcDbDatabaseConverterManager.instance.get(AcDbFileType.DXF) !== undefined
}
