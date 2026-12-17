/**
 * scripts/e2e-approval-flow.ts
 *
 * Verificação ponta a ponta (E2E) contra o servidor local (http://localhost:3001)
 * e o banco PostgreSQL reais, cobrindo:
 *   1. Preparação (Admin DEV + usuários + obra temporária + 31 pastas + permissões por pasta)
 *   2. Envio da R01 como Projetista + bloqueio 403 em pasta não autorizada + bloqueio de plotagem não-vigente
 *   3. Bloqueio 403 ao Projetista tentar aprovar + Autorização da R01 como Engenheiro + Plotagem/QR liberados
 *   4. R02 (R01 permanece Vigente) + Comparação R01 vs R02 + Apontamento com @Lucas + Resposta + R03
 *   5. Autorização da R03 + Obsolescência automática de R01 e R02 + Verificação do audit_logs
 *   6. Limpeza (DELETE /api/obras/:obraId?force=true) para não sujar as obras reais
 */

import assert from 'node:assert/strict'

const API_BASE = process.env.API_BASE_URL ?? 'http://localhost:3001'

const GREEN = '\x1b[32m'
const RED = '\x1b[31m'
const CYAN = '\x1b[36m'
const YELLOW = '\x1b[33m'
const BOLD = '\x1b[1m'
const RESET = '\x1b[0m'

interface ApiResult<T = unknown> {
  status: number
  ok: boolean
  data: T
}

async function apiJson<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: string
    token?: string
    body?: unknown
  } = {}
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = {}
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'

  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined
  })

  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = text
  }

  return { status: res.status, ok: res.ok, data: parsed as T }
}

