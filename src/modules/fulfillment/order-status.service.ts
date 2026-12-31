import { Injectable, Logger } from '@nestjs/common'
import axios from 'axios'
import { supabaseAdmin } from '../../common/supabase'
import { MercadolivreService } from '../mercadolivre/mercadolivre.service'

/** Etapa do pedido na linguagem do atendimento. */
export type OrderStage =
  | 'awaiting_payment'
  | 'received' | 'picking' | 'packing' | 'ready' | 'shipped' | 'delivered'
  | 'delivery_failed' | 'checking' | 'cancelled'

export interface OrderStatus {
  reference: string
  stage: OrderStage
  /** Previsão de entrega informada pelo parceiro logístico (ISO) — null = não informada. */
  estimatedDelivery: string | null
  /** Até quando o pedido deve ser despachado (ISO). */
  dispatchBy: string | null
  deliveredAt: string | null
  /** Só quando o telefone de quem pergunta é o do comprador. */
  trackingCode: string | null
  trackingUrl: string | null
}

interface FoRow {
  id: string; status: string; source_type: string; source_id: string | null; reference: string | null
  source_order_ids: string[] | null; channel: string | null; shipment_id: string | null
  customer: { phone?: string } | null; sla_deadline: string | null
  platform_handling_deadline: string | null; platform_delivery_deadline: string | null
}
interface OrderRow {
  id: string; external_order_id: string | null; platform: string | null; status: string | null
  shipping_status: string | null; shipping_id: string | null; seller_id: number | null; buyer_phone: string | null
}
interface Shipment {
  status: string; tracking_code: string | null; tracking_url: string | null; delivered_at: string | null
}
interface Live { status: string | null; substatus: string | null; estimated: string | null; deliveredAt: string | null }

const FO = 'id, status, source_type, source_id, reference, source_order_ids, channel, shipment_id, customer, sla_deadline, platform_handling_deadline, platform_delivery_deadline'
const ORDER = 'id, external_order_id, platform, status, shipping_status, shipping_id, seller_id, buyer_phone'

const CD_STAGE: Record<string, OrderStage> = {
  received: 'received', picking: 'picking', packing: 'packing', packed: 'ready',
  shipped: 'shipped', blocked: 'checking', cancelled: 'cancelled',
}

/** Situação do transporte → etapa. null = o transporte ainda não assumiu. */
export function carrierStage(status: string | null | undefined): OrderStage | null {
  switch ((status ?? '').toLowerCase()) {
    case 'shipped': case 'posted': case 'in_transit': return 'shipped'
    case 'delivered': case 'completed': return 'delivered'
    case 'not_delivered': case 'undelivered': case 'returned': case 'lost': return 'delivery_failed'
    case 'cancelled': return 'cancelled'
    default: return null
  }
}

/** A separação manda até o pedido sair; depois quem manda é o transporte. */
export function resolveStage(cd: string | null, carrier: string | null, orderStatus: string | null): OrderStage {
  if (cd === 'cancelled' || orderStatus === 'cancelled') return 'cancelled'
  const moving = carrierStage(carrier)
  if (moving) return moving
  // Etiqueta impressa e saída registrada no CD, mas o transporte ainda não leu o pacote.
  if (cd === 'shipped') return carrier ? 'ready' : 'shipped'
  if (!cd && ['awaiting_payment', 'pending', 'payment_required', 'unpaid'].includes((orderStatus ?? '').toLowerCase())) return 'awaiting_payment'
  return CD_STAGE[cd ?? ''] ?? 'received'
}

/** Compara só DDD + 8 últimos dígitos: o nono dígito varia entre cadastros. */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const key = (v: string | null | undefined) => {
    const d = String(v ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '')
    return d.length >= 10 ? d.slice(0, 2) + d.slice(-8) : ''
  }
  return !!key(a) && key(a) === key(b)
}

/**
 * Situação de um pedido para o atendimento: a mesma da separação e, depois que
 * sai do CD, a do parceiro logístico consultada na hora. Só leitura. Nunca
 * devolve nome, endereço, itens ou valor.
 */
@Injectable()
export class OrderStatusService {
  private readonly logger = new Logger(OrderStatusService.name)

  constructor(private readonly mercadolivre: MercadolivreService) {}

