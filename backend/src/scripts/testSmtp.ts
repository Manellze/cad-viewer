/**
 * testSmtp.ts — Script seguro de diagnóstico SMTP (`transporter.verify()` + disparo de teste).
 *
 * Nunca exibe SMTP_PASS nos logs.
 *
 * Uso na VPS ou local:
 *   npm run smtp:test -- destino@exemplo.com
 *   (ou sem argumento: envia para ADMIN_EMAIL definido no .env)
 */

import { config } from '../config/env.js'
import { closePool } from '../db/pool.js'
import { renderBrandedEmailHtml } from '../services/emailTemplates.js'
import { notificationService } from '../services/notificationService.js'

async function main(): Promise<void> {
  const status = notificationService.getSmtpPublicStatus()
  console.log('[smtp:test] Configuração pública detectada:')
  console.log(JSON.stringify(status, null, 2))

  if (!status.configured) {
    console.error('[smtp:test] SMTP_HOST não configurado no .env. Preencha SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS e SMTP_FROM.')
    process.exitCode = 1
    return
  }

  console.log('[smtp:test] Executando transporter.verify()...')
  const verified = await notificationService.verifySmtpConnection()
  if (!verified.ok) {
    console.error(`[smtp:test] FALHA na verificação SMTP: ${verified.errorMessage}`)
    process.exitCode = 1
    return
  }
  console.log('[smtp:test] transporter.verify() OK! Conexão e autenticação SMTP validadas.')

  const targetEmail = (process.argv[2] ?? process.env.ADMIN_EMAIL ?? '').trim().toLowerCase()
  if (!targetEmail || !targetEmail.includes('@')) {
    console.log('[smtp:test] Nenhum e-mail de destino informado (passe como argumento ou defina ADMIN_EMAIL no .env).')
    return
  }

  console.log(`[smtp:test] Disparando e-mail de teste para ${targetEmail}...`)
  const nowLabel = new Date().toLocaleString('pt-BR')
  const sendRes = await notificationService.sendEmail({
    to: targetEmail,
    subject: '[Teste SMTP] AC Gestão de Projetos — Diagnóstico de envio',
    text: [
      'Este é um e-mail de diagnóstico disparado via script smtp:test.',
      `Data/Hora: ${nowLabel}`,
      `URL da plataforma: ${config.appBaseUrl}`
    ].join('\n'),
    html: renderBrandedEmailHtml({
      kicker: 'AC ENGENHARIA • DIAGNÓSTICO SMTP',
      badgeText: 'CONEXÃO OK',
      badgeTone: 'green',
      greeting: 'Olá,',
      introHtml:
        'Este é um e-mail de diagnóstico disparado pela plataforma <strong>AC Gestão de Projetos</strong> confirmando o novo layout institucional e o funcionamento do servidor SMTP.',
      rows: [
        { label: 'Destinatário', value: targetEmail },
        { label: 'Data / Hora', value: nowLabel },
        { label: 'Servidor SMTP', value: `${status.host}:${status.port}` },
        { label: 'URL da Plataforma', value: config.appBaseUrl }
      ],
      primaryAction: {
        label: 'Abrir AC Gestão de Projetos',
        url: config.appBaseUrl
      }
    }),
    eventType: 'SMTP_TEST'
  })

  if (sendRes.delivered) {
    console.log(`[smtp:test] SUCESSO! E-mail entregue ao servidor SMTP para ${targetEmail}.`)
  } else {
    console.error(`[smtp:test] FALHA ao enviar (${sendRes.status}): ${sendRes.errorMessage}`)
    process.exitCode = 1
  }
}

main()
  .catch((err) => {
    console.error('[smtp:test] Erro inesperado:', err)
    process.exitCode = 1
  })
  .finally(async () => {
    await closePool().catch(() => {})
  })