async function uploadDxfRevision(
  token: string,
  docId: string,
  fileName: string,
  revLabel: string,
  dxfContent: string
): Promise<ApiResult<{ revision: { id: string; rev_label: string; status: string; qr_token: string } }>> {
  const form = new FormData()
  form.append('file', new Blob([dxfContent], { type: 'application/dxf' }), fileName)
  form.append('revLabel', revLabel)

  const res = await fetch(`${API_BASE}/api/documents/${encodeURIComponent(docId)}/revisions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  })

  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  return { status: res.status, ok: res.ok, data }
}

async function loginDev(email: string): Promise<{ token: string; user: { id: string; name: string; email: string; role: string } }> {
  const res = await apiJson<{ token: string; user: { id: string; name: string; email: string; role: string } }>(
    '/api/auth/dev-admin-login',
    { method: 'POST', body: { email } }
  )
  assert.equal(res.status, 200, `Falha no login DEV para ${email}: ${JSON.stringify(res.data)}`)
  assert.ok(res.data.token, `Token ausente no login DEV de ${email}`)
  return res.data
}

function makeMinimalDxf(label: string, x2: number): string {
  return [
    '0', 'SECTION',
    '2', 'ENTITIES',
    '0', 'LINE',
    '8', 'PILARES',
    '10', '0.0',
    '20', '0.0',
    '11', String(x2),
    '21', '10.0',
    '0', 'TEXT',
    '8', 'TEXTO',
    '10', '1.0',
    '20', '1.0',
    '40', '2.5',
    '1', label,
    '0', 'ENDSEC',
    '0', 'EOF'
  ].join('\n')
}

function logStep(step: string, detail: string): void {
  console.log(`${GREEN}✓ [PASS]${RESET} ${BOLD}${step}${RESET} — ${detail}`)
}

function logSection(title: string): void {
  console.log(`\n${CYAN}${BOLD}━━━ ${title} ━━━${RESET}`)
}

async function run(): Promise<void> {
  const startedAt = Date.now()
  let adminToken = ''
  let tempObraId: string | null = null

  console.log(`${BOLD}Iniciando Verificação E2E Completa contra ${API_BASE}${RESET}`)

  try {
    // ── ETAPA 1: PREPARAÇÃO (COMO ADMIN) ───────────────────────────────────
    logSection('1. Preparação (Admin DEV + Usuários + Obra E2E-TEST-01 + 31 Pastas)')

    const health = await apiJson<{ status: string }>('/api/health')
    assert.equal(health.status, 200, 'Backend /api/health não respondeu 200')
    assert.equal(health.data.status, 'ok', 'Backend /api/health não retornou status ok')
    logStep('1.0 Healthcheck', `API online (${API_BASE})`)

    const adminAuth = await loginDev('admin@local')
    adminToken = adminAuth.token
    assert.equal(adminAuth.user.role, 'admin', 'Esperado perfil admin')
    logStep('1.1 Login Admin DEV', `Autenticado como ${adminAuth.user.name} (${adminAuth.user.email})`)

    const requiredUsers: Array<{ name: string; email: string; role: string }> = [
      { name: 'Lucas Projetista', email: 'lucas.projetista@local', role: 'projetista' },
      { name: 'Rafael Engenheiro', email: 'rafael.engenheiro@local', role: 'aprovador' },
      { name: 'Obra Campo', email: 'obra.campo@local', role: 'obra' },
      { name: 'Leitor Local', email: 'leitor@local', role: 'leitor' }
    ]

    const listUsersRes = await apiJson<{ users: Array<{ id: string; email: string; name: string; role: string; is_active: boolean }> }>(
      '/api/admin/users',
      { token: adminToken }
    )
    assert.equal(listUsersRes.status, 200, 'Falha ao listar usuários admin')

    const userMap = new Map<string, { id: string; email: string; name: string; role: string }>()
    for (const u of requiredUsers) {
      const existing = listUsersRes.data.users.find((row) => row.email.toLowerCase() === u.email.toLowerCase())
      if (existing) {
        if (existing.role !== u.role || !existing.is_active) {
          const upd = await apiJson('/api/admin/users/' + encodeURIComponent(existing.id), {
            method: 'PATCH',
            token: adminToken,
            body: { name: u.name, role: u.role, isActive: true }
          })
          assert.equal(upd.status, 200, `Falha ao atualizar usuário ${u.email}`)
        }
        userMap.set(u.email, { id: existing.id, email: u.email, name: u.name, role: u.role })
      } else {
        const created = await apiJson<{ user: { id: string; email: string; name: string; role: string } }>(
          '/api/admin/users',
          {
            method: 'POST',
            token: adminToken,
            body: { name: u.name, email: u.email, password: 'Accad@123', role: u.role, isActive: true }
          }
        )
        assert.equal(created.status, 201, `Falha ao criar usuário ${u.email}: ${JSON.stringify(created.data)}`)
        userMap.set(u.email, created.data.user)
      }
    }
    logStep('1.2 Usuários de teste garantidos', 'lucas.projetista@local, rafael.engenheiro@local, obra.campo@local, leitor@local')

    // Se existir alguma E2E-TEST-01 residual de execução anterior, remove antes
    const existingObrasRes = await apiJson<{ obras: Array<{ id: string; code: string }> }>(
      '/api/admin/obras',
      { token: adminToken }
    )
    const staleObra = existingObrasRes.data.obras.find((o) => o.code === 'E2E-TEST-01')
    if (staleObra) {
      await apiJson(`/api/obras/${encodeURIComponent(staleObra.id)}?force=true`, {
        method: 'DELETE',
        token: adminToken
      })
    }

    const createObraRes = await apiJson<{
      obra: { id: string; code: string; name: string }
      folders: Array<{ id: string; name: string; discipline_id: string }>
    }>('/api/obras', {
      method: 'POST',
      token: adminToken,
      body: {
        code: 'E2E-TEST-01',
        name: 'Obra Validação Fluxo',
        responsibleEngineer: 'Rafael Engenheiro',
        location: 'Ambiente E2E',
        status: 'ativa',
        documentTypes: ['DWG', 'DXF', 'PDF', 'IFC']
      }
    })
    assert.equal(createObraRes.status, 201, `Falha ao criar E2E-TEST-01: ${JSON.stringify(createObraRes.data)}`)
    tempObraId = createObraRes.data.obra.id
    assert.equal(createObraRes.data.folders.length, 31, `Esperadas 31 pastas padrão, obtidas ${createObraRes.data.folders.length}`)

    const estruturalFolder = createObraRes.data.folders.find((f) => f.name === 'ESTRUTURAL')
    const arquiteturaFolder = createObraRes.data.folders.find((f) => f.name === 'ARQUITETURA')
    assert.ok(estruturalFolder && estruturalFolder.discipline_id, 'Pasta ESTRUTURAL não encontrada')
    assert.ok(arquiteturaFolder && arquiteturaFolder.discipline_id, 'Pasta ARQUITETURA não encontrada')
    logStep('1.3 Obra temporária criada', `${createObraRes.data.obra.code} — ${createObraRes.data.obra.name} com 31 pastas padrão`)

    // Configura ESTRUTURAL com 1 etapa (Aprovador Direto = Rafael Engenheiro)
    const ruleRes = await apiJson(
      `/api/obras/${encodeURIComponent(tempObraId)}/folders/${encodeURIComponent(estruturalFolder.id)}`,
      {
        method: 'PATCH',
        token: adminToken,
        body: {
          approvalMode: 'one_step',
          approverUserId: userMap.get('rafael.engenheiro@local')!.id
        }
      }
    )
    assert.equal(ruleRes.status, 200, `Falha ao configurar alçada de ESTRUTURAL: ${JSON.stringify(ruleRes.data)}`)

    // Vincula usuários preservando eventuais obras existentes
    const grantObraAccess = async (email: string, allowedFolders: string[] | null): Promise<void> => {
      const uid = userMap.get(email)!.id
      const currentRes = await apiJson<{
        obras: Array<{ obraId: string; hasAccess: boolean; roleOverride: string | null; allowedFolders: string[] | null }>
      }>(`/api/admin/users/${encodeURIComponent(uid)}/obras`, { token: adminToken })
      assert.equal(currentRes.status, 200, `Falha ao ler permissões de ${email}`)

      const nextPerms = currentRes.data.obras
        .filter((o) => o.hasAccess && o.obraId !== tempObraId)
        .map((o) => ({
          obraId: o.obraId,
          roleOverride: o.roleOverride,
          allowedFolders: o.allowedFolders
        }))
      nextPerms.push({ obraId: tempObraId!, roleOverride: null, allowedFolders })

      const putRes = await apiJson(`/api/admin/users/${encodeURIComponent(uid)}/obras`, {
        method: 'PUT',
        token: adminToken,
        body: { permissions: nextPerms }
      })
      assert.equal(putRes.status, 200, `Falha ao vincular ${email} à obra: ${JSON.stringify(putRes.data)}`)
    }

    await grantObraAccess('lucas.projetista@local', [estruturalFolder.id]) // Restrito apenas à pasta ESTRUTURAL
    await grantObraAccess('rafael.engenheiro@local', null)
    await grantObraAccess('obra.campo@local', null)
    await grantObraAccess('leitor@local', null)
    logStep('1.4 Permissões aplicadas', 'lucas.projetista@local restrito SOMENTE à pasta ESTRUTURAL; demais vinculados à obra')

    // ── ETAPA 2: ENVIO DA R01 (COMO PROJETISTA) ────────────────────────────
    logSection('2. Envio da R01 (Projetista) + Bloqueios de Pasta e Plotagem')

    const lucasAuth = await loginDev('lucas.projetista@local')
    const rafaelAuth = await loginDev('rafael.engenheiro@local')
    const obraAuth = await loginDev('obra.campo@local')
    const leitorAuth = await loginDev('leitor@local')

    // 2.1 Bloqueio 403 em pasta não autorizada (ARQUITETURA)
    const forbiddenDocRes = await apiJson(`/api/obras/${encodeURIComponent(tempObraId)}/documents`, {
      method: 'POST',
      token: lucasAuth.token,
      body: {
        disciplineId: arquiteturaFolder.discipline_id,
        code: 'ARQ-999',
        title: 'Tentativa em pasta proibida'
      }
    })
    assert.equal(
      forbiddenDocRes.status,
      403,
      `Esperado 403 Forbidden para ARQUITETURA, obtido ${forbiddenDocRes.status}: ${JSON.stringify(forbiddenDocRes.data)}`
    )
    logStep('2.1 Bloqueio de pasta (403)', 'lucas.projetista@local bloqueado com 403 ao tentar criar prancha em ARQUITETURA')

    // 2.2 Criar EST-012 + enviar R01 em ESTRUTURAL
    const createDocRes = await apiJson<{ document: { id: string; code: string; title: string } }>(
      `/api/obras/${encodeURIComponent(tempObraId)}/documents`,
      {
        method: 'POST',
        token: lucasAuth.token,
        body: {
          disciplineId: estruturalFolder.discipline_id,
          code: 'EST-012',
          title: 'Forma e Armação do 2º Pavimento'
        }
      }
    )
    assert.equal(createDocRes.status, 201, `Falha ao criar EST-012: ${JSON.stringify(createDocRes.data)}`)
    const docId = createDocRes.data.document.id

    const uploadR01 = await uploadDxfRevision(
      lucasAuth.token,
      docId,
      'EST-012-R01.dxf',
      'R01',
      makeMinimalDxf('EST-012 R01', 100)
    )
    assert.equal(uploadR01.status, 201, `Falha no upload R01: ${JSON.stringify(uploadR01.data)}`)
    const r01Id = uploadR01.data.revision.id
    const r01QrToken = uploadR01.data.revision.qr_token

    const submitR01 = await apiJson<{ status: string }>(`/api/revisions/${encodeURIComponent(r01Id)}/submit`, {
      method: 'POST',
      token: lucasAuth.token
    })
    assert.equal(submitR01.status, 200, `Falha ao submeter R01: ${JSON.stringify(submitR01.data)}`)
    assert.equal(submitR01.data.status, 'in_review', 'R01 deveria estar em in_review')
    logStep('2.2 Envio de EST-012 • R01', `Documento criado e submetido em ESTRUTURAL com status = in_review`)

    // 2.3 Como obra.campo@local, R01 em in_review não é vigente e plotagem/QR oficial é bloqueada
    const obraDocCheck = await apiJson<{
      document: { current_revision_id: string | null }
      revisions: Array<{ id: string; status: string }>
    }>(`/api/documents/${encodeURIComponent(docId)}`, { token: obraAuth.token })
    assert.equal(obraDocCheck.status, 200)
    assert.equal(obraDocCheck.data.document.current_revision_id, null, 'Não deve existir revisão vigente ainda')
    assert.equal(
      obraDocCheck.data.revisions.some((r) => r.status === 'approved'),
      false,
      'R01 in_review não pode aparecer como approved'
    )

    const obraPlotBlocked = await apiJson(`/api/revisions/${encodeURIComponent(r01Id)}/plot`, {
      method: 'POST',
      token: obraAuth.token,
      body: { copiesCount: 1, notes: 'Tentativa obra antes de aprovação' }
    })
    assert.equal(obraPlotBlocked.status, 403, `Esperado 403 para obra tentar plotagem, obtido ${obraPlotBlocked.status}`)

    const engPlotBeforeApproval = await apiJson(`/api/revisions/${encodeURIComponent(r01Id)}/plot`, {
      method: 'POST',
      token: rafaelAuth.token,
      body: { copiesCount: 1, notes: 'Tentativa plotagem de revisão não-vigente' }
    })
    assert.ok(
      engPlotBeforeApproval.status === 400 || engPlotBeforeApproval.status === 409,
      `Esperado 400/409 ao tentar plotar revisão in_review, obtido ${engPlotBeforeApproval.status}`
    )
    logStep('2.3 Bloqueio de Vigência & Plotagem', `obra.campo@local vê 0 vigentes e plotagem bloqueada (403 perfil / ${engPlotBeforeApproval.status} não-vigente)`)

    // Leitor também não pode escrever
    const leitorWriteBlocked = await apiJson(`/api/revisions/${encodeURIComponent(r01Id)}/annotations`, {
      method: 'POST',
      token: leitorAuth.token,
      body: { body: 'Tentativa de escrita como leitor' }
    })
    assert.equal(leitorWriteBlocked.status, 403, 'Leitor deve ser bloqueado com 403 em escrita')
    logStep('2.4 Bloqueio de escrita do Leitor (403)', 'leitor@local bloqueado com 403 ao tentar criar apontamento')

    // ── ETAPA 3: AUTORIZAÇÃO DA R01 (COMO ENGENHEIRO/APROVADOR) ────────────
    logSection('3. Autorização da R01 + Liberação de Plotagem / QR Code')

    // 3.1 Projetista tenta aprovar -> 403
    const lucasApproveBlocked = await apiJson(`/api/revisions/${encodeURIComponent(r01Id)}/approve`, {
      method: 'POST',
      token: lucasAuth.token,
      body: { comment: 'Tentativa indevida de auto-aprovação' }
    })
    assert.equal(lucasApproveBlocked.status, 403, `Esperado 403 para projetista aprovar, obtido ${lucasApproveBlocked.status}`)
    logStep('3.1 Bloqueio de aprovação do Projetista (403)', 'lucas.projetista@local impedido de aprovar R01 com 403 Forbidden')

    // 3.2 Rafael (Engenheiro/Aprovador) autoriza R01 -> Vigente
    const approveR01 = await apiJson<{ status: string; promotedToCurrent: boolean }>(
      `/api/revisions/${encodeURIComponent(r01Id)}/approve`,
      {
        method: 'POST',
        token: rafaelAuth.token,
        body: { comment: 'Armação e fôrma conferidas. Aprovado para obra.' }
      }
    )
    assert.equal(approveR01.status, 200, `Falha ao aprovar R01: ${JSON.stringify(approveR01.data)}`)
    assert.equal(approveR01.data.status, 'approved', 'R01 deveria ser promovida a approved')
    assert.equal(approveR01.data.promotedToCurrent, true, 'R01 deveria ser promovida a vigente atual')

    // 3.3 Plotagem e QR Code liberados para R01 Vigente
    const plotR01 = await apiJson(`/api/revisions/${encodeURIComponent(r01Id)}/plot`, {
      method: 'POST',
      token: rafaelAuth.token,
      body: { copiesCount: 2, notes: 'Emissão oficial para canteiro — R01' }
    })
    assert.equal(plotR01.status, 201, `Falha ao emitir plotagem R01: ${JSON.stringify(plotR01.data)}`)

    const qrR01 = await apiJson<{ isCurrent: boolean; isObsolete: boolean; status: string }>(
      `/api/qr/${encodeURIComponent(r01QrToken)}`
    )
    assert.equal(qrR01.status, 200)
    assert.equal(qrR01.data.isCurrent, true, 'QR da R01 deve indicar isCurrent = true')
    assert.equal(qrR01.data.isObsolete, false, 'QR da R01 deve indicar isObsolete = false')
    logStep('3.2 Autorização R01 + Plotagem/QR', 'EST-012 • R01 promovida a approved (Vigente); Plotagem emitida (201) e QR vigente validado')

    // ── ETAPA 4: R02 + COMPARAÇÃO + APONTAMENTO @LUCAS + R03 + OBSOLESCÊNCIA
    logSection('4. R02 + Comparação + Apontamento @Lucas + R03 + Obsolescência Automática')

    // 4.1 Lucas envia R02 -> R01 continua Vigente!
    const uploadR02 = await uploadDxfRevision(
      lucasAuth.token,
      docId,
      'EST-012-R02.dxf',
      'R02',
      makeMinimalDxf('EST-012 R02', 145)
    )
    assert.equal(uploadR02.status, 201, `Falha no upload R02: ${JSON.stringify(uploadR02.data)}`)
    const r02Id = uploadR02.data.revision.id

    const submitR02 = await apiJson<{ status: string }>(`/api/revisions/${encodeURIComponent(r02Id)}/submit`, {
      method: 'POST',
      token: lucasAuth.token
    })
    assert.equal(submitR02.status, 200)
    assert.equal(submitR02.data.status, 'in_review')

    const docAfterR02 = await apiJson<{
      document: { current_revision_id: string }
      revisions: Array<{ id: string; rev_label: string; status: string }>
    }>(`/api/documents/${encodeURIComponent(docId)}`, { token: lucasAuth.token })
    assert.equal(docAfterR02.data.document.current_revision_id, r01Id, 'R01 deve continuar sendo a revisão vigente enquanto R02 está in_review')
    assert.equal(docAfterR02.data.revisions.find((r) => r.id === r01Id)?.status, 'approved')
    assert.equal(docAfterR02.data.revisions.find((r) => r.id === r02Id)?.status, 'in_review')
    logStep('4.1 R02 submetida sem afetar R01', 'R02 = in_review enquanto R01 permanece approved (Vigente)')

    // 4.2 Rafael consulta fila/comparação R01 vs R02 e cria apontamento mencionando @Lucas
    const queueRes = await apiJson<{
      queue: Array<{ revision_id: string; previous_revision_id: string | null; previous_rev_label: string | null }>
    }>('/api/approvals/queue', { token: rafaelAuth.token })
    assert.equal(queueRes.status, 200)
    const r02QueueItem = queueRes.data.queue.find((q) => q.revision_id === r02Id)
    assert.ok(r02QueueItem, 'R02 deve aparecer na fila de autorizações de Rafael')
    assert.equal(r02QueueItem.previous_revision_id, r01Id, 'Fila deve referenciar R01 como revisão anterior para comparação')

    const [r01FileRes, r02FileRes] = await Promise.all([
      fetch(`${API_BASE}/api/revisions/${encodeURIComponent(r01Id)}/file`, {
        headers: { Authorization: `Bearer ${rafaelAuth.token}` }
      }),
      fetch(`${API_BASE}/api/revisions/${encodeURIComponent(r02Id)}/file`, {
        headers: { Authorization: `Bearer ${rafaelAuth.token}` }
      })
    ])
    assert.equal(r01FileRes.status, 200, 'Arquivo R01 deve ser acessível para comparação')
    assert.equal(r02FileRes.status, 200, 'Arquivo R02 deve ser acessível para comparação')
    const [r01Bytes, r02Bytes] = await Promise.all([r01FileRes.text(), r02FileRes.text()])
    assert.notEqual(r01Bytes, r02Bytes, 'Conteúdo DXF de R01 e R02 deve diferir na comparação')

    const annCreateRes = await apiJson<{ annotation: { id: string; status: string } }>(
      `/api/revisions/${encodeURIComponent(r02Id)}/annotations`,
      {
        method: 'POST',
        token: rafaelAuth.token,
        body: {
          body: '@Lucas revisar cobrimento nominal do pilar P12 no trecho alterado entre R01 e R02.',
          anchorX: 145.0,
          anchorY: 10.0,
          layerName: 'PILARES',
          mentionedUserIds: [lucasAuth.user.id]
        }
      }
    )
    assert.equal(annCreateRes.status, 201, `Falha ao criar apontamento: ${JSON.stringify(annCreateRes.data)}`)
    const annotationId = annCreateRes.data.annotation.id
    logStep('4.2 Comparação R01 vs R02 + Apontamento @Lucas', `Arquivos comparados e apontamento ${annotationId.slice(0, 8)} criado com @menção`)

    // 4.3 Lucas vê a pendência em /api/me/annotations, responde/resolve e envia R03
    const lucasInbox = await apiJson<{ annotations: Array<{ id: string; revision_id: string }> }>(
      '/api/me/annotations',
      { token: lucasAuth.token }
    )
    assert.equal(lucasInbox.status, 200)
    assert.ok(
      lucasInbox.data.annotations.some((a) => a.id === annotationId),
      'Apontamento com @Lucas deve aparecer em GET /api/me/annotations'
    )

    const resolveAnn = await apiJson<{ annotation: { status: string } }>(
      `/api/annotations/${encodeURIComponent(annotationId)}/status`,
      {
        method: 'PATCH',
        token: lucasAuth.token,
        body: { status: 'resolved', resolutionNote: 'Cobrimento ajustado na R03 conforme NBR 6118.' }
      }
    )
    assert.equal(resolveAnn.status, 200, `Falha ao resolver apontamento: ${JSON.stringify(resolveAnn.data)}`)
    assert.equal(resolveAnn.data.annotation.status, 'resolved')

    const uploadR03 = await uploadDxfRevision(
      lucasAuth.token,
      docId,
      'EST-012-R03.dxf',
      'R03',
      makeMinimalDxf('EST-012 R03 CORRIGIDO', 160)
    )
    assert.equal(uploadR03.status, 201, `Falha no upload R03: ${JSON.stringify(uploadR03.data)}`)
    const r03Id = uploadR03.data.revision.id
    const r03QrToken = uploadR03.data.revision.qr_token

    const submitR03 = await apiJson<{ status: string }>(`/api/revisions/${encodeURIComponent(r03Id)}/submit`, {
      method: 'POST',
      token: lucasAuth.token
    })
    assert.equal(submitR03.status, 200)
    assert.equal(submitR03.data.status, 'in_review')
    logStep('4.3 Tratativa de Apontamento + Envio R03', 'Lucas recebeu @menção, marcou como resolved e submeteu R03 (in_review)')

    // 4.4 Rafael autoriza R03 -> R03 = approved; R01 e R02 = obsolete; audit_logs completos
    const approveR03 = await apiJson<{ status: string; promotedToCurrent: boolean }>(
      `/api/revisions/${encodeURIComponent(r03Id)}/approve`,
      {
        method: 'POST',
        token: rafaelAuth.token,
        body: { comment: 'Correção conferida. R03 liberada como Vigente.' }
      }
    )
    assert.equal(approveR03.status, 200, `Falha ao aprovar R03: ${JSON.stringify(approveR03.data)}`)
    assert.equal(approveR03.data.status, 'approved')

    const docFinal = await apiJson<{
      document: { current_revision_id: string }
      revisions: Array<{ id: string; rev_label: string; status: string }>
    }>(`/api/documents/${encodeURIComponent(docId)}`, { token: rafaelAuth.token })
    assert.equal(docFinal.status, 200)
    assert.equal(docFinal.data.document.current_revision_id, r03Id, 'current_revision_id deve apontar para R03')

    const statusR01 = docFinal.data.revisions.find((r) => r.id === r01Id)?.status
    const statusR02 = docFinal.data.revisions.find((r) => r.id === r02Id)?.status
    const statusR03 = docFinal.data.revisions.find((r) => r.id === r03Id)?.status
    assert.equal(statusR03, 'approved', `R03 deveria ser approved, obtido ${statusR03}`)
    assert.equal(statusR01, 'obsolete', `R01 deveria ser obsolete, obtido ${statusR01}`)
    assert.equal(statusR02, 'obsolete', `R02 deveria ser obsolete, obtido ${statusR02}`)

    const [qrR01After, qrR03After] = await Promise.all([
      apiJson<{ isCurrent: boolean; isObsolete: boolean; currentRevision: { revLabel: string } }>(
        `/api/qr/${encodeURIComponent(r01QrToken)}`
      ),
      apiJson<{ isCurrent: boolean; isObsolete: boolean }>(
        `/api/qr/${encodeURIComponent(r03QrToken)}`
      )
    ])
    assert.equal(qrR01After.data.isObsolete, true, 'QR da R01 deve agora indicar OBSOLETA')
    assert.equal(qrR01After.data.currentRevision.revLabel, 'R03', 'QR da R01 deve apontar R03 como vigente atual')
    assert.equal(qrR03After.data.isCurrent, true, 'QR da R03 deve indicar VIGENTE')
    logStep('4.4 Autorização R03 + Obsolescência Automática', 'R03 = approved (Vigente); R01 = obsolete; R02 = obsolete; QRs consistentes')

    // 4.5 Conferir trilha de auditoria (audit_logs)
    const auditRes = await apiJson<{ logs: Array<{ action: string }> }>(
      `/api/audit-logs?documentId=${encodeURIComponent(docId)}&limit=100`,
      { token: adminToken }
    )
    assert.equal(auditRes.status, 200, 'Falha ao consultar audit_logs')
    const recordedActions = new Set(auditRes.data.logs.map((l) => l.action))
    for (const requiredAction of [
      'REVISION_SUBMITTED',
      'ANNOTATION_CREATED',
      'REVISION_APPROVED',
      'REVISION_OBSOLETED'
    ]) {
      assert.ok(
        recordedActions.has(requiredAction),
        `Evento obrigatório "${requiredAction}" ausente no audit_logs (encontrados: ${Array.from(recordedActions).join(', ')})`
      )
    }
    logStep(
      '4.5 Trilha de Auditoria (audit_logs)',
      `Eventos validados: REVISION_SUBMITTED, ANNOTATION_CREATED, REVISION_APPROVED, REVISION_OBSOLETED (${auditRes.data.logs.length} registros)`
    )

    // ── ETAPA 5: LIMPEZA (CLEANUP) ─────────────────────────────────────────
    logSection('5. Limpeza da Obra Temporária (E2E-TEST-01)')

    // Confirma proteção contra exclusão acidental sem ?force=true quando há Vigentes
    const deleteWithoutForce = await apiJson(`/api/obras/${encodeURIComponent(tempObraId)}`, {
      method: 'DELETE',
      token: adminToken
    })
    assert.equal(
      deleteWithoutForce.status,
      409,
      `DELETE sem ?force=true em obra com Vigentes deveria retornar 409, obtido ${deleteWithoutForce.status}`
    )

    const deleteWithForce = await apiJson<{ deleted: boolean; deletedFilesCount: number }>(
      `/api/obras/${encodeURIComponent(tempObraId)}?force=true`,
      { method: 'DELETE', token: adminToken }
    )
    assert.equal(deleteWithForce.status, 200, `Falha ao excluir obra temporária: ${JSON.stringify(deleteWithForce.data)}`)
    assert.equal(deleteWithForce.data.deleted, true)
    tempObraId = null
    logStep(
      '5.1 Cleanup Seguro & Auditado',
      `Proteção 409 validada; E2E-TEST-01 excluída com ?force=true (${deleteWithForce.data.deletedFilesCount} arquivos físicos removidos)`
    )

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2)
    console.log(
      `\n${GREEN}${BOLD}══════════════════════════════════════════════════════════════════${RESET}`
    )
    console.log(
      `${GREEN}${BOLD}  ✔ TODOS OS PASSOS APROVADOS COM SUCESSO! (${elapsedSec}s)${RESET}`
    )
    console.log(
      `${GREEN}${BOLD}══════════════════════════════════════════════════════════════════${RESET}\n`
    )
  } catch (err) {
    console.error(`\n${RED}${BOLD}✖ FALHA NO TESTE E2E:${RESET}`, err)
    if (tempObraId && adminToken) {
      console.log(`${YELLOW}Tentando limpar obra temporária E2E-TEST-01 (${tempObraId})...${RESET}`)
      await apiJson(`/api/obras/${encodeURIComponent(tempObraId)}?force=true`, {
        method: 'DELETE',
        token: adminToken
      }).catch(() => {})
    }
    process.exitCode = 1
  }
}

void run()
