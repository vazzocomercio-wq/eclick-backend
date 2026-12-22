import { Injectable, Logger, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common'
import { supabaseAdmin } from '../../common/supabase'
import { FulfillmentAiService } from './fulfillment-ai.service'
import { FulfillmentLabelsService, FULFILLMENT_BUCKET, divergenciasNota, mensagemDivergencia, type MlShipmentStatus, type LabelResult, type NotaMlStatus } from './fulfillment-labels.service'
import { FulfillmentAccountsService, type PlatformTiming } from './fulfillment-accounts.service'
import { FulfillmentLocationsService } from './fulfillment-locations.service'
import { computePickProfile } from './fulfillment-carts.service'
import {
  DEFAULT_FULFILLMENT_SETTINGS, fluxoFiscal,
  type ActionType, type FulfillmentSettings, type SeedItem, type SourceType,
  type DamageSeverity, type DamageResolution, type OperatorRole, type BoardCard,
} from './fulfillment.types'

/**
 * F12 Fulfillment — core operacional do CD.
 *
 * Objetivo: eliminar erro de separação via bipagem obrigatória (SKU/EAN/QR) +
 * dupla checagem (pick → pack) + log auditável de TODA ação (operator_actions).
 *
 * Trabalha sobre a camada UNIFICADA `fulfillment_orders` (abstrai marketplace /
 * loja própria / b2b). Multi-tenant: tudo filtra organization_id.
 */
@Injectable()
export class FulfillmentService {
  private readonly logger = new Logger(FulfillmentService.name)

  constructor(
    private readonly ai: FulfillmentAiService,
    private readonly labels: FulfillmentLabelsService,
    private readonly accounts: FulfillmentAccountsService,
    private readonly locations: FulfillmentLocationsService,
  ) {}

  // ════════════════════════════════════════════════════════════════════
  // SETTINGS + WAREHOUSES
  // ════════════════════════════════════════════════════════════════════

  async getSettings(orgId: string): Promise<FulfillmentSettings> {
    const { data } = await supabaseAdmin
      .from('fulfillment_settings').select('*').eq('organization_id', orgId).maybeSingle()
    if (!data) return { organization_id: orgId, ...DEFAULT_FULFILLMENT_SETTINGS }
    return data as unknown as FulfillmentSettings
  }

  async updateSettings(orgId: string, patch: Partial<FulfillmentSettings>): Promise<FulfillmentSettings> {
    // Virada: ao LIGAR a auto-ingestão, grava a data de corte — pedido pago antes
    // dela segue pelo processo antigo e não inunda a fila (reconciliação puxa 3 dias).
    const atual = await this.getSettings(orgId)
    if (patch.auto_ingest_enabled === true && !atual.auto_ingest_enabled) {
      const virada = (patch.settings as { auto_ingest_since?: unknown } | undefined)?.auto_ingest_since
      patch = { ...patch, settings: { ...(patch.settings ?? {}), auto_ingest_since: typeof virada === 'string' ? virada : new Date().toISOString() } }
    }
    const row = {
      organization_id:              orgId,
      ai_damage_triage_enabled:     patch.ai_damage_triage_enabled,
      ai_pack_verification_enabled: patch.ai_pack_verification_enabled,
      ai_smart_queue_enabled:       patch.ai_smart_queue_enabled,
      photo_required_always:        patch.photo_required_always,
      photo_required_above_cents:   patch.photo_required_above_cents,
      photo_required_vip_channels:  patch.photo_required_vip_channels,
      auto_ingest_enabled:          patch.auto_ingest_enabled,
      auto_ingest_sources:          patch.auto_ingest_sources,
      default_warehouse_id:         patch.default_warehouse_id,
      enforce_roles:                patch.enforce_roles,
      default_sla_hours:            patch.default_sla_hours,
      // chaves extras (test_mode, nf_antes_da_etiqueta, emissor_nf_ml…) — MESCLA
      // com o que já existe: a tela manda só o que mudou
      settings: patch.settings && typeof patch.settings === 'object'
        ? { ...(atual.settings ?? {}), ...patch.settings }
        : undefined,
      updated_at:                   new Date().toISOString(),
    }
    Object.keys(row).forEach((k) => (row as Record<string, unknown>)[k] === undefined && delete (row as Record<string, unknown>)[k])
    const { error } = await supabaseAdmin
      .from('fulfillment_settings').upsert(row, { onConflict: 'organization_id' })
    if (error) throw new BadRequestException(`Erro ao salvar config: ${error.message}`)
    return this.getSettings(orgId)
  }

  async listWarehouses(orgId: string) {
    const { data } = await supabaseAdmin
      .from('warehouses').select('*').eq('organization_id', orgId)
      .order('created_at', { ascending: true })
    return data ?? []
  }

  async createWarehouse(orgId: string, input: { name: string; code: string; address?: Record<string, unknown> }) {
    if (!input?.name?.trim() || !input?.code?.trim()) throw new BadRequestException('Nome e código do CD são obrigatórios.')
    const { data, error } = await supabaseAdmin
      .from('warehouses')
      .insert({ organization_id: orgId, name: input.name.trim(), code: input.code.trim(), address: input.address ?? null })
      .select('*').maybeSingle()
    if (error) throw new BadRequestException(`Erro ao criar CD: ${error.message}`)
    return data
  }

  private async resolveWarehouse(orgId: string, warehouseId?: string): Promise<string> {
    if (warehouseId) {
      const { data } = await supabaseAdmin
        .from('warehouses').select('id').eq('id', warehouseId).eq('organization_id', orgId).maybeSingle()
      if (!data) throw new NotFoundException('CD (warehouse) não encontrado nesta org.')
      return warehouseId
    }
    // CD padrão das configs (se válido p/ a org)
    const settings = await this.getSettings(orgId)
    if (settings.default_warehouse_id) {
      const { data: def } = await supabaseAdmin
        .from('warehouses').select('id').eq('id', settings.default_warehouse_id).eq('organization_id', orgId).maybeSingle()
      if (def) return (def as { id: string }).id
    }
    const { data } = await supabaseAdmin
      .from('warehouses').select('id').eq('organization_id', orgId).eq('is_active', true)
      .order('created_at', { ascending: true }).limit(1).maybeSingle()
    if (!data) throw new BadRequestException('Nenhum CD cadastrado. Crie um centro de distribuição antes de separar.')
    return (data as { id: string }).id
  }

  // ════════════════════════════════════════════════════════════════════
  // SEED — ingere um pedido (qualquer origem) → fulfillment_order + tasks
  // ════════════════════════════════════════════════════════════════════

  async seed(orgId: string, input: {
    source: SourceType
    warehouseId?: string
    orderId?: string            // orders.id (marketplace) OU storefront_orders.id
    externalOrderId?: string    // external_order_id do ML
    customer?: Record<string, unknown>
    items?: SeedItem[]          // obrigatório p/ b2b
    channel?: string
  }): Promise<{ ok: true; fulfillmentOrderId: string; pickTasks: number; created: boolean }> {
    const warehouseId = await this.resolveWarehouse(orgId, input.warehouseId)
    const settings = await this.getSettings(orgId)

    let sourceId: string | null = null
    let channel = input.channel ?? null
    let reference: string | null = null
    let customer: Record<string, unknown> = input.customer ?? {}
    let items: SeedItem[] = []
    let sourceOrderIds: string[] = []
    let totalCents: number | null = null
    let sellerId: number | null = null         // conta ML (Onda A)
    let channelAccountId: string | null = null // conta Shopee/TikTok (shop_id) (Onda A)
    let storeSlug: string | null = null        // conta loja própria (Onda A)

    if (input.source === 'marketplace') {
      const externalId = input.externalOrderId
        ?? await this.lookupExternalId(orgId, input.orderId)
      if (!externalId) throw new BadRequestException('Informe externalOrderId ou orderId do pedido de marketplace.')
      const { data: rows } = await supabaseAdmin
        .from('orders')
        .select('id, sku, product_title, quantity, sale_price, buyer_name, buyer_doc_number, buyer_phone, raw_data, platform, seller_id, channel_account_id, status')
        .eq('organization_id', orgId).eq('external_order_id', externalId)
      const orderRows = (rows ?? []) as Array<{ id: string; sku: string; product_title: string | null; quantity: number; sale_price: number | null; buyer_name: string | null; buyer_doc_number: string | null; buyer_phone: string | null; raw_data: Record<string, unknown> | null; platform: string | null; seller_id: number | null; channel_account_id: string | null; status: string | null }>
      if (orderRows.length === 0) throw new NotFoundException('Pedido de marketplace não encontrado.')
      // M1 — Full: o ML separa e envia do galpão dele; nada a separar aqui.
      if (orderRows.some((r) => logisticTypeOf(r.raw_data) === 'fulfillment')) throw new BadRequestException(MSG_FULL)
      // M2 — pedido já cancelado no marketplace não entra na fila.
      if (orderRows.every((r) => isClosedStatus(r.status))) throw new BadRequestException('Pedido cancelado no marketplace — não entra na fila do CD.')
      sourceId = externalId
      reference = externalId
      channel = channel ?? orderRows[0].platform ?? 'mercadolivre'
      // Snapshot COMPLETO do destinatário (F2b-3): CPF/fone capturados na janela
      // aberta da plataforma + endereço de entrega do raw — a NF-e precisa disso.
      customer = marketplaceCustomer(orderRows[0])
      sourceOrderIds = orderRows.map((r) => r.id)
      totalCents = Math.round(orderRows.reduce((s, r) => s + (Number(r.sale_price) || 0), 0) * 100) || null
      items = orderRows.map((r) => ({ sku: r.sku, title: r.product_title ?? undefined, qty: r.quantity || 1 }))
      sellerId = orderRows[0].seller_id != null ? Number(orderRows[0].seller_id) : null
      // Identidade da loja: ML usa seller_id; Shopee/TikTok usam channel_account_id (shop_id).
      // Sem isso, lojas diferentes da MESMA plataforma colapsam numa conta só.
      channelAccountId = orderRows[0].channel_account_id != null ? String(orderRows[0].channel_account_id) : null
    } else if (input.source === 'storefront') {
      if (!input.orderId) throw new BadRequestException('Informe orderId (storefront_orders.id).')
      const { data: so } = await supabaseAdmin
        .from('storefront_orders').select('*').eq('id', input.orderId).eq('organization_id', orgId).maybeSingle()
      if (!so) throw new NotFoundException('Pedido da loja própria não encontrado.')
      const order = so as { id: string; customer: Record<string, unknown>; items: Array<{ productId?: string; name?: string; price?: number; qty?: number }>; total: number | null; store_slug?: string | null }
      sourceId = order.id
      reference = order.id.slice(0, 8)
      channel = channel ?? 'loja'
      storeSlug = order.store_slug ?? null
      customer = order.customer ?? {}
      totalCents = order.total != null ? Math.round(Number(order.total) * 100) : null
      // Resolve SKU/EAN reais do catálogo quando o item tem productId (uuid).
      // Itens sem productId válido (ex: item custom) caem pro nome, sem FK.
      const isUuid = (v: unknown): v is string =>
        typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
      const prodIds = [...new Set((order.items ?? []).map((i) => i.productId).filter(isUuid))]
      const prodById = new Map<string, { sku: string | null; ean: string | null }>()
      if (prodIds.length > 0) {
        const { data: prods } = await supabaseAdmin
          .from('products').select('id, sku, ean').eq('organization_id', orgId).in('id', prodIds)
        for (const p of (prods ?? []) as Array<{ id: string; sku: string | null; ean: string | null }>) prodById.set(p.id, { sku: p.sku, ean: p.ean })
      }
      items = (order.items ?? []).map((i) => {
        const pid = isUuid(i.productId) ? i.productId : undefined
        const prod = pid ? prodById.get(pid) : undefined
        return {
          sku:      prod?.sku ?? i.name ?? 'item',
          title:    i.name,
          qty:      Number(i.qty) || 1,
          productId: prod ? pid : undefined,   // só seta o FK se o produto existe na org
          barcode:  prod?.ean ?? undefined,
        }
      })
    } else {
      // b2b — entrada manual
      if (!input.items?.length) throw new BadRequestException('Pedido B2B exige a lista de itens (items[]).')
      channel = channel ?? 'b2b'
      customer = input.customer ?? {}
      items = input.items
      reference = (customer as { name?: string }).name ?? 'B2B'
    }

    if (items.length === 0) throw new BadRequestException('Pedido sem itens para separar.')

    // Idempotência: mesmo (org, source_type, source_id) → devolve o existente
    if (sourceId) {
      const { data: existing } = await supabaseAdmin
        .from('fulfillment_orders').select('id')
        .eq('organization_id', orgId).eq('source_type', input.source).eq('source_id', sourceId)
        .maybeSingle()
      if (existing) {
        return { ok: true, fulfillmentOrderId: (existing as { id: string }).id, pickTasks: 0, created: false }
      }
    }

    const requiresPhoto =
      settings.photo_required_always
      || (totalCents != null && totalCents > settings.photo_required_above_cents)
      || (channel != null && settings.photo_required_vip_channels.includes(channel))

    // Prazo de despacho (SLA): now + default_sla_hours da org (reserva)
    const slaHours = settings.default_sla_hours ?? 24
    const slaDeadline = slaHours > 0 ? new Date(Date.now() + slaHours * 3_600_000).toISOString() : null

    // Onda A — conta/empresa + timing REAL da plataforma
    const platform = (channel ?? input.source).toLowerCase()
    let externalAccountId: string | null = null
    let accountLabel: string | null = null
    if (input.source === 'marketplace' && sellerId != null) {
      externalAccountId = String(sellerId)                         // ML
      accountLabel = await this.accounts.mlNicknameForSeller(orgId, sellerId)
    } else if (input.source === 'marketplace' && channelAccountId) {
      externalAccountId = channelAccountId                          // Shopee/TikTok (shop_id)
    } else if (input.source === 'storefront') {
      externalAccountId = storeSlug ?? 'loja'
    } else if (input.source === 'b2b') {
      externalAccountId = 'b2b'
    }
    const { accountId, companyId, active } = await this.accounts.resolveAccount(orgId, { platform, externalAccountId, label: accountLabel })
    // conta desativada na expedição: o pedido NÃO entra na fila (auto-ingest e
    // reconciliação engolem o erro; chamada manual recebe a mensagem)
    if (!active) throw new BadRequestException(`A conta ${accountLabel ?? externalAccountId ?? platform} está desativada na expedição.`)

    // Prazo REAL do ML (lead_time do shipment) — usa o de despacho como prazo efetivo
    let timing: PlatformTiming | null = null
    if (input.source === 'marketplace' && sourceId) {
      timing = await this.accounts.fetchMlTiming(orgId, sourceId, sellerId ?? undefined)
    }
    // M1 — segunda checagem: o tipo logístico real vem do shipment (o raw pode não ter).
    if (timing?.logisticType === 'fulfillment') throw new BadRequestException(MSG_FULL)
    const effectiveDeadline = timing?.handlingDeadline ?? slaDeadline

    // Cria o fulfillment_order
    const { data: foRow, error: foErr } = await supabaseAdmin
      .from('fulfillment_orders')
      .insert({
        organization_id: orgId,
        warehouse_id:    warehouseId,
        source_type:     input.source,
        source_id:       sourceId,
        source_order_ids: sourceOrderIds,
        channel,
        reference,
        customer,
        items_count:     items.length,
        total_cents:     totalCents,
        sla_deadline:    effectiveDeadline,
        account_id:      accountId,
        company_id:      companyId,
        platform_handling_deadline: timing?.handlingDeadline ?? null,
        platform_delivery_deadline: timing?.deliveryDeadline ?? null,
        logistic_type:   timing?.logisticType ?? null,
        shipment_id:     timing?.shipmentId ?? null,
        scheduled_pickup_from: timing?.scheduledFrom ?? null,
        scheduled_pickup_to:   timing?.scheduledTo ?? null,
        pick_profile:    computePickProfile(items),
        status:          'received',
      })
      .select('id').maybeSingle()
    if (foErr || !foRow) throw new BadRequestException(`Erro ao criar pedido de separação: ${foErr?.message ?? '?'}`)
    const foId = (foRow as { id: string }).id

    // Enriquece EAN do catálogo (por SKU) pra bipagem
    const eanBySku = await this.lookupEans(orgId, items.map((i) => i.sku))
    // Endereço de coleta (WMS slotting) — onde pegar cada item no CD
    const locBySku = await this.locations.lookupLocationsBySku(orgId, warehouseId, items.map((i) => i.sku))

    const pickRows = items.map((it) => {
      const loc = locBySku.get(it.sku)
      return {
        organization_id:      orgId,
        warehouse_id:         warehouseId,
        fulfillment_order_id: foId,
        product_id:           it.productId ?? null,
        sku:                  it.sku,
        title:                it.title ?? null,
        expected_qty:         it.qty,
        expected_barcode:     it.barcode ?? eanBySku.get(it.sku) ?? null,
        sla_deadline:         effectiveDeadline,
        location_id:          loc?.id ?? null,
        location_code:        loc?.code ?? null,
        location_seq:         loc?.seq ?? null,
        status:               'pending',
      }
    })
    const { error: pErr } = await supabaseAdmin.from('pick_tasks').insert(pickRows)
    if (pErr) throw new BadRequestException(`Erro ao criar tarefas de separação: ${pErr.message}`)

    const { error: packErr } = await supabaseAdmin
      .from('pack_tasks')
      .insert({ organization_id: orgId, warehouse_id: warehouseId, fulfillment_order_id: foId, status: 'awaiting_pick', requires_photo: requiresPhoto })
    if (packErr) throw new BadRequestException(`Erro ao criar tarefa de conferência: ${packErr.message}`)

    return { ok: true, fulfillmentOrderId: foId, pickTasks: pickRows.length, created: true }
  }

  private async lookupExternalId(orgId: string, orderId?: string): Promise<string | null> {
    if (!orderId) return null
    const { data } = await supabaseAdmin
      .from('orders').select('external_order_id').eq('id', orderId).eq('organization_id', orgId).maybeSingle()
    return (data as { external_order_id: string | null } | null)?.external_order_id ?? null
  }

  private async lookupEans(orgId: string, skus: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    const unique = [...new Set(skus.filter(Boolean))]
    if (unique.length === 0) return map
    const { data } = await supabaseAdmin
      .from('products').select('sku, ean').eq('organization_id', orgId).in('sku', unique)
    for (const r of (data ?? []) as Array<{ sku: string; ean: string | null }>) {
      if (r.ean) map.set(r.sku, r.ean)
    }
    return map
  }

  // ════════════════════════════════════════════════════════════════════
  // AUTO-INGESTÃO (Sprint 1) — pedido pago vira fila sozinho
  //  Best-effort: NUNCA lança (é chamado em hooks de webhook). Gated por
  //  auto_ingest_enabled + auto_ingest_sources. Reusa seed() (idempotente).
  // ════════════════════════════════════════════════════════════════════

  /** Loja Própria: pedido pago (webhook MP/Stripe) → fila de separação. */
  async autoIngestStorefrontOrder(storefrontOrderId: string): Promise<void> {
    try {
      const { data: so } = await supabaseAdmin
        .from('storefront_orders').select('organization_id, created_at').eq('id', storefrontOrderId).maybeSingle()
      const orgId = (so as { organization_id: string } | null)?.organization_id
      if (!orgId) return
      const s = await this.getSettings(orgId)
      if (!s.auto_ingest_enabled || !s.auto_ingest_sources.includes('storefront')) return
      if (antesDaVirada(s, (so as { created_at?: string | null }).created_at)) return
      const r = await this.seed(orgId, { source: 'storefront', orderId: storefrontOrderId, warehouseId: s.default_warehouse_id ?? undefined })
      this.logger.log(`[auto-ingest] storefront ${storefrontOrderId} → fo=${r.fulfillmentOrderId.slice(0, 8)} (created=${r.created})`)
    } catch (e) {
      this.logger.warn(`[auto-ingest] storefront ${storefrontOrderId} falhou (best-effort): ${(e as Error).message}`)
    }
  }

  /** Mercado Livre: pedido pago (webhook orders_v2) → fila de separação. */
  async autoIngestMarketplaceOrder(orgId: string, externalOrderId: string): Promise<void> {
    try {
      const s = await this.getSettings(orgId)
      if (!s.auto_ingest_enabled || !s.auto_ingest_sources.includes('marketplace')) return
      // o webhook do ML dispara de novo a cada mudança do pedido — pedido antigo
      // (pago antes da virada) não entra só porque mudou de status
      const virada = viradaDe(s)
      if (virada) {
        const { data: o } = await supabaseAdmin
          .from('orders').select('created_at').eq('organization_id', orgId).eq('external_order_id', externalOrderId)
          .order('created_at', { ascending: true }).limit(1).maybeSingle()
        if (antesDaVirada(s, (o as { created_at?: string | null } | null)?.created_at)) return
      }
      const r = await this.seed(orgId, { source: 'marketplace', externalOrderId, warehouseId: s.default_warehouse_id ?? undefined })
      this.logger.log(`[auto-ingest] marketplace ${externalOrderId} → fo=${r.fulfillmentOrderId.slice(0, 8)} (created=${r.created})`)
    } catch (e) {
      this.logger.warn(`[auto-ingest] marketplace ${externalOrderId} falhou (best-effort): ${(e as Error).message}`)
    }
  }

  /** Reconciliação (Sprint 3): pega pedidos PAGOS recentes (loja + ML) que
   *  NÃO viraram fila (webhook perdido) e ingere. Rede de segurança. Gated por
   *  auto_ingest. Idempotente (autoIngest* reusam seed com UNIQUE). */
  async reconcileOrg(orgId: string, sinceDays = 3): Promise<{ storefront: number; marketplace: number; skipped?: boolean }> {
    const s = await this.getSettings(orgId)
    if (!s.auto_ingest_enabled) return { storefront: 0, marketplace: 0, skipped: true }
    const janela = new Date(Date.now() - Math.min(Math.max(sinceDays, 1), 30) * 86400_000)
    const virada = viradaDe(s)
    const since = (virada && virada > janela ? virada : janela).toISOString()

    const { data: existing } = await supabaseAdmin
      .from('fulfillment_orders').select('source_type, source_id')
      .eq('organization_id', orgId).not('source_id', 'is', null)
    const haveSf = new Set<string>(), haveMk = new Set<string>()
    for (const e of (existing ?? []) as Array<{ source_type: string; source_id: string }>) {
      if (e.source_type === 'storefront') haveSf.add(e.source_id)
      else if (e.source_type === 'marketplace') haveMk.add(e.source_id)
    }

    let storefront = 0, marketplace = 0
    if (s.auto_ingest_sources.includes('storefront')) {
      const { data: orders } = await supabaseAdmin
        .from('storefront_orders').select('id')
        .eq('organization_id', orgId).eq('status', 'paid').gte('created_at', since).limit(500)
      for (const o of (orders ?? []) as Array<{ id: string }>) {
        if (!haveSf.has(o.id)) { await this.autoIngestStorefrontOrder(o.id); storefront++ }
      }
    }
    if (s.auto_ingest_sources.includes('marketplace')) {
      const { data: orows } = await supabaseAdmin
        .from('orders').select('external_order_id, lt:raw_data->shipping->>logistic_type')
        .eq('organization_id', orgId).eq('status', 'paid').gte('created_at', since).not('external_order_id', 'is', null).limit(2000)
      // Full fica de fora: senão a reconciliação tentaria (e gastaria chamada ao ML) a cada 30 min
      const linhas = (orows ?? []) as unknown as Array<{ external_order_id: string; lt: string | null }>
      const full = new Set(linhas.filter((r) => r.lt === 'fulfillment').map((r) => r.external_order_id))
      const exts = [...new Set(linhas.map((r) => r.external_order_id))].filter((e) => !full.has(e))
      for (const ext of exts) {
        if (!haveMk.has(ext)) { await this.autoIngestMarketplaceOrder(orgId, ext); marketplace++ }
      }
    }
    if (storefront + marketplace > 0) this.logger.log(`[reconcile] org=${orgId.slice(0, 8)} storefront=${storefront} marketplace=${marketplace}`)
    return { storefront, marketplace }
  }

  // ════════════════════════════════════════════════════════════════════
  // CANCELAMENTO / FULL / DESBLOQUEIO (estreia do CD — M1, M2, M7)
  // ════════════════════════════════════════════════════════════════════

  /** Varredura (cron de 30 min, TODA org com CD — independe da auto-ingestão):
   *  pedido de marketplace ainda aberto no CD cujo pedido de origem foi
   *  cancelado/reembolsado → cancela no CD; envio Full → sai da fila.
   *  Pega todos os caminhos de entrada (webhook ML, sync por período, Shopee). */
  async sweepMarketplaceClosed(orgId: string): Promise<{ cancelled: number; full: number }> {
    const { data } = await supabaseAdmin
      .from('fulfillment_orders').select('id, source_id, logistic_type')
      .eq('organization_id', orgId).eq('source_type', 'marketplace')
      .in('status', ['received', 'picking', 'packing', 'packed', 'blocked'])
      .not('source_id', 'is', null).limit(1000)
    const fos = (data ?? []) as Array<{ id: string; source_id: string; logistic_type: string | null }>
    if (fos.length === 0) return { cancelled: 0, full: 0 }
    const porPedido = new Map<string, Array<{ status: string | null; lt: string | null }>>()
    const ids = [...new Set(fos.map((f) => f.source_id))]
    for (let i = 0; i < ids.length; i += 200) {
      const { data: rows } = await supabaseAdmin
        .from('orders').select('external_order_id, status, lt:raw_data->shipping->>logistic_type')
        .eq('organization_id', orgId).in('external_order_id', ids.slice(i, i + 200))
      for (const r of (rows ?? []) as unknown as Array<{ external_order_id: string; status: string | null; lt: string | null }>) {
        const k = String(r.external_order_id)
        if (!porPedido.has(k)) porPedido.set(k, [])
        porPedido.get(k)!.push({ status: r.status, lt: r.lt })
      }
    }
    let cancelled = 0, full = 0
    for (const fo of fos) {
      const linhas = porPedido.get(fo.source_id) ?? []
      if (fo.logistic_type === 'fulfillment' || linhas.some((l) => l.lt === 'fulfillment')) {
        await this.cancelFo(orgId, fo.id, MSG_FULL); full++
      } else if (linhas.length > 0 && linhas.every((l) => isClosedStatus(l.status))) {
        await this.cancelFo(orgId, fo.id, 'Cancelado no marketplace'); cancelled++
      }
    }
    if (cancelled + full > 0) this.logger.log(`[sweep] org=${orgId.slice(0, 8)} cancelados=${cancelled} full=${full}`)
    return { cancelled, full }
  }

  /** Varredura (cron 30 min): pedido ML aberto no CD que o ML (AO VIVO) já mostra
   *  como entregue na agência / coletado / enviado / entregue → foi despachado
   *  por fora: sai da fila do CD como 'shipped' (não é cancelamento). */
  async sweepDespachadosForaDoCd(orgId: string): Promise<{ fechados: number; prazos: number }> {
    const { data } = await supabaseAdmin
      .from('fulfillment_orders').select('id, source_id, platform_handling_deadline')
      .eq('organization_id', orgId).eq('source_type', 'marketplace')
      .in('status', ['received', 'picking', 'packing', 'packed', 'blocked'])
      .not('source_id', 'is', null).limit(1000)
    const fos = (data ?? []) as Array<{ id: string; source_id: string; platform_handling_deadline: string | null }>
    if (!fos.length) return { fechados: 0, prazos: 0 }
    // envio (shipping_id) e conta (seller_id) de cada pedido — só ML tem shipping_id
    const envioDe = new Map<string, { seller: number; ship: string }>()
    const ids = [...new Set(fos.map((f) => f.source_id))]
    for (let i = 0; i < ids.length; i += 200) {
      const { data: rows } = await supabaseAdmin.from('orders').select('external_order_id, seller_id, shipping_id, platform')
        .eq('organization_id', orgId).in('external_order_id', ids.slice(i, i + 200)).not('shipping_id', 'is', null)
      for (const r of (rows ?? []) as Array<{ external_order_id: string; seller_id: number | null; shipping_id: string | number; platform: string | null }>) {
        if (r.platform && r.platform !== 'mercadolivre') continue
        if (r.seller_id && !envioDe.has(String(r.external_order_id))) envioDe.set(String(r.external_order_id), { seller: Number(r.seller_id), ship: String(r.shipping_id) })
      }
    }
    const porConta = new Map<number, string[]>()
    for (const e of envioDe.values()) porConta.set(e.seller, [...(porConta.get(e.seller) ?? []), e.ship])
    const situacao = new Map<string, MlShipmentStatus>()
    for (const [seller, ships] of porConta) {
      try { for (const [k, v] of await this.labels.mlShipments(orgId, seller, [...new Set(ships)])) situacao.set(k, v) }
      catch (e) { this.logger.warn(`[sweep-despachados] conta ${seller}: ${(e as Error).message}`) }
    }
    let fechados = 0, prazos = 0
    for (const fo of fos) {
      const e = envioDe.get(fo.source_id); if (!e) continue
      const s = situacao.get(e.ship); if (!s) continue
      if (!jaSaiuDoVendedor(s)) {
        // ainda com a gente: o ML pode ter ADIADO (ou antecipado) o despacho → atualiza o prazo
        const novo = s.handlingDeadline
        const atual = fo.platform_handling_deadline
        if (novo && (!atual || Math.abs(new Date(novo).getTime() - new Date(atual).getTime()) > 60_000)) {
          await supabaseAdmin.from('fulfillment_orders').update({ platform_handling_deadline: novo, sla_deadline: novo })
            .eq('id', fo.id).eq('organization_id', orgId)
          await supabaseAdmin.from('pick_tasks').update({ sla_deadline: novo })
            .eq('fulfillment_order_id', fo.id).eq('organization_id', orgId).in('status', ['pending', 'in_progress', 'blocked'])
          prazos++
        }
        continue
      }
      const motivo = `Despachado fora do CD (ML: ${s.status}${s.substatus ? '/' + s.substatus : ''})`
      await supabaseAdmin.from('fulfillment_orders').update({ status: 'shipped', block_reason: motivo })
        .eq('id', fo.id).eq('organization_id', orgId).not('status', 'in', '(shipped,cancelled)')
      await supabaseAdmin.from('pick_tasks').update({ status: 'cancelled', block_reason: motivo })
        .eq('fulfillment_order_id', fo.id).eq('organization_id', orgId).in('status', ['pending', 'in_progress', 'blocked'])
      await supabaseAdmin.from('pack_tasks').update({ status: 'shipped', shipped_at: new Date().toISOString() })
        .eq('fulfillment_order_id', fo.id).eq('organization_id', orgId).in('status', ['awaiting_pick', 'ready_to_pack', 'in_progress', 'packed', 'blocked'])
      fechados++
    }
    if (fechados || prazos) this.logger.log(`[sweep-despachados] org=${orgId.slice(0, 8)} fechados=${fechados} prazos_atualizados=${prazos}`)
    return { fechados, prazos }
  }

  /** UMA VEZ por org (marca settings.pre_virada_importada_em): traz pro CD os pedidos
   *  ML pagos antes da virada que o ML (AO VIVO) ainda mostra como "pronto pra
   *  enviar" e não despachados. Os já despachados/Full/cancelados ficam de fora. */
  async importarPendentesAntesDaVirada(orgId: string, dias = 30): Promise<{ importados: number; avaliados: number; skipped?: boolean }> {
    const s = await this.getSettings(orgId)
    const virada = viradaDe(s)
    const cfg = (s.settings ?? {}) as Record<string, unknown>
    if (!virada || cfg.pre_virada_importada_em || !s.auto_ingest_enabled) return { importados: 0, avaliados: 0, skipped: true }
    const desde = new Date(Date.now() - dias * 86400_000).toISOString()
    const { data: rows } = await supabaseAdmin.from('orders')
      .select('external_order_id, seller_id, shipping_id, lt:raw_data->shipping->>logistic_type')
      .eq('organization_id', orgId).eq('status', 'paid').eq('platform', 'mercadolivre')
      .gte('created_at', desde).lt('created_at', virada.toISOString())
      .not('shipping_id', 'is', null)
      // o que o banco já sabe que saiu nem vai pro ML (o resto é conferido AO VIVO)
      .or('shipping_status.is.null,shipping_status.not.in.(shipped,delivered,cancelled,not_delivered)')
      .limit(2000)
    const linhas = ((rows ?? []) as unknown as Array<{ external_order_id: string; seller_id: number | null; shipping_id: string | number; lt: string | null }>)
      .filter((r) => r.lt !== 'fulfillment' && r.seller_id)
    const { data: ex } = await supabaseAdmin.from('fulfillment_orders').select('source_id')
      .eq('organization_id', orgId).eq('source_type', 'marketplace').not('source_id', 'is', null)
    const jaTem = new Set(((ex ?? []) as Array<{ source_id: string }>).map((r) => r.source_id))
    const candidatos = linhas.filter((r) => !jaTem.has(String(r.external_order_id)))
    const porConta = new Map<number, string[]>()
    for (const r of candidatos) porConta.set(Number(r.seller_id), [...(porConta.get(Number(r.seller_id)) ?? []), String(r.shipping_id)])
    const situacao = new Map<string, MlShipmentStatus>()
    for (const [seller, ships] of porConta) {
      try { for (const [k, v] of await this.labels.mlShipments(orgId, seller, [...new Set(ships)])) situacao.set(k, v) }
      catch (e) { this.logger.warn(`[pre-virada] conta ${seller}: ${(e as Error).message}`) }
    }
    let importados = 0
    const feitos = new Set<string>()
    for (const r of candidatos) {
      const ext = String(r.external_order_id)
      if (feitos.has(ext)) continue
      feitos.add(ext)
      const st = situacao.get(String(r.shipping_id))
      if (!st || !aindaParaDespachar(st)) continue
      try {
        await this.seed(orgId, { source: 'marketplace', externalOrderId: ext, warehouseId: s.default_warehouse_id ?? undefined })
        importados++
      } catch (e) { this.logger.warn(`[pre-virada] ${ext}: ${(e as Error).message}`) }
    }
    await supabaseAdmin.from('fulfillment_settings')
      .update({ settings: { ...cfg, pre_virada_importada_em: new Date().toISOString(), pre_virada_importados: importados } })
      .eq('organization_id', orgId)
    this.logger.log(`[pre-virada] org=${orgId.slice(0, 8)} avaliados=${feitos.size} importados=${importados}`)
    return { importados, avaliados: feitos.size }
  }

  /** Webhook de pedido cancelado (ML): cancela já, sem esperar a varredura. Best-effort. */
  async cancelFromMarketplace(orgId: string, externalOrderId: string): Promise<void> {
    try {
      const { data } = await supabaseAdmin
        .from('fulfillment_orders').select('id')
        .eq('organization_id', orgId).eq('source_type', 'marketplace').eq('source_id', externalOrderId)
        .in('status', ['received', 'picking', 'packing', 'packed', 'blocked'])
      for (const fo of (data ?? []) as Array<{ id: string }>) {
        const r = await this.cancelFo(orgId, fo.id, 'Cancelado no marketplace')
        this.logger.log(`[cancel] marketplace ${externalOrderId} → fo=${fo.id.slice(0, 8)} cancelado (separado=${r.hadPicked})`)
      }
    } catch (e) {
      this.logger.warn(`[cancel] marketplace ${externalOrderId} falhou (best-effort): ${(e as Error).message}`)
    }
  }

  /** Supervisor tira o pedido do bloqueio e ele volta pra etapa onde parou (M7). */
  async unblockOrder(orgId: string, userId: string, foId: string, note?: string) {
    const { data: foRow } = await supabaseAdmin
      .from('fulfillment_orders').select('id, status, warehouse_id, block_reason')
      .eq('id', foId).eq('organization_id', orgId).maybeSingle()
    const fo = foRow as { id: string; status: string; warehouse_id: string; block_reason: string | null } | null
    if (!fo) throw new NotFoundException('Pedido de separação não encontrado.')
    if (fo.status !== 'blocked') throw new BadRequestException('Este pedido não está bloqueado.')
    await this.assertCan(orgId, userId, fo.warehouse_id, 'supervise')

    const { data: tRows } = await supabaseAdmin
      .from('pick_tasks').select('id, status, picked_qty')
      .eq('organization_id', orgId).eq('fulfillment_order_id', foId).neq('status', 'cancelled')
    const tasks = (tRows ?? []) as Array<{ id: string; status: string; picked_qty: number | null }>
    for (const t of tasks.filter((x) => x.status === 'blocked')) {
      const volta = (t.picked_qty ?? 0) > 0 ? 'in_progress' : 'pending'
      await supabaseAdmin.from('pick_tasks').update({ status: volta, block_reason: null }).eq('id', t.id).eq('organization_id', orgId)
      t.status = volta
    }
    const tudoSeparado = tasks.length > 0 && tasks.every((t) => t.status === 'picked')
    const algumBipado = tasks.some((t) => (t.picked_qty ?? 0) > 0)
    const novo = tudoSeparado ? 'packing' : algumBipado ? 'picking' : 'received'
    await supabaseAdmin.from('fulfillment_orders').update({ status: novo, block_reason: null }).eq('id', foId).eq('organization_id', orgId)
    await supabaseAdmin.from('pack_tasks')
      .update({ status: tudoSeparado ? 'ready_to_pack' : 'awaiting_pick', block_reason: null })
      .eq('fulfillment_order_id', foId).eq('organization_id', orgId).in('status', ['blocked', 'awaiting_pick'])
    await this.log(orgId, userId, 'unblock', { warehouseId: fo.warehouse_id, fulfillmentOrderId: foId, payload: { acao: 'retomar', motivo_bloqueio: fo.block_reason, nota: note ?? null, voltou_para: novo } })
    return { ok: true, status: novo }
  }

  /** Supervisor cancela o pedido no CD (ex.: item em falta sem reposição) — M7. */
  async cancelOrderBySupervisor(orgId: string, userId: string, foId: string, reason: string) {
    const motivo = (reason ?? '').trim()
    if (motivo.length < 3) throw new BadRequestException('Informe o motivo do cancelamento.')
    const { data: foRow } = await supabaseAdmin
      .from('fulfillment_orders').select('id, status, warehouse_id')
      .eq('id', foId).eq('organization_id', orgId).maybeSingle()
    const fo = foRow as { id: string; status: string; warehouse_id: string } | null
    if (!fo) throw new NotFoundException('Pedido de separação não encontrado.')
    if (['shipped', 'cancelled'].includes(fo.status)) throw new BadRequestException(`Pedido já está '${fo.status}'.`)
    await this.assertCan(orgId, userId, fo.warehouse_id, 'supervise')
    const r = await this.cancelFo(orgId, foId, `Cancelado pelo supervisor: ${motivo}`)
    await this.log(orgId, userId, 'unblock', { warehouseId: fo.warehouse_id, fulfillmentOrderId: foId, payload: { acao: 'cancelar', motivo, separado: r.hadPicked } })
    return { ok: true, devolverPrateleira: r.hadPicked }
  }

  /** Cancela no CD: pedido → 'cancelled', tarefas abertas → canceladas, conferência
   *  travada. Se já havia item bipado, o motivo pede a devolução à prateleira e o
   *  pedido aparece 48 h no painel ("Devolver à prateleira"). */
  private async cancelFo(orgId: string, foId: string, reason: string): Promise<{ hadPicked: boolean }> {
    const { data } = await supabaseAdmin
      .from('pick_tasks').select('picked_qty').eq('organization_id', orgId).eq('fulfillment_order_id', foId)
    const hadPicked = ((data ?? []) as Array<{ picked_qty: number | null }>).some((t) => (t.picked_qty ?? 0) > 0)
    const motivo = hadPicked ? `${reason} — ${DEVOLVER}` : reason
    await supabaseAdmin.from('fulfillment_orders').update({ status: 'cancelled', block_reason: motivo })
      .eq('id', foId).eq('organization_id', orgId).not('status', 'in', '(shipped,cancelled)')
    await supabaseAdmin.from('pick_tasks').update({ status: 'cancelled' })
      .eq('fulfillment_order_id', foId).eq('organization_id', orgId).in('status', ['pending', 'in_progress', 'blocked'])
    // pack_tasks não tem 'cancelled' no CHECK → 'blocked' (some da fila de conferência)
    await supabaseAdmin.from('pack_tasks').update({ status: 'blocked', block_reason: motivo })
      .eq('fulfillment_order_id', foId).eq('organization_id', orgId).in('status', ['awaiting_pick', 'ready_to_pack', 'in_progress', 'packed'])
    return { hadPicked }
  }


  // ════════════════════════════════════════════════════════════════════
  // OPERADORES + ENFORCEMENT DE PAPÉIS (Sprint 2)
  // ════════════════════════════════════════════════════════════════════

  private roleCan(role: string, need: 'pick' | 'pack' | 'supervise'): boolean {
    if (role === 'supervisor' || role === 'admin') return true
    if (need === 'pick') return role === 'picker'
    if (need === 'pack') return role === 'packer'
    return false
  }

  /** Enforcement OPT-IN: só barra se enforce_roles=true E o CD já tem operadores
   *  cadastrados. Modo aberto (qualquer membro) caso contrário — não tranca ninguém
   *  e permite bootstrapping (cadastrar o 1º operador). */
  private async assertCan(orgId: string, userId: string, warehouseId: string, need: 'pick' | 'pack' | 'supervise'): Promise<void> {
    const s = await this.getSettings(orgId)
    if (!s.enforce_roles) return
    const { data: ops } = await supabaseAdmin
      .from('warehouse_operators').select('user_id, role')
      .eq('organization_id', orgId).eq('warehouse_id', warehouseId).eq('is_active', true)
    const list = (ops ?? []) as Array<{ user_id: string; role: string }>
    if (list.length === 0) return
    const mine = list.find((o) => o.user_id === userId)
    if (!mine) throw new ForbiddenException('Você não é operador deste CD. Peça ao supervisor.')
    if (!this.roleCan(mine.role, need)) throw new ForbiddenException(`Seu papel (${mine.role}) não permite esta ação.`)
  }

  /** Emails/nomes dos usuários (via GoTrue admin). Mapa id→{email,name}. */
  private async userInfo(userIds: string[]): Promise<Map<string, { email: string | null; name: string | null }>> {
    const map = new Map<string, { email: string | null; name: string | null }>()
    const want = new Set(userIds.filter(Boolean))
    if (want.size === 0) return map
    try {
      const { data } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 1000 })
      for (const u of data?.users ?? []) {
        if (want.has(u.id)) {
          const meta = (u.user_metadata ?? {}) as { name?: string; full_name?: string }
          map.set(u.id, { email: u.email ?? null, name: meta.name ?? meta.full_name ?? null })
        }
      }
    } catch (e) {
      this.logger.warn(`[operators] listUsers falhou: ${(e as Error).message}`)
    }
    return map
  }

  /** Código do operador impresso na etiqueta (quem fez a operação). O do CD do
   *  pedido; sem cadastro/código (ou falha na leitura) → null: a etiqueta sai sem. */
  private async codigoOperador(orgId: string, userId: string, foId: string): Promise<string | null> {
    const [{ data: fo }, { data: ops }] = await Promise.all([
      supabaseAdmin.from('fulfillment_orders').select('warehouse_id').eq('organization_id', orgId).eq('id', foId).maybeSingle(),
      supabaseAdmin.from('warehouse_operators').select('warehouse_id, operator_code')
        .eq('organization_id', orgId).eq('user_id', userId).eq('is_active', true),
    ])
    const wid = (fo as { warehouse_id: string } | null)?.warehouse_id
    const list = (ops ?? []) as Array<{ warehouse_id: string; operator_code: string | null }>
    return list.find((o) => o.warehouse_id === wid)?.operator_code ?? null
  }

  /** Normaliza o código: maiúsculas, 1–10 letras/números/hífen. Vazio = sem código. */
  private normalizarCodigo(v: string | null | undefined): string | null {
    const c = String(v ?? '').trim().toUpperCase()
    if (!c) return null
    if (!/^[A-Z0-9-]{1,10}$/.test(c)) throw new BadRequestException('Código do operador: use até 10 letras, números ou hífen.')
    return c
  }

  /** Membros da org (pra o supervisor escolher quem vira operador). */
  async listOrgMembers(orgId: string) {
    const { data } = await supabaseAdmin
      .from('organization_members').select('user_id, role').eq('organization_id', orgId)
    const members = (data ?? []) as Array<{ user_id: string; role: string }>
    const info = await this.userInfo(members.map((m) => m.user_id))
    return members.map((m) => ({ user_id: m.user_id, org_role: m.role, email: info.get(m.user_id)?.email ?? null, name: info.get(m.user_id)?.name ?? null }))
  }

  async listOperators(orgId: string, warehouseId?: string) {
    let q = supabaseAdmin.from('warehouse_operators').select('*').eq('organization_id', orgId).order('created_at', { ascending: true })
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    const ops = (data ?? []) as Array<Record<string, unknown>>
    const info = await this.userInfo(ops.map((o) => o.user_id as string))
    return ops.map((o) => ({ ...o, email: info.get(o.user_id as string)?.email ?? null, name: info.get(o.user_id as string)?.name ?? null }))
  }

  async addOperator(orgId: string, supervisorId: string, input: { warehouseId: string; userId: string; role: OperatorRole }) {
    if (!input?.warehouseId || !input?.userId) throw new BadRequestException('warehouseId e userId obrigatórios.')
    if (!['picker', 'packer', 'supervisor', 'admin'].includes(input.role)) throw new BadRequestException('Papel inválido.')
    await this.assertCan(orgId, supervisorId, input.warehouseId, 'supervise')
    const { data: mem } = await supabaseAdmin.from('organization_members').select('user_id').eq('organization_id', orgId).eq('user_id', input.userId).maybeSingle()
    if (!mem) throw new BadRequestException('Usuário não é membro desta organização.')
    const { data, error } = await supabaseAdmin.from('warehouse_operators')
      .upsert({ organization_id: orgId, warehouse_id: input.warehouseId, user_id: input.userId, role: input.role, is_active: true }, { onConflict: 'warehouse_id,user_id' })
      .select('id').maybeSingle()
    if (error) throw new BadRequestException(`Erro ao adicionar operador: ${error.message}`)
    return { ok: true, id: (data as { id: string } | null)?.id }
  }

  async updateOperator(orgId: string, supervisorId: string, id: string, patch: { role?: OperatorRole; is_active?: boolean; operator_code?: string | null }) {
    const { data: op } = await supabaseAdmin.from('warehouse_operators').select('warehouse_id').eq('id', id).eq('organization_id', orgId).maybeSingle()
    if (!op) throw new NotFoundException('Operador não encontrado.')
    await this.assertCan(orgId, supervisorId, (op as { warehouse_id: string }).warehouse_id, 'supervise')
    const row: Record<string, unknown> = {}
    if (patch.role !== undefined) row.role = patch.role
    if (patch.is_active !== undefined) row.is_active = patch.is_active
    if (patch.operator_code !== undefined) row.operator_code = this.normalizarCodigo(patch.operator_code)
    if (Object.keys(row).length > 0) {
      const { error } = await supabaseAdmin.from('warehouse_operators').update(row).eq('id', id).eq('organization_id', orgId)
      if (error) throw new BadRequestException(error.code === '23505' ? `O código ${row.operator_code} já é de outro operador deste CD.` : `Erro ao salvar operador: ${error.message}`)
    }
    return { ok: true }
  }

  async removeOperator(orgId: string, supervisorId: string, id: string) {
    const { data: op } = await supabaseAdmin.from('warehouse_operators').select('warehouse_id').eq('id', id).eq('organization_id', orgId).maybeSingle()
    if (!op) throw new NotFoundException('Operador não encontrado.')
    await this.assertCan(orgId, supervisorId, (op as { warehouse_id: string }).warehouse_id, 'supervise')
    await supabaseAdmin.from('warehouse_operators').delete().eq('id', id).eq('organization_id', orgId)
    return { ok: true }
  }

  // ════════════════════════════════════════════════════════════════════
  // PRODUTIVIDADE (Sprint 2) — agrega operator_actions por operador
  // ════════════════════════════════════════════════════════════════════

  async productivity(orgId: string, opts: { days?: number; warehouseId?: string } = {}) {
    const days = Math.min(Math.max(opts.days ?? 7, 1), 90)
    const since = new Date(Date.now() - days * 86400_000).toISOString()
    let q = supabaseAdmin.from('operator_actions')
      .select('user_id, action_type, created_at')
      .eq('organization_id', orgId).gte('created_at', since)
      .order('created_at', { ascending: true }).limit(10000)
    if (opts.warehouseId) q = q.eq('warehouse_id', opts.warehouseId)
    const { data } = await q
    const rows = (data ?? []) as Array<{ user_id: string; action_type: string; created_at: string }>

    const byUser = new Map<string, { items: number; packs: number; mismatches: number; first: number; last: number }>()
    for (const r of rows) {
      const u = byUser.get(r.user_id) ?? { items: 0, packs: 0, mismatches: 0, first: Infinity, last: 0 }
      const t = new Date(r.created_at).getTime()
      u.first = Math.min(u.first, t); u.last = Math.max(u.last, t)
      if (r.action_type === 'pick_complete' || r.action_type === 'scan_item') u.items++
      else if (r.action_type === 'pack_complete') u.packs++
      else if (r.action_type === 'scan_mismatch') u.mismatches++
      byUser.set(r.user_id, u)
    }
    const info = await this.userInfo([...byUser.keys()])
    const operators = [...byUser.entries()].map(([userId, v]) => {
      const hours = v.last > v.first ? (v.last - v.first) / 3600_000 : 0
      return {
        userId, name: info.get(userId)?.name ?? null, email: info.get(userId)?.email ?? null,
        items: v.items, packs: v.packs, mismatches: v.mismatches,
        itemsPerHour: hours > 0.05 ? Math.round(v.items / hours) : null,
      }
    }).sort((a, b) => b.items - a.items)
    return { days, operators }
  }

  // ════════════════════════════════════════════════════════════════════
  // PICKING
  // ════════════════════════════════════════════════════════════════════

  async pickQueue(orgId: string, warehouseId?: string) {
    let q = supabaseAdmin
      .from('pick_tasks')
      .select('id, fulfillment_order_id, sku, title, expected_qty, picked_qty, expected_barcode, status, priority, sla_deadline, warehouse_id, location_id, location_code, location_seq, staged_at')
      .eq('organization_id', orgId)
      .in('status', ['pending', 'in_progress'])
      .order('priority', { ascending: true })
      .order('sla_deadline', { ascending: true, nullsFirst: false })
      .order('created_at', { ascending: true })
      .order('location_seq', { ascending: true, nullsFirst: false })
      .limit(200)
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    let tasks = (data ?? []) as Array<Record<string, unknown>>
    // Fila inteligente: reordena por urgência de SLA + agrupa mesmo SKU (batch picking)
    const s = await this.getSettings(orgId)
    if (s.ai_smart_queue_enabled) tasks = smartSortPickTasks(tasks)
    // Carrinho do ML: pedidos do MESMO envio (mesma caixa) que já foram bipados saem
    // da fila acima — mas a caixa precisa mostrar o pacote INTEIRO, senão a lista
    // diz "2 pedidos" quando são 3. Traz os itens já separados dos irmãos, marcados.
    tasks = tasks.concat(await this.itensJaSeparadosDoPacote(orgId, tasks))
    const foIds = [...new Set(tasks.map((t) => t.fulfillment_order_id as string))]
    const [refs, fotos, kits] = await Promise.all([
      this.foRefs(orgId, foIds),
      this.fotosCapaPorSku(orgId, tasks.map((t) => t.sku as string)),
      this.componentesDosKits(orgId, tasks.map((t) => t.sku as string)),
    ])
    return tasks
      .filter((t) => isFoVisible(refs.get(t.fulfillment_order_id as string)))
      .map((t) => ({ ...t, image_url: fotos.get(t.sku as string) ?? null, components: kits.get(t.sku as string) ?? null, order: refs.get(t.fulfillment_order_id as string) ?? null }))
  }

  /** Itens já bipados dos outros pedidos do mesmo envio (carrinho ML) que ainda está na fila. */
  private async itensJaSeparadosDoPacote(orgId: string, tasks: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
    const foIds = [...new Set(tasks.map((t) => t.fulfillment_order_id as string))]
    if (!foIds.length) return []
    const { data: fos } = await supabaseAdmin.from('fulfillment_orders').select('shipment_id')
      .eq('organization_id', orgId).in('id', foIds).not('shipment_id', 'is', null)
    const envios = [...new Set(((fos ?? []) as Array<{ shipment_id: string }>).map((f) => f.shipment_id))]
    if (!envios.length) return []
    const { data: irmaos } = await supabaseAdmin.from('fulfillment_orders').select('id')
      .eq('organization_id', orgId).in('shipment_id', envios)
      .not('status', 'in', '(cancelled,shipped,delivered)')
    const extra = ((irmaos ?? []) as Array<{ id: string }>).map((f) => f.id).filter((id) => !foIds.includes(id))
    if (!extra.length) return []
    const { data } = await supabaseAdmin.from('pick_tasks')
      .select('id, fulfillment_order_id, sku, title, expected_qty, picked_qty, expected_barcode, status, priority, sla_deadline, warehouse_id, location_id, location_code, location_seq, staged_at')
      .eq('organization_id', orgId).in('fulfillment_order_id', extra).eq('status', 'picked')
    return (data ?? []) as Array<Record<string, unknown>>
  }

  /** Pedidos FULL do Mercado Livre (logística 'fulfillment') — só ACOMPANHAMENTO.
   *  Não entram na fila do CD (o ML separa e despacha do galpão dele). */
  async fullOrders(orgId: string, days = 30) {
    const desde = new Date(Date.now() - Math.min(Math.max(days || 30, 1), 90) * 86400_000).toISOString()
    const { data, error } = await supabaseAdmin.from('orders')
      .select('external_order_id, buyer_name, buyer_username, sku, product_title, quantity, sale_price, shipping_status, status, sold_at, shipped_at, pack_id:raw_data->>pack_id')
      .eq('organization_id', orgId).gte('sold_at', desde)
      .eq('raw_data->shipping->>logistic_type', 'fulfillment')
      .order('sold_at', { ascending: false }).limit(1000)
    if (error) throw new BadRequestException(`Não foi possível ler os pedidos Full: ${error.message}`)
    type Linha = { external_order_id: string; buyer_name: string | null; buyer_username: string | null; sku: string | null; product_title: string | null; quantity: number | null; sale_price: number | null; shipping_status: string | null; status: string | null; sold_at: string; shipped_at: string | null; pack_id: string | null }
    const linhas = (data ?? []) as Linha[]
    const fotos = await this.fotosCapaPorSku(orgId, linhas.map((l) => l.sku ?? '').filter(Boolean))
    // etapa no Full: no CD do ML (aguardando envio) → enviado → entregue / cancelado
    const etapa = (l: Linha): 'no_cd_ml' | 'enviado' | 'entregue' | 'cancelado' => {
      const st = (l.shipping_status ?? l.status ?? '').toLowerCase()
      if (st.includes('cancel') || (l.status ?? '').toLowerCase().includes('cancel')) return 'cancelado'
      if (st === 'delivered') return 'entregue'
      if (st === 'shipped' || st === 'not_delivered') return 'enviado'
      return 'no_cd_ml'
    }
    const map = new Map<string, { id: string; packId: string | null; buyer: string | null; nickname: string | null; etapa: ReturnType<typeof etapa>; soldAt: string; shippedAt: string | null; total: number; items: Array<{ sku: string | null; title: string | null; qty: number; image_url: string | null }> }>()
    for (const l of linhas) {
      const key = l.pack_id || l.external_order_id
      const o = map.get(key) ?? { id: key, packId: l.pack_id, buyer: l.buyer_name, nickname: l.buyer_username, etapa: etapa(l), soldAt: l.sold_at, shippedAt: l.shipped_at, total: 0, items: [] }
      o.total += Number(l.sale_price ?? 0) * Number(l.quantity ?? 1)
      o.items.push({ sku: l.sku, title: l.product_title, qty: Number(l.quantity ?? 1), image_url: l.sku ? fotos.get(l.sku) ?? null : null })
      map.set(key, o)
    }
    const orders = [...map.values()]
    const counts = { no_cd_ml: 0, enviado: 0, entregue: 0, cancelado: 0 }
    for (const o of orders) counts[o.etapa]++
    return { days, counts, orders, generatedAt: new Date().toISOString() }
  }

  /** Itens de cada pedido + apelido do comprador, pro card do painel.
   *  Best-effort e em lotes (o painel pode ter centenas de pedidos). */
  private async boardDetalhes(orgId: string, orders: Array<{ id: string; source_type?: string | null; source_id?: string | null }>, soApelido?: Array<{ id: string; source_type?: string | null; source_id?: string | null }>) {
    const itensPorFo = new Map<string, Array<{ sku: string; title: string | null; qty: number; image_url: string | null; components: KitComponente[] | null }>>()
    const apelidos = new Map<string, string>()
    const lotes = <T,>(arr: T[], n = 150) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n))
    try {
      const tasks: Array<{ fulfillment_order_id: string; sku: string; title: string | null; expected_qty: number }> = []
      for (const ids of lotes(orders.map((o) => o.id))) {
        const { data } = await supabaseAdmin.from('pick_tasks')
          .select('fulfillment_order_id, sku, title, expected_qty, location_seq')
          .eq('organization_id', orgId).in('fulfillment_order_id', ids).neq('status', 'cancelled')
          .order('location_seq', { ascending: true, nullsFirst: false })
        tasks.push(...((data ?? []) as typeof tasks))
      }
      const [fotos, kits] = tasks.length
        ? await Promise.all([this.fotosCapaPorSku(orgId, tasks.map((t) => t.sku)), this.componentesDosKits(orgId, tasks.map((t) => t.sku))])
        : [new Map<string, string>(), new Map<string, KitComponente[]>()]
      for (const t of tasks) {
        const arr = itensPorFo.get(t.fulfillment_order_id) ?? []
        arr.push({ sku: t.sku, title: t.title, qty: t.expected_qty, image_url: fotos.get(t.sku) ?? null, components: kits.get(t.sku) ?? null })
        itensPorFo.set(t.fulfillment_order_id, arr)
      }
      const srcIds = [...new Set((soApelido ?? orders).filter((o) => o.source_type === 'marketplace' && o.source_id).map((o) => o.source_id as string))]
      for (const ids of lotes(srcIds)) {
        const { data } = await supabaseAdmin.from('orders').select('external_order_id, buyer_username')
          .eq('organization_id', orgId).in('external_order_id', ids).not('buyer_username', 'is', null)
        for (const r of (data ?? []) as Array<{ external_order_id: string; buyer_username: string }>) {
          if (!apelidos.has(r.external_order_id)) apelidos.set(r.external_order_id, r.buyer_username)
        }
      }
    } catch (e) {
      this.logger.warn(`[board] detalhes dos cards: ${(e as Error).message}`)
    }
    return { itensPorFo, apelidos }
  }

  /** Foto de capa (1ª imagem do cadastro) de cada SKU — pra identificação visual na bipagem.
   *  Best-effort: se falhar, a fila sai sem foto em vez de quebrar. */
  /** Composição do KIT (product_components): o que pegar na prateleira quando o
   *  kit é separado avulso. `qty` = por 1 kit. Variação sem cadastro (-60) cai no
   *  SKU base. Best-effort: erro → mapa vazio (a fila não pode cair por isso). */
  private async componentesDosKits(orgId: string, skus: string[]): Promise<Map<string, KitComponente[]>> {
    const out = new Map<string, KitComponente[]>()
    const unicos = [...new Set(skus.filter(Boolean))]
    if (!unicos.length) return out
    const base = (sku: string) => sku.replace(/-\d{1,3}$/, '')
    try {
      const { data: prods } = await supabaseAdmin.from('products').select('id, sku')
        .eq('organization_id', orgId).in('sku', [...new Set([...unicos, ...unicos.map(base)])])
      const idDe = new Map<string, string>()
      for (const p of (prods ?? []) as Array<{ id: string; sku: string }>) if (!idDe.has(p.sku)) idDe.set(p.sku, p.id)
      const kitIds = [...new Set(unicos.map((s) => idDe.get(s) ?? idDe.get(base(s))).filter((x): x is string => !!x))]
      if (!kitIds.length) return out
      const { data: comps, error } = await supabaseAdmin.from('product_components')
        .select('kit_product_id, quantity, component:component_product_id(sku, name)')
        .eq('organization_id', orgId).in('kit_product_id', kitIds)
      if (error) { this.logger.warn(`[kits] componentes: ${error.message}`); return out }
      const porKit = new Map<string, Array<{ sku: string; name: string | null; qty: number }>>()
      for (const c of (comps ?? []) as unknown as Array<{ kit_product_id: string; quantity: number; component: { sku: string; name: string | null } | null }>) {
        if (!c.component?.sku) continue
        porKit.set(c.kit_product_id, [...(porKit.get(c.kit_product_id) ?? []), { sku: c.component.sku, name: c.component.name, qty: Number(c.quantity) }])
      }
      if (!porKit.size) return out
      const fotos = await this.fotosCapaPorSku(orgId, [...porKit.values()].flat().map((c) => c.sku))
      for (const s of unicos) {
        const id = idDe.get(s) ?? idDe.get(base(s))
        const lista = id ? porKit.get(id) : undefined
        if (lista?.length) out.set(s, lista.map((c) => ({ ...c, image_url: fotos.get(c.sku) ?? null })).sort((a, b) => a.sku.localeCompare(b.sku)))
      }
    } catch (e) { this.logger.warn(`[kits] componentes: ${(e as Error).message}`) }
    return out
  }

  private async fotosCapaPorSku(orgId: string, skus: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    const unicos = [...new Set(skus.filter(Boolean))]
    if (!unicos.length) return out
    // Variação de cor do anúncio (ex.: VZ-21011012-60) às vezes não tem cadastro
    // próprio — aí vale a foto do SKU base (VZ-21011012).
    const base = (sku: string) => sku.replace(/-\d{1,3}$/, '')
    const busca = [...new Set([...unicos, ...unicos.map(base)])]
    const { data, error } = await supabaseAdmin
      .from('products').select('sku, images, photo_urls')
      .eq('organization_id', orgId).in('sku', busca)
    if (error) { this.logger.warn(`[pick-queue] fotos de capa: ${error.message}`); return out }
    const primeira = (v: unknown): string | null => {
      if (!Array.isArray(v)) return null
      for (const x of v) {
        const u = typeof x === 'string' ? x : (x && typeof x === 'object' ? ((x as Record<string, unknown>).url ?? (x as Record<string, unknown>).secure_url) : null)
        if (typeof u === 'string' && /^https?:\/\//.test(u)) return u
      }
      return null
    }
    const achadas = new Map<string, string>()
    for (const r of (data ?? []) as Array<{ sku: string; images: unknown; photo_urls: unknown }>) {
      if (achadas.has(r.sku)) continue
      const u = primeira(r.images) ?? primeira(r.photo_urls)
      if (u) achadas.set(r.sku, u)
    }
    for (const sku of unicos) {
      const u = achadas.get(sku) ?? achadas.get(base(sku))
      if (u) out.set(sku, u)
    }
    return out
  }

  /** Bipagem do item: aceita SKU, EAN ou QR. Mismatch é bloqueado e logado. */
  async scanItem(orgId: string, userId: string, taskId: string, code: string): Promise<{ ok: boolean; matched: boolean; picked_qty: number; expected_qty: number; status: string }> {
    const task = await this.getPickTask(orgId, taskId)
    await this.assertCan(orgId, userId, task.warehouse_id, 'pick')
    if (!['pending', 'in_progress'].includes(task.status)) {
      throw new BadRequestException(`Tarefa já está '${task.status}'.`)
    }
    const matched = matchCode(code, [task.sku, task.expected_barcode])
    if (!matched) {
      await this.log(orgId, userId, 'scan_mismatch', {
        warehouseId: task.warehouse_id, pickTaskId: taskId, fulfillmentOrderId: task.fulfillment_order_id,
        payload: { scanned: code, expected_sku: task.sku, expected_barcode: task.expected_barcode },
      })
      throw new BadRequestException(`Código não confere com este item (esperado SKU ${task.sku}${task.expected_barcode ? ' / EAN ' + task.expected_barcode : ''}).`)
    }

    const pickedQty = Math.min(task.expected_qty, (task.picked_qty ?? 0) + 1)
    const full = pickedQty >= task.expected_qty
    const update: Record<string, unknown> = {
      picked_qty: pickedQty,
      status:     full ? 'picked' : 'in_progress',
    }
    if (full) { update.picked_at = new Date().toISOString(); update.picked_by = userId }
    await supabaseAdmin.from('pick_tasks').update(update).eq('id', taskId).eq('organization_id', orgId)
    await this.markOrderPicking(orgId, task.fulfillment_order_id)
    await this.log(orgId, userId, full ? 'pick_complete' : 'scan_item', {
      warehouseId: task.warehouse_id, pickTaskId: taskId, fulfillmentOrderId: task.fulfillment_order_id,
      payload: { scanned: code, picked_qty: pickedQty },
    })
    if (full) this.aoTerminarSeparacao(orgId, task.fulfillment_order_id)
    return { ok: true, matched: true, picked_qty: pickedQty, expected_qty: task.expected_qty, status: full ? 'picked' : 'in_progress' }
  }

  /** CONFIRMAR SEPARAÇÃO (passo entre a lista impressa e a bipagem): marca/desmarca
   *  itens como "já no carrinho". O pedido só vai pra bipagem/nota/etiqueta quando
   *  TODOS os itens dele estão no carrinho (a tela filtra por staged_at). */
  async stageTasks(orgId: string, userId: string, taskIds: string[], staged: boolean): Promise<{ ok: boolean; count: number }> {
    const ids = [...new Set((taskIds ?? []).filter((x) => typeof x === 'string' && x))].slice(0, 500)
    if (!ids.length) throw new BadRequestException('Nenhum item informado.')
    const { data } = await supabaseAdmin.from('pick_tasks').select('id, warehouse_id')
      .eq('organization_id', orgId).in('id', ids).in('status', ['pending', 'in_progress'])
    const rows = (data ?? []) as Array<{ id: string; warehouse_id: string }>
    if (!rows.length) return { ok: true, count: 0 }
    for (const wh of [...new Set(rows.map((r) => r.warehouse_id))]) await this.assertCan(orgId, userId, wh, 'pick')
    await supabaseAdmin.from('pick_tasks')
      .update(staged ? { staged_at: new Date().toISOString(), staged_by: userId } : { staged_at: null, staged_by: null })
      .eq('organization_id', orgId).in('id', rows.map((r) => r.id))
    return { ok: true, count: rows.length }
  }

  /** Concluir item SEM bipar (M16): exceção de supervisor, sempre com motivo no log.
   *  A tela do separador não usa — conclui bipando. */
  async pickComplete(orgId: string, userId: string, taskId: string, reason: string) {
    const task = await this.getPickTask(orgId, taskId)
    await this.assertCan(orgId, userId, task.warehouse_id, 'supervise')
    const motivo = (reason ?? '').trim()
    if (motivo.length < 3) throw new BadRequestException('Concluir sem bipar exige o motivo (ex.: etiqueta do produto ilegível).')
    if (!['pending', 'in_progress'].includes(task.status)) throw new BadRequestException(`Tarefa já está '${task.status}'.`)
    await supabaseAdmin.from('pick_tasks')
      .update({ status: 'picked', picked_qty: task.expected_qty, picked_at: new Date().toISOString(), picked_by: userId })
      .eq('id', taskId).eq('organization_id', orgId)
    await this.log(orgId, userId, 'pick_complete', { warehouseId: task.warehouse_id, pickTaskId: taskId, fulfillmentOrderId: task.fulfillment_order_id, payload: { sem_bipar: true, motivo, faltava: task.expected_qty - (task.picked_qty ?? 0) } })
    this.aoTerminarSeparacao(orgId, task.fulfillment_order_id)
    return { ok: true }
  }

  async pickBlock(orgId: string, userId: string, taskId: string, reason: string) {
    const task = await this.getPickTask(orgId, taskId)
    await this.assertCan(orgId, userId, task.warehouse_id, 'pick')
    await supabaseAdmin.from('pick_tasks').update({ status: 'blocked', block_reason: reason || 'sem motivo' }).eq('id', taskId).eq('organization_id', orgId)
    await supabaseAdmin.from('fulfillment_orders').update({ status: 'blocked', block_reason: reason || 'sem motivo' }).eq('id', task.fulfillment_order_id).eq('organization_id', orgId)
    await this.log(orgId, userId, 'block_pick', { warehouseId: task.warehouse_id, pickTaskId: taskId, fulfillmentOrderId: task.fulfillment_order_id, payload: { reason } })
    return { ok: true }
  }

  // ════════════════════════════════════════════════════════════════════
  // PACKING
  // ════════════════════════════════════════════════════════════════════

  async packQueue(orgId: string, warehouseId?: string) {
    let q = supabaseAdmin
      .from('pack_tasks')
      .select('id, fulfillment_order_id, status, requires_photo, photo_url, scanned_order_at, warehouse_id')
      .eq('organization_id', orgId)
      .in('status', ['ready_to_pack', 'in_progress'])
      .order('created_at', { ascending: true })
      .limit(200)
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    const tasks = (data ?? []) as Array<Record<string, unknown>>
    const foIds = [...new Set(tasks.map((t) => t.fulfillment_order_id as string))]
    const refs = await this.foRefs(orgId, foIds)
    const itemsByFo = await this.itemsByFo(orgId, foIds)
    // etiqueta já impressa (na bipagem) → a conferência só confere e expede
    const etiquetaDe = new Map<string, { printed_at: string | null; tracking_code: string | null }>()
    if (foIds.length) {
      const { data: ets } = await supabaseAdmin.from('shipment_labels').select('fulfillment_order_id, printed_at, tracking_code')
        .eq('organization_id', orgId).in('fulfillment_order_id', foIds).order('printed_at', { ascending: false })
      for (const e of (ets ?? []) as Array<{ fulfillment_order_id: string; printed_at: string | null; tracking_code: string | null }>) {
        if (!etiquetaDe.has(e.fulfillment_order_id)) etiquetaDe.set(e.fulfillment_order_id, { printed_at: e.printed_at, tracking_code: e.tracking_code })
      }
    }
    // M10 — mais urgente primeiro (prazo real da plataforma; sem prazo vai pro fim,
    // empate mantém a ordem de chegada que veio do banco)
    const prazo = (t: Record<string, unknown>) => {
      const r = refs.get(t.fulfillment_order_id as string)
      const d = (r?.platform_handling_deadline ?? r?.sla_deadline) as string | null | undefined
      return d ? new Date(d).getTime() : Number.MAX_SAFE_INTEGER
    }
    tasks.sort((a, b) => prazo(a) - prazo(b))
    return tasks.filter((t) => isFoVisible(refs.get(t.fulfillment_order_id as string))).map((t) => ({
      ...t,
      order: refs.get(t.fulfillment_order_id as string) ?? null,
      items: itemsByFo.get(t.fulfillment_order_id as string) ?? [],
      label: etiquetaDe.get(t.fulfillment_order_id as string) ?? null,
    }))
  }

  /** Bipagem do pedido (libera a conferência). Aceita referência / id / QR. */
  async packScanOrder(orgId: string, userId: string, packId: string, code: string) {
    const pack = await this.getPackTask(orgId, packId)
    await this.assertCan(orgId, userId, pack.warehouse_id, 'pack')
    if (pack.status === 'awaiting_pick') throw new BadRequestException('Separação ainda não concluída (aguarde os itens).')
    const fo = await this.getFo(orgId, pack.fulfillment_order_id)
    const matched = matchCode(code, [fo.reference, fo.source_id, fo.id, packId])
    if (!matched) {
      await this.log(orgId, userId, 'scan_mismatch', { warehouseId: pack.warehouse_id, packTaskId: packId, fulfillmentOrderId: fo.id, payload: { scanned: code, expected_ref: fo.reference } })
      throw new BadRequestException('Código do pedido não confere com esta conferência.')
    }
    await supabaseAdmin.from('pack_tasks').update({ status: 'in_progress', scanned_order_at: new Date().toISOString(), scanned_by: userId }).eq('id', packId).eq('organization_id', orgId)
    await this.log(orgId, userId, 'scan_order', { warehouseId: pack.warehouse_id, packTaskId: packId, fulfillmentOrderId: fo.id })
    return { ok: true }
  }

  /** Foto do pacote (upload bucket privado). Opcional: roda IA de conferência. */
  async packPhoto(orgId: string, userId: string, packId: string, imageBase64: string, mimeType?: string) {
    const pack = await this.getPackTask(orgId, packId)
    await this.assertCan(orgId, userId, pack.warehouse_id, 'pack')
    const { buffer, mime, ext } = decodeImage(imageBase64, mimeType)
    const path = `${orgId}/pack/${packId}/${Date.now()}.${ext}`
    const { error } = await supabaseAdmin.storage.from(FULFILLMENT_BUCKET).upload(path, buffer, { contentType: mime, upsert: false })
    if (error) throw new BadRequestException(`Falha ao salvar foto: ${error.message}`)

    const update: Record<string, unknown> = { photo_url: path }

    const settings = await this.getSettings(orgId)
    if (settings.ai_pack_verification_enabled) {
      const signed = await this.labels.signedUrl(path, 600)
      if (signed) {
        const items = await this.itemsByFoOne(orgId, pack.fulfillment_order_id)
        const verdict = await this.ai.verifyPackPhoto({ orgId, imageUrl: signed, expectedItems: items })
        if (verdict) { update.ai_verification_passed = verdict.passed ?? null; update.ai_verification_result = verdict.result ?? null }
      }
    }

    await supabaseAdmin.from('pack_tasks').update(update).eq('id', packId).eq('organization_id', orgId)
    await this.log(orgId, userId, 'photo_taken', { warehouseId: pack.warehouse_id, packTaskId: packId, fulfillmentOrderId: pack.fulfillment_order_id, payload: { path } })
    const signedUrl = await this.labels.signedUrl(path, 600)
    return { ok: true, photoUrl: signedUrl, aiVerification: update.ai_verification_passed ?? null }
  }

  /** Fecha a conferência. Exige bipagem do pedido + foto (se requires_photo). */
  async packComplete(orgId: string, userId: string, packId: string) {
    const pack = await this.getPackTask(orgId, packId)
    await this.assertCan(orgId, userId, pack.warehouse_id, 'pack')
    if (!pack.scanned_order_at) throw new BadRequestException('Bipe o pedido antes de fechar a conferência.')
    if (pack.requires_photo && !pack.photo_url) throw new BadRequestException('Este pedido exige foto antes de fechar.')
    // etiqueta já saiu na bipagem → a conferência é o último passo: fecha = expedido
    const { data: et } = await supabaseAdmin.from('shipment_labels').select('id')
      .eq('organization_id', orgId).eq('fulfillment_order_id', pack.fulfillment_order_id).limit(1)
    const jaTemEtiqueta = ((et ?? []) as unknown[]).length > 0
    const agora = new Date().toISOString()
    await supabaseAdmin.from('pack_tasks').update(jaTemEtiqueta
      ? { status: 'shipped', packed_at: agora, packed_by: userId, shipped_at: agora }
      : { status: 'packed', packed_at: agora, packed_by: userId }).eq('id', packId).eq('organization_id', orgId)
    await supabaseAdmin.from('fulfillment_orders').update({ status: jaTemEtiqueta ? 'shipped' : 'packed' }).eq('id', pack.fulfillment_order_id).eq('organization_id', orgId)
    await this.log(orgId, userId, 'pack_complete', { warehouseId: pack.warehouse_id, packTaskId: packId, fulfillmentOrderId: pack.fulfillment_order_id, payload: { expedido: jaTemEtiqueta } })
    return { ok: true, expedido: jaTemEtiqueta }
  }

  // ════════════════════════════════════════════════════════════════════
  // DAMAGE + LABELS + DASHBOARD
  // ════════════════════════════════════════════════════════════════════

  async reportDamage(orgId: string, userId: string, input: {
    warehouseId?: string; pickTaskId?: string; fulfillmentOrderId?: string
    sku: string; severity: DamageSeverity; description?: string
    photosBase64?: string[]; resolution?: DamageResolution
  }) {
    if (!input.sku) throw new BadRequestException('SKU obrigatório.')
    const warehouseId = await this.resolveWarehouse(orgId, input.warehouseId)

    const photoPaths: string[] = []
    for (const b64 of (input.photosBase64 ?? []).slice(0, 5)) {
      try {
        const { buffer, mime, ext } = decodeImage(b64)
        const path = `${orgId}/damage/${Date.now()}-${photoPaths.length}.${ext}`
        const { error } = await supabaseAdmin.storage.from(FULFILLMENT_BUCKET).upload(path, buffer, { contentType: mime, upsert: false })
        if (!error) photoPaths.push(path)
      } catch { /* ignora foto inválida */ }
    }

    // IA de triagem (best-effort, só se ligada)
    let aiSeverity: string | null = null, aiResolution: string | null = null, aiConfidence: number | null = null, aiAnalysis: Record<string, unknown> | null = null
    const settings = await this.getSettings(orgId)
    if (settings.ai_damage_triage_enabled && photoPaths.length > 0) {
      const signed = await this.labels.signedUrl(photoPaths[0], 600)
      if (signed) {
        const triage = await this.ai.triageDamage({ orgId, sku: input.sku, imageUrl: signed, description: input.description })
        if (triage) { aiSeverity = triage.severity ?? null; aiResolution = triage.resolution ?? null; aiConfidence = triage.confidence ?? null; aiAnalysis = triage.analysis ?? null }
      }
    }

    const { data, error } = await supabaseAdmin.from('damage_reports').insert({
      organization_id: orgId, warehouse_id: warehouseId, reported_by: userId,
      pick_task_id: input.pickTaskId ?? null, fulfillment_order_id: input.fulfillmentOrderId ?? null,
      sku: input.sku, severity: input.severity, description: input.description ?? null,
      photo_urls: photoPaths, resolution: input.resolution ?? 'pending',
      ai_suggested_severity: aiSeverity, ai_suggested_resolution: aiResolution, ai_confidence: aiConfidence, ai_analysis: aiAnalysis,
    }).select('id').maybeSingle()
    if (error) throw new BadRequestException(`Erro ao registrar avaria: ${error.message}`)

    await this.log(orgId, userId, 'damage_reported', { warehouseId, pickTaskId: input.pickTaskId, fulfillmentOrderId: input.fulfillmentOrderId, payload: { sku: input.sku, severity: input.severity } })
    return { ok: true, id: (data as { id: string } | null)?.id, aiSuggested: aiSeverity ? { severity: aiSeverity, resolution: aiResolution, confidence: aiConfidence } : null }
  }

  async printLabel(orgId: string, userId: string, fulfillmentOrderId: string, origem: 'conferencia' | 'bipagem' = 'conferencia', remoto = false) {
    // Modo teste (settings.test_mode): etiqueta de ML sai simulada, sem chamar a API
    // do ML — garante que nada é enviado à plataforma durante a fase de validação.
    const { testMode } = fluxoFiscal(await this.getSettings(orgId))
    const r = await this.registrarEtiqueta(orgId, userId, fulfillmentOrderId, { testMode, origem })
    const { storagePath: _sp, ...resposta } = r
    // celular/app: não tem QZ Tray → a etiqueta vai pra FILA e o computador da
    // etiquetadora (estação de impressão) imprime
    if (remoto && r.format === 'PDF' && r.storagePath) {
      const fo = await this.getFo(orgId, fulfillmentOrderId)
      const { data: job, error } = await supabaseAdmin.from('fulfillment_print_jobs').insert({
        organization_id: orgId, fulfillment_order_id: fulfillmentOrderId, reference: fo.reference,
        storage_path: r.storagePath, tracking_code: (r as { trackingCode?: string | null }).trackingCode ?? null, created_by: userId,
      }).select('id').maybeSingle()
      if (error) throw new BadRequestException(`Não consegui mandar para a fila de impressão: ${error.message}`)
      this.logger.log(`[print-jobs] enfileirada pedido=${fo.reference} job=${(job as { id: string } | null)?.id?.slice(0, 8)}`)
      return { ...resposta, pdfBase64: null, jobId: (job as { id: string } | null)?.id ?? null, estacaoOnline: this.estacaoOnline(orgId) }
    }
    const pdfBase64 = r.format === 'PDF' && r.storagePath ? await this.labels.fileBase64(r.storagePath) : null
    return { ...resposta, pdfBase64 }
  }

  // ── Fila de impressão remota (celular → computador da etiquetadora) ──────
  /** última vez que um computador-estação buscou trabalhos, por org */
  private readonly ultimaEstacao = new Map<string, number>()
  private estacaoOnline(orgId: string): boolean {
    const t = this.ultimaEstacao.get(orgId)
    return !!t && Date.now() - t < 30_000
  }

  /** Estação de impressão (computador com QZ Tray): pega os trabalhos pendentes já
   *  com o PDF. Trabalho "imprimindo" parado há 2 min volta pra fila. */
  async printJobsProximos(orgId: string) {
    this.ultimaEstacao.set(orgId, Date.now())
    const agora = new Date()
    await supabaseAdmin.from('fulfillment_print_jobs').update({ status: 'pending', claimed_at: null })
      .eq('organization_id', orgId).eq('status', 'printing').lt('claimed_at', new Date(agora.getTime() - 120_000).toISOString())
    const { data: pend } = await supabaseAdmin.from('fulfillment_print_jobs').select('id')
      .eq('organization_id', orgId).eq('status', 'pending').gte('created_at', new Date(agora.getTime() - 86400_000).toISOString())
      .order('created_at', { ascending: true }).limit(5)
    const ids = ((pend ?? []) as Array<{ id: string }>).map((j) => j.id)
    if (!ids.length) return { jobs: [] }
    const { data: pegos } = await supabaseAdmin.from('fulfillment_print_jobs')
      .update({ status: 'printing', claimed_at: agora.toISOString() })
      .eq('organization_id', orgId).eq('status', 'pending').in('id', ids)
      .select('id, reference, storage_path, tracking_code, created_at')
    const jobs = []
    for (const j of (pegos ?? []) as Array<{ id: string; reference: string | null; storage_path: string; tracking_code: string | null; created_at: string }>) {
      const pdfBase64 = await this.labels.fileBase64(j.storage_path)
      if (!pdfBase64) {
        await supabaseAdmin.from('fulfillment_print_jobs').update({ status: 'error', error: 'Arquivo da etiqueta não encontrado.' }).eq('id', j.id)
        continue
      }
      jobs.push({ id: j.id, reference: j.reference, trackingCode: j.tracking_code, createdAt: j.created_at, pdfBase64 })
    }
    return { jobs }
  }

  async printJobResultado(orgId: string, jobId: string, body: { ok: boolean; erro?: string | null; impressora?: string | null }) {
    await supabaseAdmin.from('fulfillment_print_jobs').update(body.ok
      ? { status: 'done', printed_at: new Date().toISOString(), printer: body.impressora ?? null, error: null }
      : { status: 'error', error: (body.erro ?? 'Falha na impressão').slice(0, 500), printer: body.impressora ?? null })
      .eq('organization_id', orgId).eq('id', jobId)
    if (!body.ok) this.logger.warn(`[print-jobs] job=${jobId.slice(0, 8)} falhou: ${body.erro}`)
    return { ok: true }
  }

  /** Celular pede de novo (falhou ou ficou parado): o trabalho volta pra fila. */
  async printJobReenviar(orgId: string, jobId: string) {
    const { data } = await supabaseAdmin.from('fulfillment_print_jobs')
      .update({ status: 'pending', claimed_at: null, error: null, created_at: new Date().toISOString() })
      .eq('organization_id', orgId).eq('id', jobId).select('id').maybeSingle()
    if (!data) throw new NotFoundException('Trabalho de impressão não encontrado.')
    return { ok: true }
  }

  /** Situação do trabalho (o celular acompanha até "impressa"). */
  async printJobStatus(orgId: string, jobId: string) {
    const { data } = await supabaseAdmin.from('fulfillment_print_jobs').select('id, status, error, printer, printed_at')
      .eq('organization_id', orgId).eq('id', jobId).maybeSingle()
    if (!data) throw new NotFoundException('Trabalho de impressão não encontrado.')
    return { ...(data as Record<string, unknown>), estacaoOnline: this.estacaoOnline(orgId) }
  }

  /** NF-e do pedido ML pelo EMISSOR DO ML: pede a emissão (se ainda não houver) e
   *  devolve a situação. Idempotente — a tela chama de novo até 'autorizada'. */
  async notaMlDoPedido(orgId: string, userId: string | null, foId: string): Promise<NotaMlStatus> {
    const fo = await this.getFo(orgId, foId)
    const ehMl = fo.source_type === 'marketplace' && (fo.channel ?? '') === 'mercadolivre'
    if (!ehMl) return { status: 'nao_se_aplica', motivo: 'Pedido não é do Mercado Livre.' }
    const fluxo = fluxoFiscal(await this.getSettings(orgId))
    if (fluxo.emissorNfMl !== 'mercadolivre') return { status: 'nao_se_aplica', motivo: 'Nota do ML configurada para o emissor do e-Click.' }
    if (fluxo.testMode) return { status: 'nao_se_aplica', motivo: 'Modo teste: nota não é emitida.' }
    const r = await this.labels.emitirNotaMl(orgId, fo)
    await this.salvarNfMl(orgId, foId, r)
    // operator_actions tem CHECK fechado de action_type → registro vai pro log do servidor
    if (r.status !== 'pendente') this.logger.log(`[nf-ml] fo=${foId.slice(0, 8)} ${userId ? 'tela' : 'auto'} → ${r.status}${r.status === 'erro' ? ': ' + r.erro : ''}`)
    return r
  }

  /** Grava a situação da nota em TODOS os pedidos da mesma caixa (carrinho ML = 1 nota). */
  private async salvarNfMl(orgId: string, foId: string, r: NotaMlStatus): Promise<void> {
    if (r.status === 'nao_se_aplica') return
    if (r.status === 'pendente' && r.situacao === 'nao_emitida') return
    const ids = (await this.fosDoMesmoEnvio(orgId, foId)).map((f) => f.id)
    await supabaseAdmin.from('fulfillment_orders').update({
      nf_ml_status: r.status,
      nf_ml_numero: r.status === 'autorizada' && r.numero != null ? String(r.numero) : null,
      nf_ml_erro: r.status === 'erro' ? r.erro : null,
      nf_ml_checked_at: new Date().toISOString(),
    }).eq('organization_id', orgId).in('id', ids.length ? ids : [foId])
  }

  /** Rotina (cron): notas do ML que ficaram "em processamento" (instabilidade ML/SEFAZ)
   *  depois que a tela da bipagem foi fechada. Só CONSULTA o ML — não emite nada.
   *  Autorizada → o pedido aparece em "Etiqueta pronta para imprimir". */
  async conferirNotasMlPendentes(orgId: string): Promise<{ conferidas: number; autorizadas: number }> {
    const fluxo = fluxoFiscal(await this.getSettings(orgId))
    if (fluxo.emissorNfMl !== 'mercadolivre' || fluxo.testMode) return { conferidas: 0, autorizadas: 0 }
    const desde = new Date(Date.now() - 7 * 86400_000).toISOString()
    const { data } = await supabaseAdmin.from('fulfillment_orders').select('*')
      .eq('organization_id', orgId).eq('source_type', 'marketplace').eq('channel', 'mercadolivre')
      .eq('status', 'packing').gte('updated_at', desde)
      .or('nf_ml_status.is.null,nf_ml_status.eq.pendente,nf_ml_status.eq.erro')
      .order('updated_at', { ascending: false }).limit(60)
    const vistos = new Set<string>()
    let conferidas = 0, autorizadas = 0
    for (const fo of (data ?? []) as Array<Record<string, any>>) {
      const chave = (fo.shipment_id as string | null) ?? (fo.id as string)
      if (vistos.has(chave)) continue
      vistos.add(chave)
      try {
        const r = await this.labels.emitirNotaMl(orgId, fo as any, { soConsultar: true })
        await this.salvarNfMl(orgId, fo.id as string, r)
        conferidas++
        if (r.status === 'autorizada' && fo.nf_ml_status !== 'autorizada') {
          autorizadas++
          this.logger.log(`[nf-ml] conferência fo=${String(fo.id).slice(0, 8)} pedido=${fo.reference} → autorizada nº ${r.numero ?? '?'} (etiqueta pronta)`)
        }
      } catch (e) {
        this.logger.warn(`[nf-ml] conferência fo=${String(fo.id).slice(0, 8)}: ${(e as Error).message}`)
      }
    }
    return { conferidas, autorizadas }
  }

  /** Pedidos ML separados aguardando nota/etiqueta — 1 linha por caixa. */
  async notasMlAguardandoEtiqueta(orgId: string, warehouseId?: string) {
    let q = supabaseAdmin.from('fulfillment_orders')
      .select('id, reference, customer, shipment_id, nf_ml_status, nf_ml_numero, nf_ml_erro, nf_ml_checked_at, platform_handling_deadline, sla_deadline')
      .eq('organization_id', orgId).eq('source_type', 'marketplace').eq('channel', 'mercadolivre')
      .eq('status', 'packing').not('nf_ml_status', 'is', null)
      .gte('updated_at', new Date(Date.now() - 7 * 86400_000).toISOString())
      .order('updated_at', { ascending: true }).limit(100)
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    const porCaixa = new Map<string, { foId: string; refs: string[]; cliente: string | null; nfStatus: string; numero: string | null; erro: string | null; conferidaEm: string | null; prazo: string | null }>()
    for (const r of (data ?? []) as Array<Record<string, any>>) {
      const k = (r.shipment_id as string | null) ?? (r.id as string)
      const c = porCaixa.get(k) ?? { foId: r.id, refs: [], cliente: r.customer?.name ?? null, nfStatus: r.nf_ml_status, numero: r.nf_ml_numero ?? null, erro: r.nf_ml_erro ?? null, conferidaEm: r.nf_ml_checked_at ?? null, prazo: r.platform_handling_deadline ?? r.sla_deadline ?? null }
      if (r.reference && !c.refs.includes(r.reference)) c.refs.push(r.reference)
      porCaixa.set(k, c)
    }
    // caixa com pedido ainda sem separar (carrinho ML) NÃO está pronta: a etiqueta
    // ficaria travada em "falta separar" — some daqui até a bipagem fechar a caixa
    const envios = [...porCaixa.keys()].filter((k) => !(data ?? []).some((r: any) => r.id === k))
    if (envios.length) {
      const { data: abertos } = await supabaseAdmin.from('fulfillment_orders').select('shipment_id')
        .eq('organization_id', orgId).in('shipment_id', envios).in('status', ['received', 'picking', 'blocked'])
      for (const r of (abertos ?? []) as Array<{ shipment_id: string }>) porCaixa.delete(r.shipment_id)
    }
    return [...porCaixa.values()].map((c) => ({ ...c, reference: c.refs.length > 1 ? `${c.refs[0]} +${c.refs.length - 1}` : (c.refs[0] ?? c.foId.slice(0, 8)) }))
  }

  /** Separação terminou (todos os itens bipados) → já pede a NF ao ML em segundo
   *  plano: quando o pedido chega na conferência a nota costuma estar autorizada. */
  private aoTerminarSeparacao(orgId: string, foId: string): void {
    void (async () => {
      const { data } = await supabaseAdmin.from('pick_tasks').select('status')
        .eq('organization_id', orgId).eq('fulfillment_order_id', foId).neq('status', 'cancelled')
      const ts = (data ?? []) as Array<{ status: string }>
      if (!ts.length || !ts.every((t) => t.status === 'picked')) return
      const r = await this.notaMlDoPedido(orgId, null, foId)
      if (r.status !== 'nao_se_aplica') this.logger.log(`[nf-ml] auto fo=${foId.slice(0, 8)} → ${r.status}${r.status === 'erro' ? ': ' + r.erro : ''}`)
    })().catch((e) => this.logger.warn(`[nf-ml] auto fo=${foId.slice(0, 8)}: ${(e as Error).message}`))
  }

  // ════════════════════════════════════════════════════════════════════
  // ETIQUETAS DO DIA — operação simples (sem bipar): lista os envios das
  // contas ATIVAS prontos pra despachar e imprime a etiqueta REAL direto na
  // térmica. Grava no mesmo lugar da expedição completa (fulfillment_order +
  // shipment_labels + operator_actions): na virada o histórico já está lá.
  // ════════════════════════════════════════════════════════════════════

  async etiquetasPendentes(orgId: string, sinceDays = 10) {
    const contas = await this.accounts.activeAccounts(orgId)
    const since = new Date(Date.now() - Math.min(Math.max(sinceDays, 1), 30) * 86400_000).toISOString()
    // substatus do ML em que a etiqueta do vendedor está disponível
    const IMPRIMIVEL = ['ready_to_print', 'printed']
    const envios: EtiquetaEnvio[] = []

    for (const conta of contas.filter((c) => c.platform === 'mercadolivre')) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('external_order_id, sku, product_title, quantity, buyer_name, shipping_id, sold_at, created_at, pack_id:raw_data->pack_id')
        .eq('organization_id', orgId).eq('seller_id', conta.external_account_id)
        .eq('status', 'paid').gte('created_at', since).not('shipping_id', 'is', null)
        .order('created_at', { ascending: true }).limit(500)
      const linhas = (data ?? []) as unknown as Array<{
        external_order_id: string; sku: string; product_title: string | null; quantity: number | null
        buyer_name: string | null; shipping_id: string; sold_at: string | null; created_at: string; pack_id: number | string | null
      }>
      // um envio = uma etiqueta (carrinho com vários pedidos divide o mesmo shipment)
      const porEnvio = new Map<string, typeof linhas>()
      for (const l of linhas) {
        const k = String(l.shipping_id)
        if (!porEnvio.has(k)) porEnvio.set(k, [])
        porEnvio.get(k)!.push(l)
      }
      if (porEnvio.size === 0) continue

      let situacao: Map<string, MlShipmentStatus>
      try {
        situacao = await this.labels.mlShipments(orgId, Number(conta.external_account_id), [...porEnvio.keys()])
      } catch (e) {
        this.logger.warn(`[etiquetas] conta ${conta.label ?? conta.external_account_id}: ${(e as Error).message}`)
        continue
      }

      for (const [shipmentId, ls] of porEnvio) {
        const s = situacao.get(shipmentId)
        if (!s || s.status !== 'ready_to_ship' || s.logisticType === 'fulfillment') continue
        const aguardandoNota = s.substatus === 'invoice_pending'
        if (!aguardandoNota && !IMPRIMIVEL.includes(s.substatus ?? '')) continue // já no CD/transportadora
        envios.push({
          shipmentId, accountId: conta.id, contaLabel: conta.label, platform: conta.platform,
          pedidos: [...new Set(ls.map((l) => l.external_order_id))],
          packId: ls[0].pack_id != null ? String(ls[0].pack_id) : null,
          comprador: ls[0].buyer_name,
          itens: ls.map((l) => ({ sku: l.sku, title: l.product_title, qty: Number(l.quantity) || 1 })),
          vendidoEm: ls[0].sold_at ?? ls[0].created_at,
          substatus: s.substatus, logisticType: s.logisticType,
          prazoDespacho: s.handlingDeadline, rastreio: s.trackingCode,
          podeImprimir: !aguardandoNota,
          motivo: aguardandoNota ? 'Aguardando nota fiscal no Mercado Livre' : null,
          impressoNoMl: s.substatus === 'printed',
          impressoPorNosEm: null,
        })
      }
    }

    // quando NÓS imprimimos (pedido → fulfillment_order → shipment_labels)
    const todos = [...new Set(envios.flatMap((e) => e.pedidos))]
    if (todos.length) {
      const { data: fos } = await supabaseAdmin
        .from('fulfillment_orders').select('id, source_id')
        .eq('organization_id', orgId).eq('source_type', 'marketplace').in('source_id', todos)
      const snByFo = new Map(((fos ?? []) as Array<{ id: string; source_id: string }>).map((f) => [f.id, f.source_id]))
      if (snByFo.size) {
        const { data: labs } = await supabaseAdmin
          .from('shipment_labels').select('fulfillment_order_id, printed_at')
          .eq('organization_id', orgId).in('fulfillment_order_id', [...snByFo.keys()])
        const ultima = new Map<string, string>()
        for (const l of (labs ?? []) as Array<{ fulfillment_order_id: string; printed_at: string | null }>) {
          const sn = snByFo.get(l.fulfillment_order_id)
          if (sn && l.printed_at && (!ultima.has(sn) || l.printed_at > ultima.get(sn)!)) ultima.set(sn, l.printed_at)
        }
        for (const e of envios) e.impressoPorNosEm = e.pedidos.map((p) => ultima.get(p)).filter((v): v is string => !!v).sort().pop() ?? null
      }
    }

    envios.sort((a, b) => (a.prazoDespacho ?? '9999').localeCompare(b.prazoDespacho ?? '9999'))
    return {
      contas: contas.map((c) => ({
        id: c.id, label: c.label, platform: c.platform, externalAccountId: c.external_account_id,
        // Shopee tem fluxo próprio (organizar envio → gerar documento) — próxima etapa
        suportado: c.platform === 'mercadolivre',
      })),
      envios,
      geradoEm: new Date().toISOString(),
    }
  }

  /** Imprime a etiqueta REAL de um pedido de marketplace pela tela de Etiquetas.
   *  Ignora o modo teste da expedição de propósito: esta tela é a operação de
   *  verdade. Cria o fulfillment_order se ainda não existir (idempotente) e
   *  devolve o PDF em base64 pra ir direto à impressora. */
  async imprimirEtiquetaPedido(orgId: string, userId: string, externalOrderId: string) {
    const { fulfillmentOrderId } = await this.seed(orgId, { source: 'marketplace', externalOrderId })
    const r = await this.registrarEtiqueta(orgId, userId, fulfillmentOrderId, { testMode: false, origem: 'etiquetas' })
    if (r.format === 'NONE') throw new BadRequestException(r.message ?? 'Este envio não tem etiqueta do vendedor.')
    // a separação não passou pelo sistema: tarefas abertas são encerradas pra não
    // ficarem penduradas na fila de quem for bipar depois da virada
    await supabaseAdmin.from('pick_tasks').update({ status: 'cancelled' })
      .eq('fulfillment_order_id', fulfillmentOrderId).eq('organization_id', orgId).in('status', ['pending', 'in_progress'])
    const pdfBase64 = r.storagePath ? await this.labels.fileBase64(r.storagePath) : null
    const { storagePath: _sp, ...resposta } = r
    return { ...resposta, fulfillmentOrderId, pdfBase64 }
  }

  /** Gera a etiqueta, grava em shipment_labels, marca o pedido como despachado e
   *  registra quem imprimiu. Compartilhado entre a conferência e a tela de Etiquetas. */
  private async registrarEtiqueta(orgId: string, userId: string, fulfillmentOrderId: string, opts: { testMode: boolean; origem: 'conferencia' | 'etiquetas' | 'bipagem' }) {
    const fo = await this.getFo(orgId, fulfillmentOrderId)
    const items = await this.itemsByFoOne(orgId, fulfillmentOrderId)
    // TRAVA FISCAL (settings.nf_antes_da_etiqueta): NF-e autorizada antes da etiqueta
    // e, na conferência, itens da nota = itens separados. Modo teste não trava.
    const fluxo = fluxoFiscal(await this.getSettings(orgId))
    const exigirNota = fluxo.nfAntesDaEtiqueta && !opts.testMode
    if (opts.origem !== 'etiquetas') await this.exigirPacoteCompleto(orgId, fulfillmentOrderId)
    const separado = exigirNota && opts.origem !== 'etiquetas' ? await this.separadoPorSku(orgId, fulfillmentOrderId) : undefined
    const ehMl = fo.source_type === 'marketplace' && (fo.channel ?? '') === 'mercadolivre'
    // Shopee/TikTok: a nota é do emissor do e-Click (fulfillment_invoices, Fiscal → Fila).
    // Loja própria/B2B ainda não têm emissão no e-Click (a fila fiscal só lê `orders`
    // de marketplace) — travar aqui impediria o despacho, então não trava.
    if (exigirNota && !ehMl && fo.source_type === 'marketplace') await this.exigirNotaPropria(orgId, fulfillmentOrderId, separado)
    // impressos na etiqueta: nº dos pedidos do envio + código de quem fez a operação
    const pedidos = ehMl ? (await this.fosDoMesmoEnvio(orgId, fulfillmentOrderId)).map((g) => String(g.reference ?? '')).filter((r) => /^\d+$/.test(r)) : undefined
    const operador = await this.codigoOperador(orgId, userId, fulfillmentOrderId)
    const result: LabelResult = await this.labels.generate(orgId, fo, items, { testMode: opts.testMode, exigirNota: exigirNota && ehMl, separado: ehMl ? separado : undefined, pedidos, operador })
    // nota do emissor do ML fica no histórico da etiqueta — NÃO vai pra
    // fulfillment_invoices (lá ela ganharia botão de cancelar pela SEFAZ do e-Click)
    const notaLog = result.nota ? { chave: result.nota.chave, numero: result.nota.numero, serie: result.nota.serie, emissor: 'mercadolivre', conferencia: separado ? 'match' : 'not_checked' } : undefined

    // Mercado Envios Full: sem etiqueta do vendedor (ML gerencia). Não cria
    // registro de etiqueta nem marca como expedido — não há ação de despacho.
    if (result.format === 'NONE') {
      await this.log(orgId, userId, 'label_printed', { fulfillmentOrderId, payload: { managed: true, note: result.note, origem: opts.origem } })
      return { ok: true, managed: true, format: 'NONE' as const, trackingCode: result.trackingCode, labelUrl: null, message: result.note ?? 'Envio gerenciado pelo Mercado Livre (Full).', storagePath: null }
    }

    const { data, error } = await supabaseAdmin.from('shipment_labels').insert({
      organization_id: orgId, fulfillment_order_id: fulfillmentOrderId,
      marketplace: result.marketplace, tracking_code: result.trackingCode,
      label_format: result.format, label_url: result.storagePath, printed_at: new Date().toISOString(), printed_by: userId,
    }).select('id').maybeSingle()
    if (error) throw new BadRequestException(`Erro ao salvar etiqueta: ${error.message}`)

    // etiqueta na BIPAGEM (fluxo do dono, 14/12): a bipagem já conferiu item/kit →
    // pacote etiquetado = PRONTO PRA EXPEDIR ('packed'). Não é 'shipped': a saída é
    // confirmada no fim (conferência de pacotes) ou pelo ML ao entregar na agência.
    // Nos outros caminhos a etiqueta é o próprio despacho.
    // pacote com vários pedidos (mesmo envio): a etiqueta vale pra todos
    const doPacote = opts.origem === 'etiquetas' ? [fulfillmentOrderId] : (await this.fosDoMesmoEnvio(orgId, fulfillmentOrderId)).map((g) => g.id)
    const idsPacote = doPacote.length ? doPacote : [fulfillmentOrderId]
    if (opts.origem === 'bipagem') {
      const agora = new Date().toISOString()
      await supabaseAdmin.from('fulfillment_orders').update({ status: 'packed' }).in('id', idsPacote).eq('organization_id', orgId).in('status', ['picking', 'packing'])
      await supabaseAdmin.from('pack_tasks').update({ status: 'packed', packed_at: agora, packed_by: userId })
        .in('fulfillment_order_id', idsPacote).eq('organization_id', orgId).in('status', ['awaiting_pick', 'ready_to_pack', 'in_progress'])
    } else {
      await supabaseAdmin.from('fulfillment_orders').update({ status: 'shipped' }).in('id', idsPacote).eq('organization_id', orgId)
      await supabaseAdmin.from('pack_tasks').update({ status: 'shipped', shipped_at: new Date().toISOString() }).in('fulfillment_order_id', idsPacote).eq('organization_id', orgId)
    }
    await this.log(orgId, userId, 'label_printed', { fulfillmentOrderId, payload: { format: result.format, tracking: result.trackingCode, origem: opts.origem, nota: notaLog, operador: operador ?? undefined } })

    const signedUrl = await this.labels.signedUrl(result.storagePath, 600)
    return { ok: true, managed: false, id: (data as { id: string } | null)?.id, format: result.format, trackingCode: result.trackingCode, labelUrl: signedUrl, message: null as string | null, storagePath: result.storagePath }
  }

  async dashboard(orgId: string, warehouseId?: string) {
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)

    // contagem só do que aparece nas filas (sem conta desativada / pedido já despachado)
    const pickCountQ = supabaseAdmin.from('pick_tasks').select('fulfillment_order_id').eq('organization_id', orgId).in('status', ['pending', 'in_progress']).limit(2000)
    const packCountQ = supabaseAdmin.from('pack_tasks').select('fulfillment_order_id').eq('organization_id', orgId).in('status', ['ready_to_pack', 'in_progress']).limit(2000)
    if (warehouseId) { pickCountQ.eq('warehouse_id', warehouseId); packCountQ.eq('warehouse_id', warehouseId) }
    const [{ data: pickRows }, { data: packRows }] = await Promise.all([pickCountQ, packCountQ])
    const pickFo = ((pickRows ?? []) as Array<{ fulfillment_order_id: string }>).map((r) => r.fulfillment_order_id)
    const packFo = ((packRows ?? []) as Array<{ fulfillment_order_id: string }>).map((r) => r.fulfillment_order_id)
    const queueRefs = await this.foRefs(orgId, [...new Set([...pickFo, ...packFo])])
    const pickQueue = pickFo.filter((id) => isFoVisible(queueRefs.get(id))).length
    const packQueue = packFo.filter((id) => isFoVisible(queueRefs.get(id))).length
    const inactive = await this.accounts.inactiveAccounts(orgId)

    const { data: actions } = await supabaseAdmin
      .from('operator_actions').select('id, action_type, user_id, fulfillment_order_id, payload, created_at')
      .eq('organization_id', orgId).gte('created_at', since)
      .order('created_at', { ascending: false }).limit(50)

    const { count: damagesToday } = await supabaseAdmin
      .from('damage_reports').select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId).gte('created_at', todayStart.toISOString())

    const { count: mismatch24h } = await supabaseAdmin
      .from('operator_actions').select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId).eq('action_type', 'scan_mismatch').gte('created_at', since)

    // Atrasados: pedidos com SLA vencido ainda não despachados
    const nowIso = new Date().toISOString()
    const soonIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString()
    const lateQ = supabaseAdmin.from('fulfillment_orders').select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId).in('status', ['received', 'picking', 'packing'])
      .not('sla_deadline', 'is', null).lt('sla_deadline', nowIso)
    const dueSoonQ = supabaseAdmin.from('fulfillment_orders').select('id', { count: 'exact', head: true })
      .eq('organization_id', orgId).in('status', ['received', 'picking', 'packing'])
      .not('sla_deadline', 'is', null).gte('sla_deadline', nowIso).lt('sla_deadline', soonIso)
    if (warehouseId) { lateQ.eq('warehouse_id', warehouseId); dueSoonQ.eq('warehouse_id', warehouseId) }
    if (inactive.ids.size) {
      // NOT IN sozinho descartaria account_id nulo (b2b antigo) — por isso o OR
      const semInativas = `account_id.is.null,account_id.not.in.(${[...inactive.ids].join(',')})`
      lateQ.or(semInativas); dueSoonQ.or(semInativas)
    }
    const [{ count: lateCount }, { count: dueSoonCount }] = await Promise.all([lateQ, dueSoonQ])

    return {
      pickQueue,
      packQueue,
      damagesToday: damagesToday ?? 0,
      mismatch24h: mismatch24h ?? 0,
      lateCount: lateCount ?? 0,
      dueSoonCount: dueSoonCount ?? 0,
      recentActions: actions ?? [],
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // BOARD (Onda B) — painel tempo real estilo "McDonald's" (KDS)
  //  Pedidos ativos por etapa + urgência (verde/amarelo/vermelho) pelo prazo
  //  REAL da plataforma (platform_handling_deadline ?? sla_deadline).
  // ════════════════════════════════════════════════════════════════════
  async board(orgId: string, warehouseId?: string) {
    let q = supabaseAdmin
      .from('fulfillment_orders')
      .select('id, reference, channel, status, items_count, sla_deadline, platform_handling_deadline, logistic_type, account_id, company_id, customer, created_at, block_reason, source_type, source_id')
      .eq('organization_id', orgId)
      .in('status', ['received', 'picking', 'packing', 'packed', 'blocked'])
      .order('sla_deadline', { ascending: true, nullsFirst: false })
      .limit(500)
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    const inactive = await this.accounts.inactiveAccounts(orgId)
    const orders = ((data ?? []) as Array<{
      id: string; reference: string | null; channel: string | null; status: string; items_count: number
      sla_deadline: string | null; platform_handling_deadline: string | null; logistic_type: string | null
      account_id: string | null; company_id: string | null; customer: { name?: string } | null; created_at: string
      block_reason: string | null; source_type?: string | null; source_id?: string | null
    }>).filter((o) => !o.account_id || !inactive.ids.has(o.account_id))
    // M2 — cancelados no marketplace DEPOIS de separados (48 h): itens a devolver à prateleira
    let rq = supabaseAdmin
      .from('fulfillment_orders')
      .select('id, reference, channel, status, items_count, sla_deadline, platform_handling_deadline, logistic_type, account_id, company_id, customer, created_at, block_reason')
      .eq('organization_id', orgId).eq('status', 'cancelled')
      .ilike('block_reason', `%${DEVOLVER}%`)
      .gte('updated_at', new Date(Date.now() - 48 * 3600_000).toISOString())
      .limit(100)
    if (warehouseId) rq = rq.eq('warehouse_id', warehouseId)
    const { data: retData } = await rq
    const returnRows = ((retData ?? []) as typeof orders).filter((o) => !o.account_id || !inactive.ids.has(o.account_id))
    orders.push(...returnRows)

    // labels de conta/empresa (1 lookup cada)
    const accIds = [...new Set(orders.map((o) => o.account_id).filter((x): x is string => !!x))]
    const compIds = [...new Set(orders.map((o) => o.company_id).filter((x): x is string => !!x))]
    const accMap = new Map<string, { label: string | null; platform: string }>()
    const compMap = new Map<string, string>()
    if (accIds.length) {
      const { data: a } = await supabaseAdmin.from('fulfillment_accounts').select('id, label, platform').in('id', accIds)
      for (const r of (a ?? []) as Array<{ id: string; label: string | null; platform: string }>) accMap.set(r.id, { label: r.label, platform: r.platform })
    }
    if (compIds.length) {
      const { data: c } = await supabaseAdmin.from('fulfillment_companies').select('id, name').in('id', compIds)
      for (const r of (c ?? []) as Array<{ id: string; name: string }>) compMap.set(r.id, r.name)
    }

    // Itens (SKU/nome/qtd/foto) e apelido do comprador — o card do painel/TV mostra
    const { itensPorFo, apelidos } = await this.boardDetalhes(orgId, orders)

    const now = Date.now()
    const soon = now + 2 * 3600_000
    const lanes: Record<'received' | 'picking' | 'packing' | 'awaiting_pickup', BoardCard[]> = { received: [], picking: [], packing: [], awaiting_pickup: [] }
    const blocked: BoardCard[] = []
    const returnToShelf: BoardCard[] = []
    let late = 0, dueSoon = 0
    for (const o of orders) {
      const deadline = o.platform_handling_deadline ?? o.sla_deadline
      const dl = deadline ? new Date(deadline).getTime() : null
      const urgency: BoardCard['urgency'] = o.status === 'cancelled' || dl == null ? 'none' : dl < now ? 'late' : dl < soon ? 'soon' : 'ok'
      if (urgency === 'late') late++; else if (urgency === 'soon') dueSoon++
      const card: BoardCard = {
        id: o.id,
        reference: o.reference ?? o.id.slice(0, 8),
        channel: o.channel,
        platform: o.account_id ? accMap.get(o.account_id)?.platform ?? null : null,
        accountLabel: o.account_id ? accMap.get(o.account_id)?.label ?? null : null,
        companyName: o.company_id ? compMap.get(o.company_id) ?? null : null,
        itemsCount: o.items_count,
        deadline,
        urgency,
        logisticType: o.logistic_type,
        customerName: o.customer?.name ?? null,
        customerNickname: o.source_type === 'marketplace' && o.source_id ? apelidos.get(o.source_id) ?? null : null,
        items: itensPorFo.get(o.id) ?? [],
        status: o.status,
        blockReason: o.block_reason ?? null,
      }
      if (o.status === 'cancelled') returnToShelf.push(card)
      else if (o.status === 'blocked') blocked.push(card)
      else if (o.status === 'received') lanes.received.push(card)
      else if (o.status === 'picking') lanes.picking.push(card)
      else if (o.status === 'packing') lanes.packing.push(card)
      else if (o.status === 'packed') lanes.awaiting_pickup.push(card)
    }
    return {
      lanes,
      blocked,
      returnToShelf,
      counts: {
        received: lanes.received.length,
        picking: lanes.picking.length,
        packing: lanes.packing.length,
        awaiting_pickup: lanes.awaiting_pickup.length,
        blocked: blocked.length,
        returnToShelf: returnToShelf.length,
        late, dueSoon,
      },
      generatedAt: new Date().toISOString(),
    }
  }

  // ════════════════════════════════════════════════════════════════════
  // SAÍDA / EXPEDIÇÃO — último passo: bipa a etiqueta de cada pacote pronto
  // ('packed'), confere a quantidade e confirma a saída do lote (romaneio).
  // ════════════════════════════════════════════════════════════════════

  /** Pacotes prontos pra sair (etiquetados na bipagem ou conferidos) + códigos
   *  que identificam cada um na leitura (rastreio, envio ML, pedido). */
  async saidaQueue(orgId: string, warehouseId?: string) {
    let q = supabaseAdmin.from('fulfillment_orders')
      .select('id, reference, source_id, channel, logistic_type, shipment_id, account_id, customer, items_count, platform_handling_deadline, sla_deadline, updated_at')
      .eq('organization_id', orgId).eq('status', 'packed')
      .order('updated_at', { ascending: true }).limit(500)
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    const fos = (data ?? []) as Array<{
      id: string; reference: string | null; source_id: string | null; channel: string | null; logistic_type: string | null
      shipment_id: string | null; account_id: string | null; customer: { name?: string } | null; items_count: number | null
      platform_handling_deadline: string | null; sla_deadline: string | null; updated_at: string
    }>
    const ids = fos.map((f) => f.id)
    const etiqueta = new Map<string, { tracking: string | null; printedAt: string | null }>()
    const contas = new Map<string, string | null>()
    if (ids.length) {
      const { data: ls } = await supabaseAdmin.from('shipment_labels').select('fulfillment_order_id, tracking_code, printed_at')
        .eq('organization_id', orgId).in('fulfillment_order_id', ids).order('printed_at', { ascending: false })
      for (const l of (ls ?? []) as Array<{ fulfillment_order_id: string; tracking_code: string | null; printed_at: string | null }>) {
        if (!etiqueta.has(l.fulfillment_order_id)) etiqueta.set(l.fulfillment_order_id, { tracking: l.tracking_code, printedAt: l.printed_at })
      }
      const accIds = [...new Set(fos.map((f) => f.account_id).filter((x): x is string => !!x))]
      if (accIds.length) {
        const { data: as } = await supabaseAdmin.from('fulfillment_accounts').select('id, label').eq('organization_id', orgId).in('id', accIds)
        for (const a of (as ?? []) as Array<{ id: string; label: string | null }>) contas.set(a.id, a.label)
      }
    }
    // envio ML: o shipment_id costuma vir do pedido de origem quando o FO não tem
    const semEnvio = fos.filter((f) => !f.shipment_id && f.source_id).map((f) => f.source_id as string)
    const envioDoPedido = new Map<string, string>()
    for (let i = 0; i < semEnvio.length; i += 150) {
      const { data: os } = await supabaseAdmin.from('orders').select('external_order_id, shipping_id')
        .eq('organization_id', orgId).in('external_order_id', semEnvio.slice(i, i + 150)).not('shipping_id', 'is', null)
      for (const o of (os ?? []) as Array<{ external_order_id: string; shipping_id: string | number }>) envioDoPedido.set(String(o.external_order_id), String(o.shipping_id))
    }
    const pacotes = fos.map((f) => {
      const et = etiqueta.get(f.id)
      const envio = f.shipment_id ?? (f.source_id ? envioDoPedido.get(f.source_id) ?? null : null)
      return {
        id: f.id, reference: f.reference ?? f.id.slice(0, 8), channel: f.channel, logisticType: f.logistic_type,
        account: f.account_id ? contas.get(f.account_id) ?? null : null,
        customerName: f.customer?.name ?? null, itemsCount: f.items_count ?? 0,
        deadline: f.platform_handling_deadline ?? f.sla_deadline,
        tracking: et?.tracking ?? null, labelPrintedAt: et?.printedAt ?? null, shipmentId: envio,
        // tudo que pode estar no código de barras / QR da etiqueta
        codes: [...new Set([f.reference, f.source_id, envio, et?.tracking].filter((x): x is string => !!x).map((x) => String(x).trim().toUpperCase()))],
      }
    })
    // pedidos do mesmo envio (carrinho do ML) = 1 pacote físico só
    const porEnvio = new Map<string, (typeof pacotes)[number] & { foIds: string[] }>()
    const unidos: Array<(typeof pacotes)[number] & { foIds: string[] }> = []
    for (const p of pacotes) {
      const atual = p.shipmentId ? porEnvio.get(p.shipmentId) : undefined
      if (atual) {
        atual.foIds.push(p.id)
        atual.reference = `${atual.reference} + ${p.reference}`
        atual.itemsCount += p.itemsCount
        atual.tracking = atual.tracking ?? p.tracking
        atual.codes = [...new Set([...atual.codes, ...p.codes])]
        continue
      }
      const novo = { ...p, foIds: [p.id] }
      if (p.shipmentId) porEnvio.set(p.shipmentId, novo)
      unidos.push(novo)
    }
    return { pacotes: unidos, total: unidos.length, generatedAt: new Date().toISOString() }
  }

  /** Confirma a saída do lote: grava o romaneio e marca os pedidos como expedidos. */
  async confirmarSaida(orgId: string, userId: string, input: { foIds: string[]; pacotes?: number; expected?: number; destino?: string | null; notes?: string | null; warehouseId?: string | null }) {
    const ids = [...new Set((input.foIds ?? []).filter((x) => typeof x === 'string' && x))].slice(0, 500)
    if (!ids.length) throw new BadRequestException('Nenhum pacote conferido.')
    const { data } = await supabaseAdmin.from('fulfillment_orders').select('id, warehouse_id')
      .eq('organization_id', orgId).in('id', ids).eq('status', 'packed')
    const ok = (data ?? []) as Array<{ id: string; warehouse_id: string }>
    if (!ok.length) throw new BadRequestException('Nenhum destes pacotes está pronto pra sair (já expedido ou fora da fila).')
    for (const wh of [...new Set(ok.map((r) => r.warehouse_id))]) await this.assertCan(orgId, userId, wh, 'pack')
    const okIds = ok.map((r) => r.id)
    const { data: rom, error } = await supabaseAdmin.from('fulfillment_dispatches').insert({
      organization_id: orgId, warehouse_id: input.warehouseId ?? ok[0].warehouse_id ?? null, created_by: userId,
      destino: input.destino?.trim() || null, notes: input.notes?.trim() || null,
      packages: Math.min(input.pacotes ?? okIds.length, okIds.length), expected: Math.max(input.expected ?? okIds.length, input.pacotes ?? okIds.length), fo_ids: okIds,
    }).select('id, created_at').maybeSingle()
    if (error) throw new BadRequestException(`Erro ao gravar o romaneio: ${error.message}`)
    const agora = new Date().toISOString()
    await supabaseAdmin.from('fulfillment_orders').update({ status: 'shipped' }).eq('organization_id', orgId).in('id', okIds).eq('status', 'packed')
    await supabaseAdmin.from('pack_tasks').update({ status: 'shipped', shipped_at: agora }).eq('organization_id', orgId).in('fulfillment_order_id', okIds).in('status', ['packed', 'ready_to_pack', 'in_progress'])
    const r = rom as { id: string; created_at: string } | null
    this.logger.log(`[saida] org=${orgId.slice(0, 8)} romaneio=${r?.id.slice(0, 8)} pacotes=${okIds.length}/${input.expected ?? okIds.length}`)
    return { ok: true, romaneioId: r?.id ?? null, createdAt: r?.created_at ?? agora, pacotes: okIds.length, ignorados: ids.length - okIds.length }
  }

  /** Romaneios recentes (histórico + reimpressão). */
  async romaneios(orgId: string, limit = 20) {
    const { data } = await supabaseAdmin.from('fulfillment_dispatches')
      .select('id, created_at, created_by, destino, notes, packages, expected, fo_ids')
      .eq('organization_id', orgId).order('created_at', { ascending: false }).limit(Math.min(Math.max(limit, 1), 100))
    const rows = (data ?? []) as Array<{ id: string; created_at: string; created_by: string | null; destino: string | null; notes: string | null; packages: number; expected: number; fo_ids: string[] }>
    const foIds = [...new Set(rows.flatMap((r) => r.fo_ids))]
    const fo = new Map<string, { reference: string | null; customer: string | null; logistic_type: string | null }>()
    for (let i = 0; i < foIds.length; i += 150) {
      const { data: fs } = await supabaseAdmin.from('fulfillment_orders').select('id, reference, customer, logistic_type')
        .eq('organization_id', orgId).in('id', foIds.slice(i, i + 150))
      for (const f of (fs ?? []) as Array<{ id: string; reference: string | null; customer: { name?: string } | null; logistic_type: string | null }>) fo.set(f.id, { reference: f.reference, customer: f.customer?.name ?? null, logistic_type: f.logistic_type })
    }
    const tracks = new Map<string, string>()
    for (let i = 0; i < foIds.length; i += 150) {
      const { data: ls } = await supabaseAdmin.from('shipment_labels').select('fulfillment_order_id, tracking_code')
        .eq('organization_id', orgId).in('fulfillment_order_id', foIds.slice(i, i + 150)).not('tracking_code', 'is', null)
      for (const l of (ls ?? []) as Array<{ fulfillment_order_id: string; tracking_code: string }>) tracks.set(l.fulfillment_order_id, l.tracking_code)
    }
    return rows.map((r) => ({
      ...r,
      pedidos: r.fo_ids.map((id) => ({ id, reference: fo.get(id)?.reference ?? id.slice(0, 8), customer: fo.get(id)?.customer ?? null, logisticType: fo.get(id)?.logistic_type ?? null, tracking: tracks.get(id) ?? null })),
    }))
  }

  // ════════════════════════════════════════════════════════════════════
  // AGUARDANDO COLETA (Onda C) — staging organizado por empresa → conta
  //  Pedidos embalados (packed) + etiquetados recentes (shipped) prontos pra
  //  o transportador buscar, agrupados por EMPRESA (CNPJ) → CONTA (plataforma).
  // ════════════════════════════════════════════════════════════════════
  async collectionQueue(orgId: string, warehouseId?: string, sinceDays = 3) {
    const since = new Date(Date.now() - Math.min(Math.max(sinceDays, 1), 30) * 86400_000).toISOString()
    let q = supabaseAdmin
      .from('fulfillment_orders')
      .select('id, reference, channel, status, items_count, sla_deadline, platform_handling_deadline, logistic_type, shipment_id, scheduled_pickup_from, scheduled_pickup_to, account_id, company_id, customer, updated_at')
      .eq('organization_id', orgId)
      .in('status', ['packed', 'shipped'])
      .order('updated_at', { ascending: false })
      .limit(500)
    if (warehouseId) q = q.eq('warehouse_id', warehouseId)
    const { data } = await q
    const inactive = await this.accounts.inactiveAccounts(orgId)
    const orders = ((data ?? []) as Array<{
      id: string; reference: string | null; channel: string | null; status: string; items_count: number
      sla_deadline: string | null; platform_handling_deadline: string | null; logistic_type: string | null
      shipment_id: string | null; scheduled_pickup_from: string | null; scheduled_pickup_to: string | null
      account_id: string | null; company_id: string | null; customer: { name?: string } | null; updated_at: string
    }>)
      // shipped só conta como "aguardando coleta" se foi recente (senão é histórico)
      .filter((o) => o.status === 'packed' || o.updated_at >= since)
      .filter((o) => !o.account_id || !inactive.ids.has(o.account_id))

    // labels conta/empresa + tracking
    const accIds = [...new Set(orders.map((o) => o.account_id).filter((x): x is string => !!x))]
    const compIds = [...new Set(orders.map((o) => o.company_id).filter((x): x is string => !!x))]
    const foIds = orders.map((o) => o.id)
    const accMap = new Map<string, { label: string | null; platform: string }>()
    const compMap = new Map<string, string>()
    const trackMap = new Map<string, string>()
    if (accIds.length) {
      const { data: a } = await supabaseAdmin.from('fulfillment_accounts').select('id, label, platform').in('id', accIds)
      for (const r of (a ?? []) as Array<{ id: string; label: string | null; platform: string }>) accMap.set(r.id, { label: r.label, platform: r.platform })
    }
    if (compIds.length) {
      const { data: c } = await supabaseAdmin.from('fulfillment_companies').select('id, name').in('id', compIds)
      for (const r of (c ?? []) as Array<{ id: string; name: string }>) compMap.set(r.id, r.name)
    }
    if (foIds.length) {
      const { data: l } = await supabaseAdmin.from('shipment_labels').select('fulfillment_order_id, tracking_code').in('fulfillment_order_id', foIds)
      for (const r of (l ?? []) as Array<{ fulfillment_order_id: string; tracking_code: string | null }>) if (r.tracking_code) trackMap.set(r.fulfillment_order_id, r.tracking_code)
    }

    // agrupa company → account
    type Row = { id: string; reference: string; status: string; channel: string | null; platform: string | null; logisticType: string | null; tracking: string | null; shipmentId: string | null; scheduledFrom: string | null; scheduledTo: string | null; deadline: string | null; itemsCount: number; customerName: string | null }
    const compGroups = new Map<string, { companyId: string | null; companyName: string; accounts: Map<string, { accountId: string | null; label: string; platform: string; orders: Row[] }> }>()
    for (const o of orders) {
      const compKey = o.company_id ?? '__none__'
      const compName = o.company_id ? compMap.get(o.company_id) ?? 'Empresa' : 'Sem empresa'
      const acc = o.account_id ? accMap.get(o.account_id) : null
      const accKey = o.account_id ?? (o.channel ?? '__none__')
      const accLabel = acc?.label ?? o.channel ?? '—'
      const platform = acc?.platform ?? o.channel ?? '—'
      if (!compGroups.has(compKey)) compGroups.set(compKey, { companyId: o.company_id, companyName: compName, accounts: new Map() })
      const cg = compGroups.get(compKey)!
      if (!cg.accounts.has(accKey)) cg.accounts.set(accKey, { accountId: o.account_id, label: accLabel, platform, orders: [] })
      cg.accounts.get(accKey)!.orders.push({
        id: o.id, reference: o.reference ?? o.id.slice(0, 8), status: o.status, channel: o.channel, platform,
        logisticType: o.logistic_type, tracking: trackMap.get(o.id) ?? null, shipmentId: o.shipment_id,
        scheduledFrom: o.scheduled_pickup_from, scheduledTo: o.scheduled_pickup_to,
        deadline: o.platform_handling_deadline ?? o.sla_deadline, itemsCount: o.items_count, customerName: o.customer?.name ?? null,
      })
    }
    const groups = [...compGroups.values()].map((cg) => {
      const accounts = [...cg.accounts.values()].map((a) => ({ ...a, count: a.orders.length }))
      return { companyId: cg.companyId, companyName: cg.companyName, accounts, count: accounts.reduce((s, a) => s + a.count, 0) }
    }).sort((a, b) => b.count - a.count)

    return { groups, total: orders.length, generatedAt: new Date().toISOString() }
  }

  // ════════════════════════════════════════════════════════════════════
  // HELPERS
  // ════════════════════════════════════════════════════════════════════

  private async log(orgId: string, userId: string, actionType: ActionType, opts: {
    warehouseId?: string | null; pickTaskId?: string; packTaskId?: string; fulfillmentOrderId?: string; payload?: Record<string, unknown>
  }) {
    try {
      await supabaseAdmin.from('operator_actions').insert({
        organization_id: orgId, user_id: userId, warehouse_id: opts.warehouseId ?? null,
        action_type: actionType, pick_task_id: opts.pickTaskId ?? null, pack_task_id: opts.packTaskId ?? null,
        fulfillment_order_id: opts.fulfillmentOrderId ?? null, payload: opts.payload ?? null,
      })
    } catch (e) {
      this.logger.warn(`[log] falha ao gravar operator_action ${actionType}: ${(e as Error).message}`)
    }
  }

  private async markOrderPicking(orgId: string, foId: string) {
    await supabaseAdmin.from('fulfillment_orders').update({ status: 'picking' }).eq('id', foId).eq('organization_id', orgId).eq('status', 'received')
  }

  private async getPickTask(orgId: string, taskId: string) {
    const { data } = await supabaseAdmin.from('pick_tasks').select('*').eq('id', taskId).eq('organization_id', orgId).maybeSingle()
    if (!data) throw new NotFoundException('Tarefa de separação não encontrada.')
    return data as unknown as { id: string; sku: string; expected_barcode: string | null; expected_qty: number; picked_qty: number; status: string; warehouse_id: string; fulfillment_order_id: string }
  }

  private async getPackTask(orgId: string, packId: string) {
    const { data } = await supabaseAdmin.from('pack_tasks').select('*').eq('id', packId).eq('organization_id', orgId).maybeSingle()
    if (!data) throw new NotFoundException('Tarefa de conferência não encontrada.')
    return data as unknown as { id: string; status: string; requires_photo: boolean; photo_url: string | null; scanned_order_at: string | null; warehouse_id: string; fulfillment_order_id: string }
  }

  private async getFo(orgId: string, foId: string) {
    const { data } = await supabaseAdmin.from('fulfillment_orders').select('*').eq('id', foId).eq('organization_id', orgId).maybeSingle()
    if (!data) throw new NotFoundException('Pedido de separação não encontrado.')
    return data as unknown as { id: string; organization_id: string; source_type: string; source_id: string | null; source_order_ids: string[]; channel: string | null; reference: string | null; customer: Record<string, unknown> }
  }

  private async foRefs(orgId: string, foIds: string[]): Promise<Map<string, Record<string, unknown>>> {
    const map = new Map<string, Record<string, unknown>>()
    if (foIds.length === 0) return map
    const { data } = await supabaseAdmin
      .from('fulfillment_orders').select('id, reference, channel, source_type, source_id, customer, items_count, status, account_id, company_id, pick_profile, sla_deadline, platform_handling_deadline, shipment_id')
      .eq('organization_id', orgId).in('id', foIds)
    const orders = (data ?? []) as Array<Record<string, unknown>>
    // apelido do comprador (marketplace) — aparece na fila e na lista impressa
    const { apelidos } = await this.boardDetalhes(orgId, [], orders.map((o) => ({ id: o.id as string, source_type: o.source_type as string | null, source_id: o.source_id as string | null })))
    // Rótulo de conta/empresa: sem isso a fila mostra só "mercadolivre" genérico e o
    // operador não distingue as contas (ex.: VAZZO_ vs V20251215…, Shopee, loja).
    const accIds = [...new Set(orders.map((o) => o.account_id as string | null).filter((x): x is string => !!x))]
    const compIds = [...new Set(orders.map((o) => o.company_id as string | null).filter((x): x is string => !!x))]
    const accMap = new Map<string, { label: string | null; platform: string; active: boolean }>()
    const compMap = new Map<string, string>()
    if (accIds.length) {
      const { data: a } = await supabaseAdmin.from('fulfillment_accounts').select('id, label, platform, is_active').in('id', accIds)
      for (const r of (a ?? []) as Array<{ id: string; label: string | null; platform: string; is_active: boolean }>) accMap.set(r.id, { label: r.label, platform: r.platform, active: r.is_active !== false })
    }
    if (compIds.length) {
      const { data: c } = await supabaseAdmin.from('fulfillment_companies').select('id, name').in('id', compIds)
      for (const r of (c ?? []) as Array<{ id: string; name: string }>) compMap.set(r.id, r.name)
    }
    for (const r of orders) {
      const accId = r.account_id as string | null
      const compId = r.company_id as string | null
      map.set(r.id as string, {
        ...r,
        accountLabel: accId ? accMap.get(accId)?.label ?? null : null,
        platform: accId ? accMap.get(accId)?.platform ?? null : null,
        accountActive: accId ? accMap.get(accId)?.active ?? true : true,
        companyName: compId ? compMap.get(compId) ?? null : null,
        customerNickname: r.source_type === 'marketplace' && r.source_id ? apelidos.get(r.source_id as string) ?? null : null,
      })
    }
    return map
  }

  private async itemsByFo(orgId: string, foIds: string[]): Promise<Map<string, Array<{ sku: string; title: string | null; qty: number }>>> {
    const map = new Map<string, Array<{ sku: string; title: string | null; qty: number }>>()
    if (foIds.length === 0) return map
    const { data } = await supabaseAdmin
      .from('pick_tasks').select('fulfillment_order_id, sku, title, expected_qty')
      .eq('organization_id', orgId).in('fulfillment_order_id', foIds)
    for (const r of (data ?? []) as Array<{ fulfillment_order_id: string; sku: string; title: string | null; expected_qty: number }>) {
      const arr = map.get(r.fulfillment_order_id) ?? []
      arr.push({ sku: r.sku, title: r.title, qty: r.expected_qty })
      map.set(r.fulfillment_order_id, arr)
    }
    return map
  }

  private async itemsByFoOne(orgId: string, foId: string): Promise<Array<{ sku: string; title: string | null; qty: number }>> {
    return (await this.itemsByFo(orgId, [foId])).get(foId) ?? []
  }

  /** Quantidade SEPARADA (bipada) por SKU — base da conferência fiscal. */
  /** Pedidos que saem no MESMO pacote/etiqueta (carrinho do ML: N pedidos do
   *  mesmo comprador, 1 envio, 1 NF). Inclui o próprio. */
  private async fosDoMesmoEnvio(orgId: string, foId: string): Promise<Array<{ id: string; reference: string | null; status: string }>> {
    const { data: fo } = await supabaseAdmin.from('fulfillment_orders').select('id, reference, status, shipment_id')
      .eq('organization_id', orgId).eq('id', foId).maybeSingle()
    const f = fo as { id: string; reference: string | null; status: string; shipment_id: string | null } | null
    if (!f) return []
    if (!f.shipment_id) return [{ id: f.id, reference: f.reference, status: f.status }]
    const { data } = await supabaseAdmin.from('fulfillment_orders').select('id, reference, status')
      .eq('organization_id', orgId).eq('shipment_id', f.shipment_id).neq('status', 'cancelled')
    const out = (data ?? []) as Array<{ id: string; reference: string | null; status: string }>
    return out.some((x) => x.id === f.id) ? out : [...out, { id: f.id, reference: f.reference, status: f.status }]
  }

  /** Pacote com vários pedidos: trava a etiqueta enquanto algum não foi separado,
   *  com mensagem que diz QUAL pedido/SKU falta (a NF e a etiqueta são do pacote). */
  private async exigirPacoteCompleto(orgId: string, foId: string) {
    const grupo = await this.fosDoMesmoEnvio(orgId, foId)
    if (grupo.length < 2) return
    const { data } = await supabaseAdmin.from('pick_tasks').select('fulfillment_order_id, sku, expected_qty, picked_qty, status')
      .eq('organization_id', orgId).in('fulfillment_order_id', grupo.map((g) => g.id)).neq('status', 'cancelled')
    const tasks = (data ?? []) as Array<{ fulfillment_order_id: string; sku: string; expected_qty: number; picked_qty: number | null; status: string }>
    const faltas: string[] = []
    for (const g of grupo) {
      if (g.id === foId) continue
      const ts = tasks.filter((t) => t.fulfillment_order_id === g.id)
      const abertas = ts.filter((t) => t.status !== 'picked')
      if (!ts.length) faltas.push(`#${g.reference ?? g.id.slice(0, 8)} (ainda não entrou na fila de separação)`)
      else if (abertas.length) faltas.push(`#${g.reference ?? g.id.slice(0, 8)}: ${abertas.map((t) => `${t.expected_qty - (t.picked_qty ?? 0)}× ${t.sku}`).join(', ')}`)
    }
    if (faltas.length) {
      throw new BadRequestException(`Este pacote junta ${grupo.length} pedidos do mesmo comprador (uma nota e uma etiqueta só). Falta separar ${faltas.join(' · ')}. Separe e bipe esse pedido — a etiqueta sai nele.`)
    }
  }

  private async separadoPorSku(orgId: string, foId: string): Promise<Map<string, number>> {
    const grupo = await this.fosDoMesmoEnvio(orgId, foId)
    const ids = grupo.length ? grupo.map((g) => g.id) : [foId]
    const { data } = await supabaseAdmin
      .from('pick_tasks').select('sku, picked_qty')
      .eq('organization_id', orgId).in('fulfillment_order_id', ids).neq('status', 'cancelled')
    const m = new Map<string, number>()
    for (const r of (data ?? []) as Array<{ sku: string; picked_qty: number | null }>) m.set(r.sku, (m.get(r.sku) ?? 0) + (Number(r.picked_qty) || 0))
    return m
  }

  /** Pedido fora do ML (loja/B2B/Shopee): exige NF-e do emissor do e-Click
   *  autorizada e, na conferência, itens da nota = separado (grava o resultado
   *  na própria nota, como a conferência manual da Coleta). */
  private async exigirNotaPropria(orgId: string, foId: string, separado?: Map<string, number>) {
    const { data } = await supabaseAdmin
      .from('fulfillment_invoices').select('id, items, access_key')
      .eq('organization_id', orgId).eq('fulfillment_order_id', foId).eq('status', 'issued').eq('kind', 'venda')
      .order('created_at', { ascending: false })
    const notas = ((data ?? []) as Array<{ id: string; items: Array<{ sku: string; qty: number }> | null; access_key: string | null }>).filter((n) => n.access_key)
    if (notas.length === 0) {
      throw new BadRequestException('Pedido sem NF-e autorizada — etiqueta NÃO impressa. Emita a nota em Fiscal → Fila e imprima de novo.')
    }
    if (!separado) return
    const itens = notas.flatMap((n) => n.items ?? [])
    const div = divergenciasNota(itens, separado)
    const diff = div.map((d) => ({ sku: d.sku, invoiceQty: d.nota, pickedQty: d.separado, ok: false }))
    await supabaseAdmin.from('fulfillment_invoices')
      .update({ validation_status: div.length ? 'mismatch' : 'match', validation_diff: diff, validated_at: new Date().toISOString() })
      .in('id', notas.map((n) => n.id)).eq('organization_id', orgId)
    if (div.length) throw new BadRequestException(mensagemDivergencia(div))
  }
}