  async find(orgId: string, reference: string, phone: string | null): Promise<OrderStatus | null> {
    const ref = reference.trim().replace(/^#/, '')
    if (!/^[\w-]{6,40}$/.test(ref)) return null
    const order = await this.orderByNumber(orgId, ref)
    const store = order ? null : await this.storeOrder(orgId, ref)
    const fo = await this.separation(orgId, ref, order, store?.id ?? null)
    if (!fo && !order && !store) return null

    const mine = samePhone(phone, store?.phone ?? order?.buyer_phone ?? fo?.customer?.phone)
    const shipment = await this.shipment(orgId, fo?.id ?? null, order?.id ?? null)
    const platform = order?.platform ?? fo?.channel ?? null
    const live = platform === 'mercadolivre' ? await this.mlShipment(orgId, fo?.shipment_id ?? order?.shipping_id ?? null, order?.seller_id ?? null) : null

    const carrier = live?.status ?? shipment?.status ?? store?.shippingStatus ?? order?.shipping_status ?? null
    const stage = resolveStage(fo?.status ?? null, carrier, order?.status ?? store?.status ?? null)
    return {
      reference: ref,
      stage,
      estimatedDelivery: stage === 'delivered' ? null : live?.estimated ?? fo?.platform_delivery_deadline ?? null,
      dispatchBy: fo?.platform_handling_deadline ?? fo?.sla_deadline ?? null,
      deliveredAt: live?.deliveredAt ?? shipment?.delivered_at ?? store?.deliveredAt ?? null,
      trackingCode: mine ? shipment?.tracking_code ?? store?.trackingCode ?? null : null,
      trackingUrl: mine ? shipment?.tracking_url ?? null : null,
    }
  }

  /** Número da venda ou do pacote (o ML mostra o do pacote quando há mais de um item). */
  private async orderByNumber(orgId: string, ref: string): Promise<OrderRow | null> {
    for (const col of ['external_order_id', 'raw_data->>pack_id']) {
      const { data, error } = await supabaseAdmin.from('orders').select(ORDER)
        .eq('organization_id', orgId).eq(col, ref).limit(1)
      if (error) this.logger.warn(`[order-status] orders.${col}: ${error.message}`)
      if (data?.[0]) return data[0] as unknown as OrderRow
    }
    return null
  }

  /** Loja própria: o cliente recebe os 8 primeiros caracteres do número. */
  private async storeOrder(orgId: string, ref: string) {
    const hex = ref.toLowerCase().replace(/-/g, '')
    if (!/^[0-9a-f]{8}([0-9a-f]{24})?$/.test(hex)) return null
    const from = `${hex.slice(0, 8)}-0000-0000-0000-000000000000`
    const to = `${hex.slice(0, 8)}-ffff-ffff-ffff-ffffffffffff`
    const { data } = await supabaseAdmin.from('storefront_orders')
      .select('id, status, shipping_status, tracking_code, delivered_at, customer')
      .eq('organization_id', orgId).gte('id', from).lte('id', to).limit(2)
    if (data?.length !== 1) return null
    const o = data[0] as { id: string; status: string; shipping_status: string | null; tracking_code: string | null; delivered_at: string | null; customer: { phone?: string } | null }
    return {
      id: o.id, status: o.status, shippingStatus: o.shipping_status, trackingCode: o.tracking_code,
      deliveredAt: o.delivered_at, phone: o.customer?.phone ?? null,
    }
  }

  private async separation(orgId: string, ref: string, order: OrderRow | null, storeOrderId: string | null): Promise<FoRow | null> {
    const base = () => supabaseAdmin.from('fulfillment_orders').select(FO).eq('organization_id', orgId)
    const newest = { ascending: false }
    const tries = [
      order ? base().contains('source_order_ids', [order.id]) : null,
      storeOrderId ? base().eq('source_id', storeOrderId) : null,
      base().eq('reference', ref),
    ]
    for (const q of tries) {
      if (!q) continue
      const { data, error } = await q.order('created_at', newest).limit(1)
      if (error) this.logger.warn(`[order-status] separação: ${error.message}`)
      if (data?.[0]) return data[0] as unknown as FoRow
    }
    return null
  }

  /** Eventos gravados pela integração de transporte da loja própria. */
  private async shipment(orgId: string, foId: string | null, orderId: string | null): Promise<Shipment | null> {
    for (const [col, id] of [['fulfillment_order_id', foId], ['order_id', orderId]] as const) {
      if (!id) continue
      const { data } = await supabaseAdmin.from('shipments')
        .select('status, tracking_code, tracking_url, delivered_at')
        .eq('organization_id', orgId).eq(col, id).order('updated_at', { ascending: false }).limit(1)
      if (data?.[0]) return data[0] as unknown as Shipment
    }
    return null
  }

  private async mlShipment(orgId: string, shipmentId: string | null, sellerId: number | null): Promise<Live | null> {
    if (!shipmentId) return null
    try {
      const { token } = await this.mercadolivre.getTokenForOrg(orgId, sellerId ?? undefined)
      const { data: d } = await axios.get(`https://api.mercadolibre.com/shipments/${shipmentId}`, {
        headers: { Authorization: `Bearer ${token}`, 'x-format-new': 'true' }, timeout: 10_000,
      })
      const pick = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
      const lt = d?.lead_time ?? {}
      return {
        status: pick(d?.status),
        substatus: pick(d?.substatus),
        // o limite é a data que o comprador vê como "chega até"
        estimated: pick(lt?.estimated_delivery_limit?.date) ?? pick(lt?.estimated_delivery_final?.date) ?? pick(lt?.estimated_delivery_time?.date),
        deliveredAt: d?.status === 'delivered' ? pick(d?.status_history?.date_delivered) : null,
      }
    } catch (e) {
      this.logger.warn(`[order-status] envio ${shipmentId}: ${(e as Error).message}`)
      return null
    }
  }
}
