import nodemailer, { type Transporter } from 'nodemailer'
import { config } from '../config/env.js'
import { query } from '../db/pool.js'
import { recordAuditLog } from './auditService.js'

export type EmailDeliveryStatus = 'sent' | 'failed' | 'skipped'

export interface EmailMessage {
  to: string | string[]
  subject: string
  text: string
  html?: string
  eventType?: string
  obraId?: string | null
  documentId?: string | null
  revisionId?: string | null
}

export interface EmailSendResult {
  delivered: boolean
  status: EmailDeliveryStatus
  mode: 'smtp' | 'log'
  errorMessage?: string | null
}

export interface SmtpPublicStatus {
  configured: boolean
  host: string | null
  port: number
  secure: boolean
  from: string
  hasAuth: boolean
  appBaseUrl: string
}

export interface RevisionSubmittedNotificationPayload {
  recipients: ReadonlyArray<{ name: string; email: string }>
  submitterName: string
  obraId: string
  obraCode: string
  obraName: string
  folderName: string
  documentId: string
  documentCode: string
  documentTitle: string
  revisionId: string
  revLabel: string
}

export interface ObsoleteNotificationPayload {
  recipients: ReadonlyArray<{ name: string; email: string }>
  author?: { name: string; email: string } | null
  obraId?: string | null
  obraCode: string
  obraName: string
  folderName?: string
  documentId?: string | null
  documentCode: string
  documentTitle: string
  revisionId?: string | null
  obsoleteRevLabel?: string | null
  newRevLabel: string
  qrVerifyUrl: string
}

export interface RevisionRejectedNotificationPayload {
  authorEmail: string
  authorName: string
  reviewerName: string
  reason: string
  obraId: string
  obraCode: string
  obraName: string
  folderName?: string
  documentId: string
  documentCode: string
  documentTitle: string
  revisionId: string
  revLabel: string
}

export interface MentionNotificationPayload {
  recipientEmail: string
  recipientName: string
  authorName: string
  obraId?: string | null
  obraCode?: string
  obraName?: string
  folderName?: string
  documentId?: string | null
  documentCode: string
  revisionId?: string | null
  revLabel: string
  annotationId?: string | null
  annotationBody: string
}

export interface NotificationService {
  getSmtpPublicStatus(): SmtpPublicStatus
  sendEmail(message: EmailMessage): Promise<EmailSendResult>
  sendSmtpTestEmail(recipientEmail: string, actorId: string): Promise<EmailSendResult>
  notifyRevisionSubmitted(payload: RevisionSubmittedNotificationPayload): Promise<number>
  notifyObsoleteRevision(payload: ObsoleteNotificationPayload): Promise<number>
  notifyRevisionApproved(payload: ObsoleteNotificationPayload): Promise<number>
  notifyRevisionRejected(payload: RevisionRejectedNotificationPayload): Promise<boolean>
  notifyAnnotationMention(payload: MentionNotificationPayload): Promise<boolean>
}

function buildDirectViewerUrl(
  documentId?: string | null,
  revisionId?: string | null,
  annotationId?: string | null
): string {
  const base = config.appBaseUrl.replace(/\/+$/, '')
  if (!documentId || !revisionId) return base
  const qs = new URLSearchParams({ documentId, revisionId })
  if (annotationId) qs.set('annotationId', annotationId)
  return `${base}/viewer?${qs.toString()}`
}

