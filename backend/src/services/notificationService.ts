import nodemailer, { type Transporter } from 'nodemailer'
import { config } from '../config/env.js'
import { query } from '../db/pool.js'
import { recordAuditLog } from './auditService.js'
import { escapeEmailHtml, renderBrandedEmailHtml } from './emailTemplates.js'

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

export interface UserInviteNotificationPayload {
  recipientEmail: string
  recipientName: string
  invitedByName: string
  role: string
  obraLabels?: string[]
}

export interface KanbanMentionNotificationPayload {
  recipientEmail: string
  recipientName: string
  authorName: string
  obraId: string
  obraCode: string
  obraName: string
  disciplineName?: string | null
  taskTitle: string
  commentBody: string
  documentId?: string | null
  documentCode?: string | null
  revisionId?: string | null
  revLabel?: string | null
}

export interface NotificationService {
  getSmtpPublicStatus(): SmtpPublicStatus
  verifySmtpConnection(): Promise<{ ok: boolean; errorMessage: string | null }>
  sendEmail(message: EmailMessage): Promise<EmailSendResult>
  sendSmtpTestEmail(recipientEmail: string, actorId: string): Promise<EmailSendResult>
  notifyUserInvited(payload: UserInviteNotificationPayload): Promise<EmailSendResult>
  notifyRevisionSubmitted(payload: RevisionSubmittedNotificationPayload): Promise<number>
  notifyObsoleteRevision(payload: ObsoleteNotificationPayload): Promise<number>
  notifyRevisionApproved(payload: ObsoleteNotificationPayload): Promise<number>
  notifyRevisionRejected(payload: RevisionRejectedNotificationPayload): Promise<boolean>
  notifyAnnotationMention(payload: MentionNotificationPayload): Promise<boolean>
  notifyKanbanMention(payload: KanbanMentionNotificationPayload): Promise<boolean>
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

