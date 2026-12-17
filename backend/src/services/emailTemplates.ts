/**
 * emailTemplates.ts — Templates HTML responsivos e compatíveis com Gmail/Outlook/Apple Mail
 * na identidade oficial AC Engenharia (Azul Institucional #091d3d / #1d63c8 + Branco + Amarelo #facc15).
 */

export type EmailAccentTone = 'yellow' | 'green' | 'red' | 'blue'

export interface BrandedEmailRow {
  label: string
  value: string
}

export interface BrandedEmailOptions {
  kicker: string
  badgeText: string
  badgeTone: EmailAccentTone
  greeting: string
  introHtml: string
  rows?: BrandedEmailRow[]
  callout?: {
    label: string
    body: string
    tone?: EmailAccentTone
  }
  primaryAction?: {
    label: string
    url: string
  }
  secondaryAction?: {
    label: string
    url: string
  }
  footerNote?: string
}

export function escapeEmailHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const BADGE_PALETTE: Record<EmailAccentTone, { bg: string; border: string; text: string }> = {
  yellow: { bg: '#fef9c3', border: '#facc15', text: '#854d0e' },
  green: { bg: '#dcfce7', border: '#4ade80', text: '#166534' },
  red: { bg: '#fee2e2', border: '#f87171', text: '#991b1b' },
  blue: { bg: '#dbeafe', border: '#60a5fa', text: '#1e40af' }
}

const CALLOUT_PALETTE: Record<EmailAccentTone, { bg: string; border: string; label: string }> = {
  yellow: { bg: '#fffbeb', border: '#f59e0b', label: '#92400e' },
  green: { bg: '#f0fdf4', border: '#22c55e', label: '#166534' },
  red: { bg: '#fef2f2', border: '#ef4444', label: '#991b1b' },
  blue: { bg: '#eff6ff', border: '#1d63c8', label: '#1e3a8a' }
}

export function renderBrandedEmailHtml(opts: BrandedEmailOptions): string {
  const badge = BADGE_PALETTE[opts.badgeTone]
  const rows = (opts.rows ?? []).filter((r) => r.value.trim().length > 0)

  const rowsHtml =
    rows.length > 0
      ? `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;border-left:4px solid #1d63c8;border-radius:6px;">
        ${rows
          .map(
            (r, idx) => `
          <tr>
            <td style="padding:9px 14px;font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.04em;width:36%;vertical-align:top;${idx < rows.length - 1 ? 'border-bottom:1px solid #e2e8f0;' : ''}">
              ${escapeEmailHtml(r.label)}
            </td>
            <td style="padding:9px 14px;font-size:13px;font-weight:600;color:#0f172a;vertical-align:top;${idx < rows.length - 1 ? 'border-bottom:1px solid #e2e8f0;' : ''}">
              ${escapeEmailHtml(r.value)}
            </td>
          </tr>
        `
          )
          .join('')}
      </table>
    `
      : ''

  const calloutHtml = opts.callout
    ? (() => {
        const pal = CALLOUT_PALETTE[opts.callout.tone ?? 'yellow']
        return `
          <div style="margin:16px 0;padding:13px 15px;background:${pal.bg};border:1px solid ${pal.border};border-left:4px solid ${pal.border};border-radius:6px;">
            <div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${pal.label};margin-bottom:6px;">
              ${escapeEmailHtml(opts.callout.label)}
            </div>
            <div style="font-size:13.5px;line-height:1.55;color:#0f172a;white-space:pre-line;">
              ${escapeEmailHtml(opts.callout.body)}
            </div>
          </div>
        `
      })()
    : ''

  const buttonsHtml =
    opts.primaryAction || opts.secondaryAction
      ? `
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 12px;">
        <tr>
          ${
            opts.primaryAction
              ? `
            <td style="padding-right:10px;">
              <a href="${escapeEmailHtml(opts.primaryAction.url)}" target="_blank" rel="noopener noreferrer"
                 style="display:inline-block;padding:12px 20px;background:#1d63c8;color:#ffffff;text-decoration:none;font-size:13.5px;font-weight:700;border-radius:6px;border-bottom:3px solid #facc15;">
                ${escapeEmailHtml(opts.primaryAction.label)}
              </a>
            </td>
          `
              : ''
          }
          ${
            opts.secondaryAction
              ? `
            <td>
              <a href="${escapeEmailHtml(opts.secondaryAction.url)}" target="_blank" rel="noopener noreferrer"
                 style="display:inline-block;padding:11px 16px;background:#f1f5f9;color:#0f172a;text-decoration:none;font-size:13px;font-weight:600;border-radius:6px;border:1px solid #cbd5e1;">
                ${escapeEmailHtml(opts.secondaryAction.label)}
              </a>
            </td>
          `
              : ''
          }
        </tr>
      </table>
      ${
        opts.primaryAction
          ? `<p style="margin:6px 0 0;font-size:11.5px;color:#64748b;word-break:break-all;">Link direto: <a href="${escapeEmailHtml(opts.primaryAction.url)}" style="color:#1d63c8;text-decoration:underline;">${escapeEmailHtml(opts.primaryAction.url)}</a></p>`
          : ''
      }
    `
      : ''

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body style="margin:0;padding:0;background:#e2e8f0;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e2e8f0;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #cbd5e1;box-shadow:0 8px 24px rgba(9,23,44,0.12);">
          <!-- Filete superior amarelo técnico -->
          <tr>
            <td style="height:4px;background:#facc15;font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Cabeçalho Blueprint Azul Dark -->
          <tr>
            <td style="background:#091d3d;padding:20px 26px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  <td style="width:44px;vertical-align:middle;">
                    <div style="width:38px;height:38px;border-radius:8px;background:#071324;border:1.5px solid #1d63c8;text-align:center;line-height:36px;font-family:'JetBrains Mono',Consolas,monospace;font-size:16px;font-weight:800;color:#ffffff;">
                      A<span style="color:#facc15;">.</span>
                    </div>
                  </td>
                  <td style="padding-left:10px;vertical-align:middle;">
                    <div style="font-size:10px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#facc15;">
                      ${escapeEmailHtml(opts.kicker)}
                    </div>
                    <div style="font-size:18px;font-weight:700;color:#ffffff;margin-top:2px;">
                      AC Gestão de Projetos
                    </div>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;padding:4px 10px;border-radius:4px;background:${badge.bg};border:1px solid ${badge.border};color:${badge.text};font-size:10.5px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;">
                      ${escapeEmailHtml(opts.badgeText)}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Corpo principal -->
          <tr>
            <td style="padding:26px 26px 22px;color:#1e293b;font-size:14px;line-height:1.6;">
              <p style="margin:0 0 12px;font-size:15px;color:#0f172a;">
                ${opts.greeting}
              </p>
              <p style="margin:0 0 14px;color:#334155;">
                ${opts.introHtml}
              </p>
              ${rowsHtml}
              ${calloutHtml}
              ${buttonsHtml}
            </td>
          </tr>

          <!-- Rodapé institucional -->
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:14px 26px;font-size:11.5px;color:#64748b;line-height:1.5;">
              <strong style="color:#091d3d;">AC Engenharia Ltda</strong> • AC Gestão de Projetos<br />
              ${escapeEmailHtml(opts.footerNote ?? 'Notificação automática de governança técnica, revisões e apontamentos. Não responda diretamente a este e-mail.')}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}