async function persistEmailLog(entry: {
  eventType: string
  recipientEmail: string
  subject: string
  status: EmailDeliveryStatus
  errorMessage?: string | null
  obraId?: string | null
  documentId?: string | null
  revisionId?: string | null
}): Promise<void> {
  try {
    await query(
      `INSERT INTO email_logs
         (event_type, recipient_email, subject, status, error_message, obra_id, document_id, revision_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        entry.eventType,
        entry.recipientEmail,
        entry.subject,
        entry.status,
        entry.errorMessage ?? null,
        entry.obraId ?? null,
        entry.documentId ?? null,
        entry.revisionId ?? null
      ]
    )
  } catch (err) {
    console.error('[notification] Falha ao gravar email_logs:', err)
  }
}

class EmailNotificationService implements NotificationService {
  private transporter: Transporter | null = null

  getSmtpPublicStatus(): SmtpPublicStatus {
    return {
      configured: Boolean(config.smtp.host),
      host: config.smtp.host || null,
      port: config.smtp.port,
      secure: config.smtp.secure,
      from: config.smtp.from,
      hasAuth: Boolean(config.smtp.user && config.smtp.pass),
      appBaseUrl: config.appBaseUrl
    }
  }

  private getTransporter(): Transporter | null {
    if (!config.smtp.host) {
      return null
    }
    if (!this.transporter) {
      this.transporter = nodemailer.createTransport({
        host: config.smtp.host,
        port: config.smtp.port,
        secure: config.smtp.secure,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
        ...(config.smtp.user
          ? {
              auth: {
                user: config.smtp.user,
                pass: config.smtp.pass
              }
            }
          : {})
      })
    }
    return this.transporter
  }

  async sendEmail(message: EmailMessage): Promise<EmailSendResult> {
    const eventType = message.eventType ?? 'GENERIC_EMAIL'
    const recipientList = Array.isArray(message.to) ? message.to : [message.to]
    const recipientLabel = recipientList.join(', ')
    const transporter = this.getTransporter()

    if (!transporter) {
      console.info(
        JSON.stringify({
          level: 'info',
          service: 'notification-fallback',
          status: 'skipped_no_smtp',
          eventType,
          to: recipientLabel,
          subject: message.subject,
          timestamp: new Date().toISOString()
        })
      )
      for (const email of recipientList) {
        await persistEmailLog({
          eventType,
          recipientEmail: email,
          subject: message.subject,
          status: 'skipped',
          errorMessage: 'skipped_no_smtp',
          obraId: message.obraId,
          documentId: message.documentId,
          revisionId: message.revisionId
        })
      }
      return {
        delivered: false,
        status: 'skipped',
        mode: 'log',
        errorMessage: 'skipped_no_smtp'
      }
    }

    try {
      await transporter.sendMail({
        from: config.smtp.from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html
      })

      for (const email of recipientList) {
        await persistEmailLog({
          eventType,
          recipientEmail: email,
          subject: message.subject,
          status: 'sent',
          obraId: message.obraId,
          documentId: message.documentId,
          revisionId: message.revisionId
        })
      }
      return { delivered: true, status: 'sent', mode: 'smtp', errorMessage: null }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err)
      console.error('[notification] Falha no envio SMTP:', eventType, recipientLabel, errorMessage)
      for (const email of recipientList) {
        await persistEmailLog({
          eventType,
          recipientEmail: email,
          subject: message.subject,
          status: 'failed',
          errorMessage,
          obraId: message.obraId,
          documentId: message.documentId,
          revisionId: message.revisionId
        })
      }
      return { delivered: false, status: 'failed', mode: 'smtp', errorMessage }
    }
  }

  async sendSmtpTestEmail(recipientEmail: string, actorId: string): Promise<EmailSendResult> {
    const subject = '[Teste SMTP] AC Gestão de Projetos — Validação de conexão'
    const text = [
      'Este é um e-mail de teste disparado pela tela de Administração (Status SMTP).',
      `Data/Hora: ${new Date().toLocaleString('pt-BR')}`,
      `Servidor base: ${config.appBaseUrl}`
    ].join('\n')

    const res = await this.sendEmail({
      to: recipientEmail,
      subject,
      text,
      eventType: 'SMTP_TEST'
    })

    await recordAuditLog({
      actorId,
      action: 'SMTP_TEST_EXECUTED',
      metadata: {
        recipientEmail,
        status: res.status,
        mode: res.mode,
        errorMessage: res.errorMessage ?? null
      }
    }).catch(() => {})

    return res
  }

  async notifyRevisionSubmitted(payload: RevisionSubmittedNotificationPayload): Promise<number> {
    if (payload.recipients.length === 0) return 0
    const viewerUrl = buildDirectViewerUrl(payload.documentId, payload.revisionId)
    let processed = 0

    for (const recipient of payload.recipients) {
      const subject = `[Validação Pendente] ${payload.obraCode} · ${payload.documentCode} (${payload.revLabel})`
      const text = [
        `Olá ${recipient.name},`,
        '',
        `${payload.submitterName} enviou a revisão ${payload.revLabel} do documento ${payload.documentCode} (${payload.documentTitle}) para validação.`,
        `Obra: ${payload.obraCode} — ${payload.obraName}`,
        `Pasta / Disciplina: ${payload.folderName}`,
        `Abrir no visualizador: ${viewerUrl}`
      ].join('\n')

      const res = await this.sendEmail({
        to: recipient.email,
        subject,
        text,
        eventType: 'REVISION_SUBMITTED',
        obraId: payload.obraId,
        documentId: payload.documentId,
        revisionId: payload.revisionId
      })
      if (res.status === 'sent' || res.status === 'skipped') processed += 1
    }

    return processed
  }

  async notifyRevisionApproved(payload: ObsoleteNotificationPayload): Promise<number> {
    const viewerUrl = buildDirectViewerUrl(payload.documentId, payload.revisionId)
    const uniqueRecipients = new Map<string, { name: string; email: string }>()
    for (const r of payload.recipients) {
      if (r.email) uniqueRecipients.set(r.email.toLowerCase(), r)
    }
    if (payload.author?.email) {
      uniqueRecipients.set(payload.author.email.toLowerCase(), payload.author)
    }

    if (uniqueRecipients.size === 0) return 0

    let processed = 0
    for (const recipient of uniqueRecipients.values()) {
      const hasObsolete = Boolean(payload.obsoleteRevLabel)
      const subject = hasObsolete
        ? `[VIGENTE / OBSOLETA] ${payload.obraCode} · ${payload.documentCode} (${payload.obsoleteRevLabel} → ${payload.newRevLabel})`
        : `[VIGENTE] ${payload.obraCode} · ${payload.documentCode} (${payload.newRevLabel})`
      const text = [
        `Olá ${recipient.name},`,
        '',
        `A revisão ${payload.newRevLabel} do documento ${payload.documentCode} (${payload.documentTitle}) foi APROVADA e está VIGENTE.`,
        `Obra: ${payload.obraCode} — ${payload.obraName}`,
        payload.folderName ? `Pasta / Disciplina: ${payload.folderName}` : null,
        hasObsolete
          ? `A revisão anterior (${payload.obsoleteRevLabel}) tornou-se OBSOLETA. Recolha cópias físicas antigas.`
          : null,
        `Verificar vigência / QR Code: ${payload.qrVerifyUrl}`,
        `Abrir no visualizador: ${viewerUrl}`
      ]
        .filter((line): line is string => line !== null)
        .join('\n')

      const res = await this.sendEmail({
        to: recipient.email,
        subject,
        text,
        eventType: hasObsolete ? 'REVISION_APPROVED_OBSOLETE' : 'REVISION_APPROVED',
        obraId: payload.obraId,
        documentId: payload.documentId,
        revisionId: payload.revisionId
      })
      if (res.status === 'sent' || res.status === 'skipped') processed += 1
    }

    return processed
  }

  async notifyObsoleteRevision(payload: ObsoleteNotificationPayload): Promise<number> {
    return this.notifyRevisionApproved(payload)
  }

  async notifyRevisionRejected(payload: RevisionRejectedNotificationPayload): Promise<boolean> {
    const viewerUrl = buildDirectViewerUrl(payload.documentId, payload.revisionId)
    const subject = `[REPROVADA] ${payload.obraCode} · ${payload.documentCode} (${payload.revLabel})`
    const text = [
      `Olá ${payload.authorName},`,
      '',
      `A revisão ${payload.revLabel} do documento ${payload.documentCode} (${payload.documentTitle}) foi REPROVADA por ${payload.reviewerName}.`,
      `Obra: ${payload.obraCode} — ${payload.obraName}`,
      payload.folderName ? `Pasta / Disciplina: ${payload.folderName}` : null,
      `Motivo / Justificativa: ${payload.reason}`,
      `Abrir revisão: ${viewerUrl}`
    ]
      .filter((line): line is string => line !== null)
      .join('\n')

    const res = await this.sendEmail({
      to: payload.authorEmail,
      subject,
      text,
      eventType: 'REVISION_REJECTED',
      obraId: payload.obraId,
      documentId: payload.documentId,
      revisionId: payload.revisionId
    })
    return res.status === 'sent' || res.status === 'skipped'
  }

  async notifyAnnotationMention(payload: MentionNotificationPayload): Promise<boolean> {
    const viewerUrl = buildDirectViewerUrl(payload.documentId, payload.revisionId, payload.annotationId)
    const subject = `[Menção] ${payload.obraCode ? `${payload.obraCode} · ` : ''}${payload.documentCode} (${payload.revLabel}) — ${payload.authorName} mencionou você`
    const text = [
      `Olá ${payload.recipientName},`,
      '',
      `${payload.authorName} mencionou você em um apontamento no documento ${payload.documentCode} (${payload.revLabel}):`,
      `"${payload.annotationBody}"`,
      '',
      payload.obraCode ? `Obra: ${payload.obraCode} — ${payload.obraName ?? ''}` : null,
      payload.folderName ? `Pasta / Disciplina: ${payload.folderName}` : null,
      `Abrir diretamente no ponto: ${viewerUrl}`
    ]
      .filter((line): line is string => line !== null)
      .join('\n')

    const res = await this.sendEmail({
      to: payload.recipientEmail,
      subject,
      text,
      eventType: 'ANNOTATION_MENTION',
      obraId: payload.obraId,
      documentId: payload.documentId,
      revisionId: payload.revisionId
    })
    return res.status === 'sent' || res.status === 'skipped'
  }
}

export const notificationService: NotificationService = new EmailNotificationService()
