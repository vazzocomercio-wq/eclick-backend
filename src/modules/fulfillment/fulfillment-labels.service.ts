import { Injectable, Logger, BadRequestException } from '@nestjs/common'
import axios from 'axios'
import { randomUUID } from 'node:crypto'
import { supabaseAdmin } from '../../common/supabase'
import { MercadolivreService } from '../mercadolivre/mercadolivre.service'
import { danfeDaNotaMl, etiquetaComDanfe } from './ml-label-danfe'

export const FULFILLMENT_BUCKET = 'fulfillment-photos'

interface FulfillmentOrderRow {
  id: string
  organization_id: string
  source_type: string
  source_id: string | null
  source_order_ids: string[]
  channel: string | null
  reference: string | null
  customer: Record<string, unknown>
}

export type NotaMlStatus =
  | { status: 'autorizada'; numero: number | string | null; serie: string | null }
  | { status: 'pendente'; situacao: string }
  | { status: 'erro'; erro: string }
  | { status: 'nao_se_aplica'; motivo: string }

export interface LabelResult {
  format: 'ZPL' | 'PDF' | 'PNG' | 'NONE'
  storagePath: string
  trackingCode: string | null
  marketplace: string
  managed?: boolean        // true = envio gerenciado pelo ML (Full) — sem etiqueta
  note?: string
  logisticType?: string
  /** NF-e do envio, emitida pelo emissor do ML (lida da API do ML) */
  nota?: NotaMl
}

export interface NotaMl {
  chave: string
  numero: string
  serie: string
  itens: Array<{ sku: string; description: string | null; qty: number; unit_value: number | null }>
}

export interface LabelOpts {
  testMode?: boolean
  /** trava: sem NF-e autorizada não baixa a etiqueta (settings.nf_antes_da_etiqueta) */
  exigirNota?: boolean
  /** conferência fiscal: itens SEPARADOS (sku → qtd) contra os itens da nota.
   *  Ausente = não confere (tela de Etiquetas, que não passa pela separação). */
  separado?: Map<string, number>
  /** pedidos do mesmo envio (carrinho) — vão impressos no rodapé da etiqueta */
  pedidos?: string[]
  /** código de quem fez a operação (warehouse_operators.operator_code) */
  operador?: string | null
}

/** Normaliza SKU pra comparar nota × separado (mesma regra da conferência fiscal). */
export const skuKey = (s: string) => String(s ?? '').trim().toUpperCase()

/** Compara itens da nota × separado. Devolve as linhas divergentes (vazio = bate). */
export function divergenciasNota(itens: Array<{ sku: string; qty: number }>, separado: Map<string, number>) {
  const nota = new Map<string, number>()
  for (const it of itens) nota.set(skuKey(it.sku), (nota.get(skuKey(it.sku)) ?? 0) + (Number(it.qty) || 0))
  const sep = new Map<string, number>()
  for (const [sku, q] of separado) sep.set(skuKey(sku), (sep.get(skuKey(sku)) ?? 0) + q)
  const out: Array<{ sku: string; nota: number; separado: number }> = []
  for (const sku of new Set([...nota.keys(), ...sep.keys()])) {
    const n = nota.get(sku) ?? 0, s = sep.get(sku) ?? 0
    if (n !== s) out.push({ sku, nota: n, separado: s })
  }
  return out
}

export function mensagemDivergencia(div: Array<{ sku: string; nota: number; separado: number }>) {
  return 'Itens da nota fiscal não batem com o que foi separado — etiqueta NÃO impressa. ' +
    div.map((d) => `${d.sku}: nota ${d.nota} × separado ${d.separado}`).join('; ') +
    '. Confira a caixa; se a nota estiver errada, corrija/cancele a NF e emita de novo.'
}

/** Pedido Mercado Envios Full: o ML cuida do envio, sem etiqueta do vendedor. */
class MlFullManagedError extends Error {
  trackingCode: string | null
  constructor(message: string, trackingCode: string | null) {
    super(message)
    this.trackingCode = trackingCode
  }
}

