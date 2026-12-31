import type { Faixa } from './b2b.precos'

export type B2bKind = 'farm' | 'revenda'
export type B2bCustomerStatus = 'pending' | 'active' | 'blocked'
export const STATUS_PEDIDO = ['atendente', 'novo', 'confirmado', 'pago', 'enviado', 'entregue', 'cancelado'] as const
export type B2bOrderStatus = typeof STATUS_PEDIDO[number]

export interface B2bStore {
  id: string; organization_id: string; store_name: string; store_slug: string
  logo_url: string | null; whatsapp_number: string | null; status: string
}
export interface B2bSettings {
  enabled: boolean; allow_signup: boolean; box_units: number | null
  payment_text: string | null; shipping_text: string | null
  pipeline_id: string | null; stage_id: string | null
}
export interface B2bTable {
  id: string; store_id: string; name: string; is_default: boolean; discount_pct: number
  tiers: Faixa[]; special_prices: Record<string, number>
  min_order_kg: number | null; min_order_value: number | null; policy_text: string | null
}
export interface B2bCustomer {
  id: string; store_id: string; organization_id: string; kind: B2bKind; status: B2bCustomerStatus
  company_name: string; contact_name: string; email: string; phone: string; doc: string | null
  city: string | null; state: string | null; price_table_id: string | null; extra_discount_pct: number
  notes: string | null; password_hash: string | null; invite_hash: string | null; invite_expires_at: string | null
  session_version: number; last_login_at: string | null; created_at: string
}
export interface B2bItem {
  product_id: string; sku: string | null; name: string; color: string | null; hex: string | null
  qty: number; kg: number; unit_price: number | null
}
export interface B2bOrder {
  id: string; number: number; store_id: string; customer_id: string; status: B2bOrderStatus; items: B2bItem[]
  units: number; kg: number; subtotal: number; adjustment: number; shipping: number; total: number
  has_unpriced: boolean; price_table: string; discount_pct: number; delivery: string | null
  customer_note: string | null; team_note: string | null; tracking_code: string | null
  active_deal_id: string | null; created_at: string
}
export interface B2bProduct {
  id: string; sku: string | null; name: string; line: string; material: string; finish: string
  color: string; hex: string; image: string | null; video_url: string | null
  kg: number; available: number; base: number | null
}
