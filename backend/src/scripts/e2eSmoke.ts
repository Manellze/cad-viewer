import assert from 'node:assert/strict'
import { buildApp } from '../app.js'
import { closePool, query } from '../db/pool.js'

const SAMPLE_DXF = [
  '0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1015', '0', 'ENDSEC',
  '0', 'SECTION', '2', 'ENTITIES',
  '0', 'LINE', '8', '0', '10', '0', '20', '0', '30', '0', '11', '100', '21', '0', '31', '0',
  '0', 'ENDSEC', '0', 'EOF', ''
].join('\n')

function buildMultipartDxf(filename: string, content: string): {
  boundary: string
  payload: Buffer
} {
  const boundary = '----AccadE2EBoundary987654'
  const body = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="file"; filename="${filename}"`,
    'Content-Type: application/octet-stream',
    '',
    content,
    `--${boundary}--`,
    ''
  ].join('\r\n')
  return { boundary, payload: Buffer.from(body, 'utf8') }
}

async function run(): Promise<void> {
  const app = await buildApp()

  const login = async (email: string): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Accad@123' }
    })
    assert.equal(res.statusCode, 200, `Login falhou para ${email}: ${res.body}`)
    const data = res.json<{ token: string }>()
    return data.token
  }

  try {
    const projToken = await login('projetista@accad.local')
    const verifToken = await login('verificador@accad.local')
    const aprovToken = await login('aprovador@accad.local')
    const leitorToken = await login('leitor@accad.local')

    // 0. /api/auth/me + bloqueio RBAC (leitor não pode criar documento)
    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${projToken}` }
    })
    assert.equal(meRes.statusCode, 200)
    assert.equal(meRes.json<{ user: { role: string } }>().user.role, 'projetista')

    // 1. Obter obra e disciplina do seed
    const obrasRes = await app.inject({
      method: 'GET',
      url: '/api/obras',
      headers: { authorization: `Bearer ${projToken}` }
    })
    assert.equal(obrasRes.statusCode, 200)
    const obraId = obrasRes.json<{ obras: Array<{ id: string }> }>().obras[0].id

    const discRes = await app.inject({
      method: 'GET',
      url: '/api/disciplines',
      headers: { authorization: `Bearer ${projToken}` }
    })
    assert.equal(discRes.statusCode, 200)
    const arqId = discRes
      .json<{ disciplines: Array<{ id: string; code: string }> }>()
      .disciplines.find((d) => d.code === 'ARQ')!.id

    // 2. Criar documento único para o teste (e confirmar 403 para leitor)
    const docCode = `ARQ-E2E-${Date.now()}`
    const forbiddenDoc = await app.inject({
      method: 'POST',
      url: `/api/obras/${obraId}/documents`,
      headers: { authorization: `Bearer ${leitorToken}` },
      payload: { disciplineId: arqId, code: `${docCode}-DENY`, title: 'Sem permissão' }
    })
    assert.equal(forbiddenDoc.statusCode, 403)

    const docRes = await app.inject({
      method: 'POST',
      url: `/api/obras/${obraId}/documents`,
      headers: { authorization: `Bearer ${projToken}` },
      payload: { disciplineId: arqId, code: docCode, title: 'Planta Térreo E2E' }
    })
    assert.equal(docRes.statusCode, 201, docRes.body)
    const docId = docRes.json<{ document: { id: string } }>().document.id

    // 3. Upload R00 -> Submit -> Approve (verificador -> aprovador)
    const mp0 = buildMultipartDxf('planta-r00.dxf', SAMPLE_DXF)
    const r00Res = await app.inject({
      method: 'POST',
      url: `/api/documents/${docId}/revisions`,
      headers: {
        authorization: `Bearer ${projToken}`,
        'content-type': `multipart/form-data; boundary=${mp0.boundary}`
      },
      payload: mp0.payload
    })
    assert.equal(r00Res.statusCode, 201, r00Res.body)
    const r00 = r00Res.json<{ revision: { id: string; rev_label: string; qr_token: string } }>().revision
    assert.equal(r00.rev_label, 'R00')

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/revisions/${r00.id}/submit`,
          headers: { authorization: `Bearer ${projToken}` }
        })
      ).statusCode,
      200
    )

    // Verificar fila de aprovação do verificador + teste de rejeição e reenvio
    const queueRes = await app.inject({
      method: 'GET',
      url: '/api/approvals/queue',
      headers: { authorization: `Bearer ${verifToken}` }
    })
    assert.equal(queueRes.statusCode, 200)
    assert.ok(
      queueRes
        .json<{ queue: Array<{ revision_id: string }> }>()
        .queue.some((item) => item.revision_id === r00.id)
    )

    const rejectRes = await app.inject({
      method: 'POST',
      url: `/api/revisions/${r00.id}/reject`,
      headers: { authorization: `Bearer ${verifToken}` },
      payload: { comment: 'Ajustar cota do eixo A.' }
    })
    assert.equal(rejectRes.statusCode, 200)
    assert.equal(rejectRes.json<{ status: string }>().status, 'rejected')

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/revisions/${r00.id}/submit`,
          headers: { authorization: `Bearer ${projToken}` }
        })
      ).statusCode,
      200
    )

    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/revisions/${r00.id}/approve`,
          headers: { authorization: `Bearer ${verifToken}` },
          payload: { comment: 'Verificação técnica OK.' }
        })
      ).statusCode,
      200
    )

    const r00Final = await app.inject({
      method: 'POST',
      url: `/api/revisions/${r00.id}/approve`,
      headers: { authorization: `Bearer ${aprovToken}` },
      payload: { comment: 'Aprovada para execução.' }
    })
    assert.equal(r00Final.statusCode, 200)
    assert.equal(r00Final.json<{ status: string }>().status, 'approved')

    // 4. Upload R01 -> Submit -> Approve -> R00 deve virar OBSOLETE automaticamente
    const mp1 = buildMultipartDxf('planta-r01.dxf', `${SAMPLE_DXF}\n`)
    const r01Res = await app.inject({
      method: 'POST',
      url: `/api/documents/${docId}/revisions`,
      headers: {
        authorization: `Bearer ${projToken}`,
        'content-type': `multipart/form-data; boundary=${mp1.boundary}`
      },
      payload: mp1.payload
    })
    assert.equal(r01Res.statusCode, 201, r01Res.body)
    const r01 = r01Res.json<{ revision: { id: string; rev_label: string; qr_token: string } }>().revision
    assert.equal(r01.rev_label, 'R01')

    await app.inject({
      method: 'POST',
      url: `/api/revisions/${r01.id}/submit`,
      headers: { authorization: `Bearer ${projToken}` }
    })
    await app.inject({
      method: 'POST',
      url: `/api/revisions/${r01.id}/approve`,
      headers: { authorization: `Bearer ${verifToken}` },
      payload: { comment: 'R01 conferida.' }
    })
    const r01Final = await app.inject({
      method: 'POST',
      url: `/api/revisions/${r01.id}/approve`,
      headers: { authorization: `Bearer ${aprovToken}` },
      payload: { comment: 'R01 vigente.' }
    })
    assert.equal(r01Final.statusCode, 200)
    const r01FinalBody = r01Final.json<{
      status: string
      promotedToCurrent: boolean
      obsoletedRevision: { id: string; rev_label: string } | null
      notificationsSent: number
    }>()
    assert.equal(r01FinalBody.status, 'approved')
    assert.equal(r01FinalBody.promotedToCurrent, true)
    assert.equal(r01FinalBody.obsoletedRevision?.id, r00.id)
    assert.ok(r01FinalBody.notificationsSent >= 1)

    // 5. Consulta QR Code da R00 (obsoleta) e da R01 (vigente)
    const qrR00 = await app.inject({ method: 'GET', url: `/api/qr/${r00.qr_token}` })
    assert.equal(qrR00.statusCode, 200)
    const qrR00Body = qrR00.json<{
      valid: boolean
      status: string
      isObsolete: boolean
      currentRevision: { revLabel: string } | null
    }>()
    assert.equal(qrR00Body.valid, false)
    assert.equal(qrR00Body.status, 'OBSOLETA')
    assert.equal(qrR00Body.isObsolete, true)
    assert.equal(qrR00Body.currentRevision?.revLabel, 'R01')

    const qrR01 = await app.inject({ method: 'GET', url: `/api/qr/${r01.qr_token}` })
    assert.equal(qrR01.statusCode, 200)
    const qrR01Body = qrR01.json<{ valid: boolean; status: string; isCurrent: boolean }>()
    assert.equal(qrR01Body.valid, true)
    assert.equal(qrR01Body.status, 'VIGENTE')
    assert.equal(qrR01Body.isCurrent, true)

    // 5b. Download da R01 com SHA-256 + apontamento com @menção + status + distribuição + plotagem
    const dlRes = await app.inject({
      method: 'GET',
      url: `/api/revisions/${r01.id}/download`,
      headers: { authorization: `Bearer ${leitorToken}` }
    })
    assert.equal(dlRes.statusCode, 200)
    assert.ok(dlRes.headers['x-file-sha256'])

    const annCreate = await app.inject({
      method: 'POST',
      url: `/api/revisions/${r01.id}/annotations`,
      headers: { authorization: `Bearer ${verifToken}` },
      payload: {
        body: 'Conferir abertura da porta com @projetista@accad.local',
        anchorX: 120.5,
        anchorY: 45.25,
        layerName: 'PAREDES'
      }
    })
    assert.equal(annCreate.statusCode, 201, annCreate.body)
    const annId = annCreate.json<{ annotation: { id: string }; mentions: Array<{ email: string }> }>()
    assert.equal(annId.mentions.length, 1)

    const annList = await app.inject({
      method: 'GET',
      url: `/api/revisions/${r01.id}/annotations`,
      headers: { authorization: `Bearer ${projToken}` }
    })
    assert.equal(annList.statusCode, 200)
    assert.ok(annList.json<{ annotations: unknown[] }>().annotations.length >= 1)

    const annPatch = await app.inject({
      method: 'PATCH',
      url: `/api/annotations/${annId.annotation.id}/status`,
      headers: { authorization: `Bearer ${projToken}` },
      payload: { status: 'resolved' }
    })
    assert.equal(annPatch.statusCode, 200)
    assert.equal(annPatch.json<{ annotation: { status: string } }>().annotation.status, 'resolved')

    const distGet = await app.inject({
      method: 'GET',
      url: `/api/obras/${obraId}/distribution`,
      headers: { authorization: `Bearer ${aprovToken}` }
    })
    assert.equal(distGet.statusCode, 200)

    const distPost = await app.inject({
      method: 'POST',
      url: `/api/obras/${obraId}/distribution`,
      headers: { authorization: `Bearer ${aprovToken}` },
      payload: {
        disciplineId: arqId,
        recipientName: 'Mestre de Obras',
        recipientEmail: `mestre.${Date.now()}@accad.local`,
        roleLabel: 'obra',
        notifyOnObsolete: true
      }
    })
    assert.equal(distPost.statusCode, 201, distPost.body)

    const plotRes = await app.inject({
      method: 'POST',
      url: `/api/revisions/${r01.id}/plot`,
      headers: { authorization: `Bearer ${aprovToken}` },
      payload: { copiesCount: 3, notes: 'Emissão para canteiro — bloco A' }
    })
    assert.equal(plotRes.statusCode, 201, plotRes.body)
    assert.ok(plotRes.json<{ emission: { qr_payload_url: string } }>().emission.qr_payload_url.includes(r01.qr_token))

    // 6. Verificar audit_logs filtrados por document_id
    const auditRes = await app.inject({
      method: 'GET',
      url: `/api/audit-logs?document_id=${docId}`,
      headers: { authorization: `Bearer ${aprovToken}` }
    })
    assert.equal(auditRes.statusCode, 200)
    const actions = auditRes.json<{ logs: Array<{ action: string }> }>().logs.map((l) => l.action)
    assert.ok(actions.includes('REVISION_REJECTED'))
    assert.ok(actions.includes('REVISION_OBSOLETED'))
    assert.ok(actions.includes('REVISION_APPROVED'))
    assert.ok(actions.includes('REVISION_DOWNLOADED'))
    assert.ok(actions.includes('ANNOTATION_CREATED'))
    assert.ok(actions.includes('ANNOTATION_STATUS_UPDATED'))
    assert.ok(actions.includes('PLOT_EMITTED'))
    assert.ok(actions.includes('QR_CHECKED'))

    // 7. Logout revoga o token imediatamente (próxima chamada retorna 401)
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { authorization: `Bearer ${leitorToken}` }
    })
    assert.equal(logoutRes.statusCode, 200)
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${leitorToken}` }
    })
    assert.equal(afterLogout.statusCode, 401)

    // 8. Confirmar imutabilidade de audit_logs no banco (trigger deve bloquear DELETE)
    let deleteBlocked = false
    try {
      await query('DELETE FROM audit_logs WHERE document_id = $1', [docId])
    } catch {
      deleteBlocked = true
    }
    assert.equal(deleteBlocked, true, 'audit_logs deveria bloquear DELETE via trigger')

    console.log('[e2eSmoke] Todos os fluxos validados com sucesso!')
  } finally {
    await app.close()
    await closePool()
  }
}

run().catch((err) => {
  console.error('[e2eSmoke] Falha na validação:', err)
  process.exitCode = 1
})