/**
 * Geração/impressão de etiqueta de envio.
 *  • Marketplace ML → busca a etiqueta real na API do Mercado Livre (PDF) via
 *    o shipment do pedido, e guarda no bucket.
 *  • Loja Própria / B2B (ou se o ML falhar) → gera uma etiqueta ZPL simples
 *    (texto, sem dependência externa) com referência + cliente + itens.
 */
@Injectable()
export class FulfillmentLabelsService {
  private readonly logger = new Logger(FulfillmentLabelsService.name)

  constructor(private readonly mercadolivre: MercadolivreService) {}

  /** Gera/recupera a etiqueta de um pedido. Para ML busca a etiqueta REAL;
   *  pra loja/B2B gera ZPL simples. Pedido ML Full devolve format 'NONE'
   *  (envio gerenciado pelo ML — sem etiqueta do vendedor). */
  async generate(orgId: string, fo: FulfillmentOrderRow, items: Array<{ sku: string; title?: string | null; qty: number }>, opts?: LabelOpts): Promise<LabelResult> {
    if (fo.source_type === 'marketplace' && (fo.channel ?? '') === 'mercadolivre') {
      // Modo teste: NÃO chama a API do ML (baixar a etiqueta real marca o envio como
      // "impresso" lá). Gera ZPL SIMULADO pra exercitar o fluxo sem mandar nada à plataforma.
      if (opts?.testMode) {
        const zpl = await this.generateZplLabel(orgId, fo, items, opts.operador)
        return { ...zpl, note: 'TESTE — etiqueta simulada (modo teste: nada enviado ao Mercado Livre).' }
      }
      try {
        return await this.generateMlLabel(orgId, fo, opts ?? {})
      } catch (e) {
        if (e instanceof MlFullManagedError) {
          return { format: 'NONE', storagePath: '', trackingCode: e.trackingCode, marketplace: 'mercadolivre', managed: true, note: e.message }
        }
        // Pedido ML NÃO cai pra ZPL — uma etiqueta ZPL genérica não é válida no
        // Mercado Livre. Propaga o erro com mensagem clara pro operador.
        throw e
      }
    }
    return this.generateZplLabel(orgId, fo, items, opts?.operador)
  }

  // ── Mercado Livre ──────────────────────────────────────────────────────
  private async generateMlLabel(orgId: string, fo: FulfillmentOrderRow, opts: LabelOpts): Promise<LabelResult> {
    const externalId = fo.source_id
    if (!externalId) throw new BadRequestException('Pedido ML sem external_order_id.')

    // Descobre o seller_id a partir de uma das linhas de `orders`
    let sellerId: number | undefined
    if (fo.source_order_ids?.length) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('seller_id')
        .in('id', fo.source_order_ids)
        .limit(1).maybeSingle()
      const s = (data as { seller_id: number | null } | null)?.seller_id
      if (s) sellerId = Number(s)
    }

    const { token, sellerId: contaMl } = await this.mercadolivre.getTokenForOrg(orgId, sellerId)

