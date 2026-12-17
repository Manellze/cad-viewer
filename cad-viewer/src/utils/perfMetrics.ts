/**
 * perfMetrics.ts — Medição leve de etapas (fetchMs, convertMs, parseMs, renderMs)
 * com saída exclusiva via `console.debug` em ambiente de desenvolvimento (`import.meta.env.DEV`).
 */

export type PerfMetricsPayload = Record<string, string | number | boolean | null | undefined>

export function logDevPerfMetrics(operation: string, metrics: PerfMetricsPayload): void {
  if (!import.meta.env.DEV) return
  const formatted: Record<string, string | number | boolean | null> = {}
  for (const [key, value] of Object.entries(metrics)) {
    if (value === undefined) continue
    formatted[key] = typeof value === 'number' && key.endsWith('Ms') ? Math.round(value) : value
  }
  console.debug(`[AC-CAD Perf] ${operation}`, formatted)
}