  async verifySmtpConnection(): Promise<{ ok: boolean; errorMessage: string | null }> {
    const transporter = this.getTransporter()
    if (!transporter) {
      return { ok: false, errorMessage: 'SMTP não configurado (SMTP_HOST ausente no .env).' }
    }
    try {
      await transporter.verify()
      return { ok: true, errorMessage: null }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, errorMessage: msg }
    }
  }

  async sendSmtpTestEmail(recipientEmail: string, actorId: string): Promise<EmailSendResult> {
    const verifyRes = await this.verifySmtpConnection()
    if (!verifyRes.ok && config.smtp.host) {
      await persistEmailLog({
        eventType: 'SMTP_TEST',
        recipientEmail,
        subject: '[Teste SMTP] AC Gestão de Projetos — Validação de conexão',
        status: 'failed',
        errorMessage: `Falha em transporter.verify(): ${verifyRes.errorMessage}`
      })
      await recordAuditLog({
        actorId,
        action: 'SMTP_TEST_EXECUTED',
        metadata: {
          recipientEmail,
          status: 'failed',
          mode: 'smtp',
          errorMessage: verifyRes.errorMessage
        }
      }).catch(() => {})
      return {
        delivered: false,
        status: 'failed',
        mode: 'smtp',
        errorMessage: `Falha na conexão/autenticação SMTP: ${verifyRes.errorMessage}`
      }
    }

    const subject = '[Teste SMTP] AC Gestão de Projetos — Validação de conexão'
    const nowLabel = new Date().toLocaleString('pt-BR')
    const text = [
      'Este é um e-mail de teste disparado pela tela de Administração (Status SMTP).',
      `Data/Hora: ${nowLabel}`,
      `Servidor base: ${config.appBaseUrl}`
    ].join('\n')
    const html = renderBrandedEmailHtml({
      kicker: 'AC ENGENHARIA • DIAGNÓSTICO SMTP',
      badgeText: 'CONEXÃO OK',
      badgeTone: 'green',
      greeting: 'Olá,',
      introHtml:
        'Este é um e-mail de validação disparado pela plataforma <strong>AC Gestão de Projetos</strong> confirmando que o servidor SMTP está autenticado e pronto para envio real.',
      rows: [
        { label: 'Destinatário', value: recipientEmail },
        { label: 'Data / Hora', value: nowLabel },
        { label: 'Servidor SMTP', value: `${config.smtp.host}:${config.smtp.port}` },
        { label: 'URL da Plataforma', value: config.appBaseUrl }
      ],
      primaryAction: {
        label: 'Abrir AC Gestão de Projetos',
        url: config.appBaseUrl
      }
    })

    const res = await this.sendEmail({
      to: recipientEmail,
      subject,
      text,
      html,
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

  async notifyUserInvited(payload: UserInviteNotificationPayload): Promise<EmailSendResult> {
    const loginUrl = config.appBaseUrl.replace(/\/+$/, '')
    const roleLabel = payload.role.toUpperCase()
    const obrasSummary =
      payload.obraLabels && payload.obraLabels.length > 0
        ? payload.obraLabels.join(', ')
        : payload.role === 'admin'
          ? 'Acesso global (Administrador)'
          : 'A ser liberado pelo administrador'

    const subject = '[Convite] AC Gestão de Projetos — Seu acesso via Google Auth foi liberado'
    const text = [
      `Olá ${payload.recipientName},`,
      '',
      `${payload.invitedByName} convidou você para acessar a plataforma AC Gestão de Projetos (AC Engenharia).`,
      `Perfil atribuído: ${roleLabel}`,
      `Obras liberadas: ${obrasSummary}`,
      '',
      `Acesse com sua conta Google (${payload.recipientEmail}) pelo link abaixo:`,
      loginUrl
    ].join('\n')

    const html = renderBrandedEmailHtml({
      kicker: 'AC ENGENHARIA • CONVITE DE ACESSO',
      badgeText: 'GOOGLE AUTH',
      badgeTone: 'yellow',
      greeting: `Olá <strong>${escapeEmailHtml(payload.recipientName)}</strong>,`,
      introHtml: `<strong>${escapeEmailHtml(payload.invitedByName)}</strong> liberou seu acesso na plataforma <strong>AC Gestão de Projetos</strong> para acompanhar obras, revisões técnicas, apontamentos e entregas.`,
      rows: [
        { label: 'E-mail autorizado', value: payload.recipientEmail },
        { label: 'Perfil atribuído', value: roleLabel },
        { label: 'Obras iniciais', value: obrasSummary }
      ],
      callout: {
        label: 'Como realizar o primeiro acesso',
        body: `Clique no botão abaixo e entre com sua conta Google (${payload.recipientEmail}). Seu acesso será ativado automaticamente no 1º login.`,
        tone: 'blue'
      },
      primaryAction: {
        label: 'Entrar com Google Auth',
        url: loginUrl
      }
    })

    return this.sendEmail({
      to: payload.recipientEmail,
      subject,
      text,
      html,
      eventType: 'USER_INVITED_GOOGLE'
    })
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
      const html = renderBrandedEmailHtml({
        kicker: 'AC ENGENHARIA • FLUXO DE AUTORIZAÇÃO',
        badgeText: 'EM VALIDAÇÃO',
        badgeTone: 'yellow',
        greeting: `Olá <strong>${escapeEmailHtml(recipient.name)}</strong>,`,
        introHtml: `<strong>${escapeEmailHtml(payload.submitterName)}</strong> enviou uma nova revisão de projeto para sua análise técnica na fila de autorização.`,
        rows: [
          { label: 'Obra', value: `${payload.obraCode} — ${payload.obraName}` },
          { label: 'Pasta / Disciplina', value: payload.folderName },
          { label: 'Prancha / Documento', value: `${payload.documentCode} — ${payload.documentTitle}` },
          { label: 'Revisão', value: payload.revLabel }
        ],
        primaryAction: {
          label: 'Abrir no Visualizador',
          url: viewerUrl
        }
      })

      const res = await this.sendEmail({
        to: recipient.email,
        subject,
        text,
        html,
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

      const html = renderBrandedEmailHtml({
        kicker: 'AC ENGENHARIA • EMISSÃO OFICIAL & VIGÊNCIA',
        badgeText: 'VIGENTE',
        badgeTone: 'green',
        greeting: `Olá <strong>${escapeEmailHtml(recipient.name)}</strong>,`,
        introHtml: `A revisão <strong>${escapeEmailHtml(payload.newRevLabel)}</strong> da prancha <strong>${escapeEmailHtml(payload.documentCode)}</strong> foi <strong>APROVADA</strong> e promovida a documento vigente para obra.`,
        rows: [
          { label: 'Obra', value: `${payload.obraCode} — ${payload.obraName}` },
          ...(payload.folderName ? [{ label: 'Pasta / Disciplina', value: payload.folderName }] : []),
          { label: 'Prancha / Documento', value: `${payload.documentCode} — ${payload.documentTitle}` },
          { label: 'Revisão Vigente', value: payload.newRevLabel }
        ],
        ...(hasObsolete
          ? {
              callout: {
                label: 'Alerta de Obsolescência',
                body: `A revisão anterior (${payload.obsoleteRevLabel}) tornou-se OBSOLETA. Recolha imediatamente quaisquer cópias físicas antigas no canteiro de obras.`,
                tone: 'red' as const
              }
            }
          : {}),
        primaryAction: {
          label: 'Abrir Prancha Vigente',
          url: viewerUrl
        },
        secondaryAction: {
          label: 'Consultar QR / Vigência',
          url: payload.qrVerifyUrl
        }
      })

      const res = await this.sendEmail({
        to: recipient.email,
        subject,
        text,
        html,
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

    const html = renderBrandedEmailHtml({
      kicker: 'AC ENGENHARIA • REVISÃO DEVOLVIDA',
      badgeText: 'REPROVADA',
      badgeTone: 'red',
      greeting: `Olá <strong>${escapeEmailHtml(payload.authorName)}</strong>,`,
      introHtml: `A revisão <strong>${escapeEmailHtml(payload.revLabel)}</strong> do documento <strong>${escapeEmailHtml(payload.documentCode)}</strong> foi devolvida por <strong>${escapeEmailHtml(payload.reviewerName)}</strong> para correção.`,
      rows: [
        { label: 'Obra', value: `${payload.obraCode} — ${payload.obraName}` },
        ...(payload.folderName ? [{ label: 'Pasta / Disciplina', value: payload.folderName }] : []),
        { label: 'Prancha / Documento', value: `${payload.documentCode} — ${payload.documentTitle}` },
        { label: 'Revisão', value: payload.revLabel }
      ],
      callout: {
        label: 'Justificativa da Reprovação',
        body: payload.reason,
        tone: 'red'
      },
      primaryAction: {
        label: 'Abrir Revisão no Visualizador',
        url: viewerUrl
      }
    })

    const res = await this.sendEmail({
      to: payload.authorEmail,
      subject,
      text,
      html,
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

    const html = renderBrandedEmailHtml({
      kicker: 'AC ENGENHARIA • APONTAMENTO & @MENÇÃO',
      badgeText: 'NOVA MENÇÃO',
      badgeTone: 'yellow',
      greeting: `Olá <strong>${escapeEmailHtml(payload.recipientName)}</strong>,`,
      introHtml: `<strong>${escapeEmailHtml(payload.authorName)}</strong> marcou você em um apontamento técnico diretamente sobre o projeto.`,
      rows: [
        ...(payload.obraCode
          ? [{ label: 'Obra', value: `${payload.obraCode}${payload.obraName ? ` — ${payload.obraName}` : ''}` }]
          : []),
        ...(payload.folderName ? [{ label: 'Pasta / Disciplina', value: payload.folderName }] : []),
        { label: 'Prancha / Revisão', value: `${payload.documentCode} (${payload.revLabel})` },
        { label: 'Autor', value: payload.authorName }
      ],
      callout: {
        label: 'Descrição do Apontamento',
        body: payload.annotationBody,
        tone: 'yellow'
      },
      primaryAction: {
        label: 'Abrir Diretamente no Ponto',
        url: viewerUrl
      }
    })

    const res = await this.sendEmail({
      to: payload.recipientEmail,
      subject,
      text,
      html,
      eventType: 'ANNOTATION_MENTION',
      obraId: payload.obraId,
      documentId: payload.documentId,
      revisionId: payload.revisionId
    })
    return res.status === 'sent' || res.status === 'skipped'
  }

  async notifyKanbanMention(payload: KanbanMentionNotificationPayload): Promise<boolean> {
    const directUrl =
      payload.documentId && payload.revisionId
        ? buildDirectViewerUrl(payload.documentId, payload.revisionId)
        : config.appBaseUrl.replace(/\/+$/, '')
    const subject = `[Menção Kanban] ${payload.obraCode} · ${payload.taskTitle} — ${payload.authorName} mencionou você`
    const text = [
      `Olá ${payload.recipientName},`,
      '',
      `${payload.authorName} mencionou você em um comentário do Kanban na tarefa "${payload.taskTitle}":`,
      `"${payload.commentBody}"`,
      '',
      `Obra: ${payload.obraCode} — ${payload.obraName}`,
      payload.disciplineName ? `Disciplina: ${payload.disciplineName}` : null,
      payload.documentCode
        ? `Prancha / Revisão: ${payload.documentCode}${payload.revLabel ? ` (${payload.revLabel})` : ''}`
        : null,
      `Acessar sistema: ${directUrl}`
    ]
      .filter((line): line is string => line !== null)
      .join('\n')

    const html = renderBrandedEmailHtml({
      kicker: 'AC ENGENHARIA • KANBAN OBRA ↔ ESCRITÓRIO',
      badgeText: 'MENÇÃO KANBAN',
      badgeTone: 'blue',
      greeting: `Olá <strong>${escapeEmailHtml(payload.recipientName)}</strong>,`,
      introHtml: `<strong>${escapeEmailHtml(payload.authorName)}</strong> mencionou você em um comentário da tarefa <strong>${escapeEmailHtml(payload.taskTitle)}</strong>.`,
      rows: [
        { label: 'Obra', value: `${payload.obraCode} — ${payload.obraName}` },
        ...(payload.disciplineName ? [{ label: 'Disciplina', value: payload.disciplineName }] : []),
        ...(payload.documentCode
          ? [
              {
                label: 'Prancha / Revisão',
                value: `${payload.documentCode}${payload.revLabel ? ` (${payload.revLabel})` : ''}`
              }
            ]
          : []),
        { label: 'Tarefa', value: payload.taskTitle }
      ],
      callout: {
        label: 'Comentário',
        body: payload.commentBody,
        tone: 'blue'
      },
      primaryAction: {
        label: payload.documentId && payload.revisionId ? 'Abrir Prancha Vinculada' : 'Abrir AC Gestão de Projetos',
        url: directUrl
      }
    })

    const res = await this.sendEmail({
      to: payload.recipientEmail,
      subject,
      text,
      html,
      eventType: 'KANBAN_COMMENT_MENTION',
      obraId: payload.obraId,
      documentId: payload.documentId ?? null,
      revisionId: payload.revisionId ?? null
    })
    return res.status === 'sent' || res.status === 'skipped'
  }
}

export const notificationService: NotificationService = new EmailNotificationService()