    // 1. pega o shipment do pedido
    const orderRes = await axios.get(`https://api.mercadolibre.com/orders/${externalId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const shipmentId = orderRes.data?.shipping?.id
    if (!shipmentId) throw new BadRequestException('Pedido ML sem shipment (sem etiqueta disponível).')

    // 2. shipment: logistic_type + substatus + tracking (1 chamada)
    let logisticType: string | null = null
    let substatus: string | null = null
    let trackingCode: string | null = null
    try {
      const shipRes = await axios.get(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      logisticType = shipRes.data?.logistic_type ?? null
      substatus    = shipRes.data?.substatus ?? null
      trackingCode = shipRes.data?.tracking_number ?? null
    } catch { /* best-effort */ }

    // GUARD: Mercado Envios Full — o ML cuida do envio, NÃO há etiqueta pro
    // vendedor. (Módulo dedicado no roadmap F13.) Não tenta buscar etiqueta.
    if (logisticType === 'fulfillment') {
      throw new MlFullManagedError('Pedido Mercado Envios Full — envio gerenciado pelo ML, sem etiqueta pra imprimir.', trackingCode)
    }

    // 3. NF-e do envio (emissor do ML) — ANTES de baixar a etiqueta: baixar marca
    //    o envio como impresso no ML, então a trava tem de vir primeiro.
    const nf = await this.notaDoEnvioMl(token, contaMl, shipmentId)
    const danfe = nf ? danfeDaNotaMl(nf) : null
    if (opts.exigirNota && !danfe) {
      const st = nf?.status ? ` (situação no ML: ${nf.status})` : ''
      throw new BadRequestException(`Nota fiscal ainda não autorizada no Mercado Livre${st} — etiqueta NÃO impressa. Emita a NF-e do pedido no Mercado Livre (Vendas → Notas fiscais) e imprima de novo.`)
    }
    const nota: NotaMl | undefined = danfe ? {
      chave: danfe.chave, numero: danfe.numero, serie: danfe.serie,
      itens: ((nf?.items ?? []) as Array<Record<string, any>>).map((i) => ({
        sku: String(i.attributes?.sku ?? ''),
        description: (i.product_name as string | undefined) ?? null,
        qty: Number(i.quantity) || 0,
        unit_value: Number(i.quantity) ? Math.round((Number(i.total_amount) / Number(i.quantity)) * 100) / 100 : null,
      })),
    } : undefined

    // 4. conferência fiscal: itens da nota × separado (só quando passou pela separação)
    if (opts.separado && nota) {
      if (nota.itens.some((i) => !i.sku)) {
        this.logger.warn(`[labels] envio ${shipmentId}: item da nota sem SKU — conferência fiscal pulada`)
      } else {
        const div = divergenciasNota(nota.itens, opts.separado)
        if (div.length) throw new BadRequestException(mensagemDivergencia(div))
      }
    }

    // 5. baixa a etiqueta PDF (Flex/Coletas/XD/Drop-off têm etiqueta do vendedor)
    let labelRes
    try {
      labelRes = await axios.get(
        `https://api.mercadolibre.com/shipment_labels?shipment_ids=${shipmentId}&response_type=pdf`,
        { headers: { Authorization: `Bearer ${token}` }, responseType: 'arraybuffer' },
      )
    } catch (e) {
      const status = (e as { response?: { status?: number } })?.response?.status
      throw new BadRequestException(`Etiqueta ML indisponível${substatus ? ` (status do envio: ${substatus})` : ''}${status ? ` [HTTP ${status}]` : ''}. Confirme que o envio está pronto para impressão.`)
    }
    // 6. etiqueta ÚNICA: o PDF do ML vem com 2 páginas (etiqueta + DANFE) e
    //    gastava 2 etiquetas → 1 página 100x150 com o DANFE no rodapé
    //    (ver ml-label-danfe.ts). Falhou a montagem → PDF original do ML.
    let buffer = Buffer.from(labelRes.data)
    if (danfe) {
      try {
        buffer = await etiquetaComDanfe(buffer, danfe, {
          pedidos: [externalId, ...(opts.pedidos ?? [])],
          pacote: orderRes.data?.pack_id ? String(orderRes.data.pack_id) : null,
          operador: opts.operador,
        })
      } catch (e) {
        this.logger.warn(`[labels] envio ${shipmentId}: DANFE não juntado (${(e as Error).message}) — etiqueta ML original`)
      }
    }
    const storagePath = `${orgId}/labels/${randomUUID()}.pdf`
    const { error } = await supabaseAdmin.storage
      .from(FULFILLMENT_BUCKET)
      .upload(storagePath, buffer, { contentType: 'application/pdf', upsert: false })
    if (error) throw new BadRequestException(`Falha ao salvar etiqueta: ${error.message}`)

    return { format: 'PDF', storagePath, trackingCode, marketplace: 'mercadolivre', logisticType: logisticType ?? undefined, nota }
  }

  /** Manda o EMISSOR DO ML (Faturador) emitir a NF-e do pedido e devolve a situação.
   *  Idempotente: consulta antes (GET /users/{s}/invoices/orders/{id}) e só pede a
   *  emissão (POST /users/{s}/invoices/orders {orders:[...]}) se ainda não existe
   *  nota — carrinho manda TODOS os pedidos do pack (1 nota só). A autorização da
   *  SEFAZ é assíncrona: 'pendente' = chamar de novo em alguns segundos. */
  async emitirNotaMl(orgId: string, fo: FulfillmentOrderRow, opts?: { soConsultar?: boolean }): Promise<NotaMlStatus> {
    const externalId = fo.source_id
    if (!externalId) return { status: 'erro', erro: 'Pedido ML sem número do pedido.' }
    // conta (seller) + pedidos do mesmo carrinho
    const { data: base } = await supabaseAdmin.from('orders')
      .select('seller_id, pack_id:raw_data->>pack_id').eq('organization_id', orgId).eq('external_order_id', externalId).limit(1).maybeSingle()
    const b = base as { seller_id: number | null; pack_id: string | null } | null
    let pedidos = [externalId]
    if (b?.pack_id) {
      const { data: irmaos } = await supabaseAdmin.from('orders').select('external_order_id')
        .eq('organization_id', orgId).eq('raw_data->>pack_id', b.pack_id)
      const ids = [...new Set(((irmaos ?? []) as Array<{ external_order_id: string }>).map((r) => String(r.external_order_id)))]
      if (ids.length) pedidos = ids
    }
    const { token, sellerId } = await this.mercadolivre.getTokenForOrg(orgId, b?.seller_id ? Number(b.seller_id) : undefined)
    const H = { Authorization: `Bearer ${token}` }
    const ler = (d: Record<string, any> | null): NotaMlStatus | null => {
      if (!d || !d.status) return null
      const st = String(d.status)
      if (st === 'authorized') return { status: 'autorizada', numero: d.invoice_number ?? null, serie: d.invoice_series ?? null }
      if (['rejected', 'error', 'cancelled', 'canceled', 'denied'].includes(st)) {
        const errs = Array.isArray(d.errors) ? d.errors.map((e: any) => e?.message ?? e?.code ?? JSON.stringify(e)).join('; ') : ''
        return { status: 'erro', erro: `Nota ${st} no ML${errs ? `: ${errs}` : ''}` }
      }
      return { status: 'pendente', situacao: st }
    }
    // 1. já existe nota pra algum pedido do carrinho?
    for (const id of pedidos) {
      try {
        const { data } = await axios.get(`https://api.mercadolibre.com/users/${sellerId}/invoices/orders/${id}`, { headers: H, timeout: 15_000 })
        const r = ler(data as Record<string, any>)
        if (r) return r
      } catch (e) {
        const st = (e as { response?: { status?: number } })?.response?.status
        if (st !== 404) return { status: 'erro', erro: `Não consegui consultar a nota no ML (HTTP ${st ?? '?'}).` }
      }
    }
    // rotina de conferência: só LÊ — nunca emite documento fiscal por conta própria
    if (opts?.soConsultar) return { status: 'pendente', situacao: 'nao_emitida' }
    // 2. não existe → pede a emissão ao Faturador do ML
    try {
      const { data } = await axios.post(`https://api.mercadolibre.com/users/${sellerId}/invoices/orders`,
        { orders: pedidos.map((p) => Number(p)) }, { headers: { ...H, 'Content-Type': 'application/json' }, timeout: 30_000 })
      this.logger.log(`[nf-ml] emissão pedida pedido=${externalId} (${pedidos.length} no carrinho) → ${(data as any)?.status ?? 'ok'}`)
      return ler(data as Record<string, any>) ?? { status: 'pendente', situacao: 'solicitada' }
    } catch (e) {
      const resp = (e as { response?: { status?: number; data?: any } })?.response
      const d = resp?.data ?? {}
      const causa = Array.isArray(d.cause) ? d.cause.map((c: any) => c?.message ?? c).join('; ') : ''
      const msg = [d.message, causa].filter(Boolean).join(' — ') || (e as Error).message
      this.logger.warn(`[nf-ml] emissão pedido=${externalId} falhou HTTP ${resp?.status ?? '?'}: ${JSON.stringify(d).slice(0, 400)}`)
      return { status: 'erro', erro: `O ML recusou a emissão da nota: ${msg}` }
    }
  }

  /** NF-e do envio no emissor do ML (GET /users/{seller}/invoices/shipments/{id}).
   *  404 = nenhuma nota emitida ainda → null. Outra falha → null + log (a trava
   *  decide se segue). */
  private async notaDoEnvioMl(token: string, sellerId: number, shipmentId: string | number): Promise<Record<string, any> | null> {
    try {
      const { data } = await axios.get(
        `https://api.mercadolibre.com/users/${sellerId}/invoices/shipments/${shipmentId}`,
        { headers: { Authorization: `Bearer ${token}` }, timeout: 15_000 },
      )
      return (data ?? null) as Record<string, any> | null
    } catch (e) {
      const status = (e as { response?: { status?: number } })?.response?.status
      if (status !== 404) this.logger.warn(`[labels] envio ${shipmentId}: nota do ML indisponível (${status ? `HTTP ${status}` : (e as Error).message})`)
      return null
    }
  }

  // ── Fallback ZPL (loja própria / b2b / erro ML) ─────────────────────────
  private async generateZplLabel(orgId: string, fo: FulfillmentOrderRow, items: Array<{ sku: string; title?: string | null; qty: number }>, operador?: string | null): Promise<{
    format: 'ZPL'; storagePath: string; trackingCode: null; marketplace: string
  }> {
    const customerName = String((fo.customer as { name?: string })?.name ?? 'Cliente')
    const ref = fo.reference ?? fo.source_id ?? fo.id.slice(0, 8)
    const zpl = buildZpl({ ref, customerName, channel: fo.channel ?? fo.source_type, items, operador })
    const buffer = Buffer.from(zpl, 'utf8')
    const storagePath = `${orgId}/labels/${randomUUID()}.zpl`
    const { error } = await supabaseAdmin.storage
      .from(FULFILLMENT_BUCKET)
      .upload(storagePath, buffer, { contentType: 'text/plain', upsert: false })
    if (error) throw new BadRequestException(`Falha ao salvar etiqueta: ${error.message}`)
    return { format: 'ZPL', storagePath, trackingCode: null, marketplace: fo.channel ?? fo.source_type }
  }

  /** Signed URL pra abrir a etiqueta (bucket privado). */
  async signedUrl(storagePath: string, ttlSeconds = 600): Promise<string | null> {
    const { data } = await supabaseAdmin.storage
      .from(FULFILLMENT_BUCKET)
      .createSignedUrl(storagePath, ttlSeconds)
    return data?.signedUrl ?? null
  }

  /** Conteúdo da etiqueta em base64 — a tela de Etiquetas manda direto pra
   *  impressora térmica (QZ Tray) sem abrir o PDF. */
  async fileBase64(storagePath: string): Promise<string | null> {
    const { data } = await supabaseAdmin.storage.from(FULFILLMENT_BUCKET).download(storagePath)
    if (!data) return null
    return Buffer.from(await data.arrayBuffer()).toString('base64')
  }

  /** Situação AO VIVO de vários envios ML de uma conta (status/substatus/prazo).
   *  O `orders` sincronizado atrasa em relação ao ML — pra decidir se a etiqueta
   *  está disponível a fonte tem de ser o /shipments. Envio que falhar na
   *  consulta simplesmente não volta no mapa. */
  async mlShipments(orgId: string, sellerId: number, shipmentIds: string[]): Promise<Map<string, MlShipmentStatus>> {
    const out = new Map<string, MlShipmentStatus>()
    if (shipmentIds.length === 0) return out
    const { token } = await this.mercadolivre.getTokenForOrg(orgId, sellerId)
    const pick = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
    const fila = [...shipmentIds]
    const worker = async () => {
      for (let id = fila.shift(); id; id = fila.shift()) {
        try {
          const { data: d } = await axios.get(`https://api.mercadolibre.com/shipments/${id}`, {
            headers: { Authorization: `Bearer ${token}`, 'x-format-new': 'true' },
            timeout: 15_000,
          })
          const status = pick(d?.status)
          let handlingDeadline = pick(d?.lead_time?.estimated_handling_limit?.date)
          // envio por agência (xd_drop_off) não traz o limite no lead_time — o
          // "despachar até" impresso na etiqueta vem do /sla
          // envio retido pelo ML (pending/buffered) também: o prazo muda quando o ML adia
          if (!handlingDeadline && (status === 'ready_to_ship' || status === 'pending')) handlingDeadline = await mlSlaDate(token, id)
          out.set(id, {
            status,
            substatus: pick(d?.substatus),
            // com x-format-new o tipo vem em logistic.type; no formato antigo, logistic_type
            logisticType: pick(d?.logistic_type) ?? pick(d?.logistic?.type),
            handlingDeadline,
            trackingCode: pick(d?.tracking_number),
          })
        } catch (e) {
          this.logger.warn(`[labels] shipment ${id} falhou: ${(e as Error).message}`)
        }
      }
    }
    // 6 em paralelo: rápido o bastante pra ~50 envios sem esbarrar no rate limit do ML
    await Promise.all(Array.from({ length: Math.min(6, fila.length) }, worker))
    return out
  }
}