// ── fila inteligente (Sprint 2) ─────────────────────────────────────────
// Ordena por urgência de SLA (bucket) e agrupa o mesmo SKU dentro do bucket
// (batch picking: o separador pega vários do mesmo SKU de uma vez).
function smartSortPickTasks(tasks: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const slaBucket = (t: Record<string, unknown>): number => {
    const raw = t.sla_deadline as string | null
    if (!raw) return 3
    const h = (new Date(raw).getTime() - Date.now()) / 3_600_000
    if (h < 2) return 0   // vencendo / atrasado
    if (h < 24) return 1  // hoje
    return 2              // depois
  }
  return [...tasks].sort((a, b) => {
    const ba = slaBucket(a), bb = slaBucket(b)
    if (ba !== bb) return ba - bb
    const sa = String(a.sku ?? ''), sb = String(b.sku ?? '')
    if (sa !== sb) return sa < sb ? -1 : 1
    const pa = Number(a.priority ?? 100), pb = Number(b.priority ?? 100)
    if (pa !== pb) return pa - pb
    const ta = a.sla_deadline ? new Date(a.sla_deadline as string).getTime() : Infinity
    const tb = b.sla_deadline ? new Date(b.sla_deadline as string).getTime() : Infinity
    return ta - tb
  })
}

// ── code matching (SKU / EAN / QR) ──────────────────────────────────────
function normalizeCode(s: string): string {
  return String(s ?? '').trim().toUpperCase().replace(/\s+/g, '')
}

/** Extrai candidatos de um scan: aceita texto cru, prefixos (SKU:/EAN:),
 *  JSON ({"sku":..,"ean":..}), e URL (último segmento). */
function scanCandidates(raw: string): string[] {
  const out = new Set<string>()
  const s = String(raw ?? '').trim()
  if (!s) return []
  out.add(normalizeCode(s))
  // prefixo TIPO:VALOR
  const m = s.match(/^(sku|ean|gtin|cod|order|pick)\s*[:=]\s*(.+)$/i)
  if (m) out.add(normalizeCode(m[2]))
  // JSON
  if (s.startsWith('{')) {
    try {
      const j = JSON.parse(s) as Record<string, unknown>
      for (const k of ['sku', 'ean', 'gtin', 'barcode', 'id', 'reference', 'ref']) {
        if (typeof j[k] === 'string') out.add(normalizeCode(j[k] as string))
      }
    } catch { /* não é JSON */ }
  }
  // URL → último segmento
  if (/^https?:\/\//i.test(s)) {
    const seg = s.split(/[?#]/)[0].split('/').filter(Boolean).pop()
    if (seg) out.add(normalizeCode(seg))
  }
  return [...out]
}

function matchCode(scanned: string, targets: Array<string | null | undefined>): boolean {
  const cands = scanCandidates(scanned)
  if (cands.length === 0) return false
  const norm = targets.filter((t): t is string => !!t).map(normalizeCode)
  return cands.some((c) => norm.includes(c))
}

// ── destinatário do faturamento (F2b-3) ─────────────────────────────────

/** UF a partir da sigla OU do nome por extenso ("São Paulo" → "SP"). O Seller
 *  Center escreve o estado por extenso na linha do endereço. */
const UF_POR_NOME: Record<string, string> = {
  acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA', ceara: 'CE',
  'distrito federal': 'DF', 'espirito santo': 'ES', goias: 'GO', maranhao: 'MA',
  'mato grosso': 'MT', 'mato grosso do sul': 'MS', 'minas gerais': 'MG', para: 'PA',
  paraiba: 'PB', parana: 'PR', pernambuco: 'PE', piaui: 'PI', 'rio de janeiro': 'RJ',
  'rio grande do norte': 'RN', 'rio grande do sul': 'RS', rondonia: 'RO', roraima: 'RR',
  'santa catarina': 'SC', 'sao paulo': 'SP', sergipe: 'SE', tocantins: 'TO',
}
export function ufDeNomeOuSigla(v: string): string | null {
  const raw = String(v ?? '').trim()
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase()
  const key = raw.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
  return UF_POR_NOME[key] ?? null
}
/** Quebra o endereço de LINHA ÚNICA da Shopee (recipient_address.full_address —
 *  ela não separa logradouro/número) em logradouro / número / complemento.
 *  Heurística: primeiro segmento entre vírgulas que é um número puro vira o
 *  número; o que vem antes é logradouro, o que vem depois é complemento.
 *  Sem número identificável → tudo em logradouro, numero null (emissão usa S/N). */
export function parseShopeeFullAddress(full: string): { logradouro: string; numero: string | null; complemento: string | null } {
  const parts = String(full ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.length === 0) return { logradouro: String(full ?? '').trim(), numero: null, complemento: null }
  for (let i = 1; i < parts.length; i++) {
    const m = /^(?:n[ºo°.]?\s*)?(\d{1,6}[a-zA-Z]?)$/.exec(parts[i])
    if (m) {
      return {
        logradouro: parts.slice(0, i).join(', '),
        numero: m[1],
        complemento: parts.slice(i + 1).join(', ') || null,
      }
    }
  }
  // "Rua X 123" sem vírgula separando o número: número no fim do 1º segmento
  const tail = /^(.*?)[\s]+(?:n[ºo°.]?\s*)?(\d{1,6}[a-zA-Z]?)$/.exec(parts[0])
  if (tail && tail[1].trim().length >= 3) {
    return { logradouro: tail[1].trim(), numero: tail[2], complemento: parts.slice(1).join(', ') || null }
  }
  return { logradouro: parts.join(', '), numero: null, complemento: null }
}

/** Snapshot do destinatário a partir da linha de `orders`: nome + CPF/CNPJ +
 *  fone (capturados pelo sync na janela aberta da plataforma) e endereço de
 *  entrega do raw (Shopee: recipient_address). Valor mascarado ("****") nunca
 *  entra. É o que a emissão da NF-e (F2b-3) vai ler de fulfillment_orders.customer. */
export function marketplaceCustomer(r: { buyer_name: string | null; buyer_doc_number: string | null; buyer_phone: string | null; raw_data: Record<string, unknown> | null }): Record<string, unknown> {
  const open = (v: unknown): string | null => {
    const s = typeof v === 'string' ? v.trim() : ''
    return s && !/^\*+$/.test(s) ? s : null
  }
  const out: Record<string, unknown> = { name: r.buyer_name ?? undefined }
  const doc = open(r.buyer_doc_number)?.replace(/\D/g, '')
  if (doc) out.doc = doc
  const phone = open(r.buyer_phone)?.replace(/\D/g, '')
  if (phone) out.phone = phone
  const rcpt = (r.raw_data as { recipient_address?: Record<string, unknown> } | null)?.recipient_address
  const full = open(rcpt?.full_address)
  if (rcpt && full) {
    const parsed = parseShopeeFullAddress(full)
    const bairro = open(rcpt.district)
    const cidade = open(rcpt.city)
    const uf = open(rcpt.state)
    // O full_address da Shopee repete cidade/UF/bairro/CEP no fim (às vezes 2×:
    // "..., N/A, Centro, Santa Rita do Sapucaí, Minas Gerais, 37536062, Santa
    // Rita do Sapucaí, Minas Gerais, CEP 37536-062") — tira do complemento os
    // pedaços que são cidade/UF/bairro, "CEP …", CEP solto e "N/A"; sobra só o
    // complemento de verdade (apto/bloco). xCpl da NF-e aceita no máx. 60 chars.
    const semAcento = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').trim()
    const dup = new Set([bairro, cidade, uf].filter(Boolean).map((s) => semAcento(s!)))
    const ufAlvo = (uf ?? '').toUpperCase()
    const complemento = (parsed.complemento ?? '')
      .split(',').map((s) => s.trim())
      .filter((s) => s
        && !dup.has(semAcento(s))
        // o estado vem POR EXTENSO na linha do Seller Center ("São Paulo") mas
        // `uf` é a sigla ("SP") — sem isso o nome do estado vazava pro xCpl
        && !(ufAlvo && ufDeNomeOuSigla(s) === ufAlvo)
        && !/^cep\b/i.test(s)
        && !/^\d{5}-?\d{3}$/.test(s)
        && !/^n\/?a$/i.test(s))
      .join(', ').slice(0, 60) || null
    out.address = {
      logradouro: parsed.logradouro,
      numero:     parsed.numero,
      complemento,
      bairro, cidade, uf,
      // a Shopee ora manda `zipcode`, ora `zip_code` — e às vezes só um deles aberto
      cep: (open(rcpt.zipcode) ?? open((rcpt as Record<string, unknown>).zip_code))?.replace(/\D/g, '') ?? null,
    }
  }
  return out
}

// ── image decode (base64 data-url ou cru) ───────────────────────────────
function decodeImage(input: string, mimeHint?: string): { buffer: Buffer; mime: string; ext: string } {
  let b64 = input ?? ''
  let mime = mimeHint ?? 'image/jpeg'
  const dataUrl = b64.match(/^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i)
  if (dataUrl) { mime = dataUrl[1]; b64 = dataUrl[2] }
  let buffer: Buffer
  try { buffer = Buffer.from(b64, 'base64') } catch { throw new BadRequestException('Imagem inválida.') }
  if (buffer.length < 512) throw new BadRequestException('Imagem muito pequena ou corrompida.')
  if (buffer.length > 8 * 1024 * 1024) throw new BadRequestException('Imagem muito grande (máx. 8MB).')
  const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
  return { buffer, mime, ext }
}

/** Data de virada da auto-ingestão (settings.auto_ingest_since), se houver. */
/** Envio ML que já saiu das mãos do vendedor (agência/coleta/transporte/entregue). */
const SAIU_SUBSTATUS = ['dropped_off', 'picked_up', 'in_hub', 'authorized_by_carrier', 'in_transit', 'out_for_delivery']
function jaSaiuDoVendedor(s: MlShipmentStatus): boolean {
  if (['shipped', 'delivered', 'not_delivered'].includes(s.status ?? '')) return true
  return s.status === 'ready_to_ship' && SAIU_SUBSTATUS.includes(s.substatus ?? '')
}
/** Envio ML ainda com o vendedor: pronto pra enviar (nota, etiqueta, impresso) ou
 *  retido pelo ML pra outro dia (pending/buffered). */
function aindaParaDespachar(s: MlShipmentStatus): boolean {
  if (s.logisticType === 'fulfillment') return false
  if (s.status === 'pending') return true
  return s.status === 'ready_to_ship' && !SAIU_SUBSTATUS.includes(s.substatus ?? '')
}

/** Item que compõe um kit (por 1 kit). */
export interface KitComponente { sku: string; name: string | null; qty: number; image_url: string | null }

function viradaDe(s: Pick<FulfillmentSettings, 'settings'>): Date | null {
  const v = (s.settings as { auto_ingest_since?: unknown } | null)?.auto_ingest_since
  const d = typeof v === 'string' ? new Date(v) : null
  return d && !Number.isNaN(d.getTime()) ? d : null
}

/** Pedido criado antes da virada? (sem data = deixa passar; seed é idempotente) */
function antesDaVirada(s: Pick<FulfillmentSettings, 'settings'>, createdAt: string | null | undefined): boolean {
  const v = viradaDe(s)
  if (!v || !createdAt) return false
  return new Date(createdAt).getTime() < v.getTime()
}

const MSG_FULL = 'Pedido Full: o Mercado Livre separa e envia do galpão dele — não entra na fila do CD.'
/** Trecho do motivo que marca "cancelado depois de separado" (o painel lista por ele). */
const DEVOLVER = 'devolver os itens à prateleira'

/** Status de pedido de marketplace que encerram a venda (mesma regra da baixa de estoque). */
function isClosedStatus(status: string | null | undefined): boolean {
  return ['cancelled', 'canceled', 'refunded'].includes(String(status ?? '').toLowerCase())
}

/** Tipo logístico gravado no raw do pedido (ML: shipping.logistic_type). */
function logisticTypeOf(raw: Record<string, unknown> | null | undefined): string | null {
  const sh = (raw?.shipping ?? null) as { logistic_type?: unknown } | null
  return typeof sh?.logistic_type === 'string' ? sh.logistic_type : null
}

/** Tarefa só aparece na fila se o pedido existe, não é de conta desativada e
 *  ainda não saiu (etiqueta impressa pela tela de Etiquetas = já despachado). */
function isFoVisible(ref: Record<string, unknown> | undefined): boolean {
  if (!ref) return false
  if (ref.accountActive === false) return false
  return !['shipped', 'cancelled'].includes(String(ref.status))
}

/** Um envio da tela de Etiquetas (1 envio = 1 etiqueta; pode juntar vários pedidos). */
export interface EtiquetaEnvio {
  shipmentId: string; accountId: string; contaLabel: string | null; platform: string
  pedidos: string[]; packId: string | null; comprador: string | null
  itens: Array<{ sku: string; title: string | null; qty: number }>
  vendidoEm: string | null; substatus: string | null; logisticType: string | null
  prazoDespacho: string | null; rastreio: string | null
  podeImprimir: boolean; motivo: string | null; impressoNoMl: boolean; impressoPorNosEm: string | null
}