/** Prazo de despacho do envio ML (GET /shipments/:id/sla → expected_date). Best-effort. */
export async function mlSlaDate(token: string, shipmentId: string): Promise<string | null> {
  try {
    const { data } = await axios.get(`https://api.mercadolibre.com/shipments/${shipmentId}/sla`, {
      headers: { Authorization: `Bearer ${token}` }, timeout: 10_000,
    })
    return typeof data?.expected_date === 'string' && data.expected_date ? data.expected_date : null
  } catch {
    return null
  }
}

export interface MlShipmentStatus {
  status: string | null
  substatus: string | null
  logisticType: string | null
  handlingDeadline: string | null
  trackingCode: string | null
}

function buildZpl(input: {
  ref: string; customerName: string; channel: string
  items: Array<{ sku: string; title?: string | null; qty: number }>
  operador?: string | null
}): string {
  const lines: string[] = []
  lines.push('^XA')
  lines.push('^CF0,40')
  lines.push(`^FO40,40^FD${esc(input.channel.toUpperCase())} - Pedido ${esc(input.ref)}^FS`)
  lines.push('^CF0,28')
  lines.push(`^FO40,100^FD${esc(input.customerName)}^FS`)
  let y = 150
  for (const it of input.items.slice(0, 12)) {
    lines.push(`^FO40,${y}^FD${it.qty}x ${esc(it.sku)} ${esc((it.title ?? '').slice(0, 30))}^FS`)
    y += 40
  }
  // código de barras com a referência do pedido
  lines.push(`^FO40,${y + 20}^BY2^BCN,100,Y,N,N^FD${esc(input.ref)}^FS`)
  // código do operador: vertical, na margem direita (100 mm = 800 pontos)
  if (input.operador) lines.push(`^FO750,300^A0B,36,36^FDOPERADOR ${esc(input.operador)}^FS`)
  lines.push('^XZ')
  return lines.join('\n')
}

function esc(s: string): string {
  return String(s).replace(/[\^~]/g, ' ')
}
