// F12 Fulfillment — tipos compartilhados do módulo.

export type SourceType = 'marketplace' | 'storefront' | 'b2b'

export type FulfillmentOrderStatus =
  | 'received' | 'picking' | 'packing' | 'packed' | 'shipped' | 'blocked' | 'cancelled'

export type PickStatus = 'pending' | 'in_progress' | 'picked' | 'blocked' | 'cancelled'

export type PackStatus =
  | 'awaiting_pick' | 'ready_to_pack' | 'in_progress' | 'packed' | 'blocked' | 'shipped'

export type OperatorRole = 'picker' | 'packer' | 'supervisor' | 'admin'

export type ActionType =
  | 'scan_order' | 'scan_item' | 'scan_mismatch' | 'photo_taken'
  | 'pick_complete' | 'pack_complete' | 'damage_reported' | 'label_printed'
  | 'block_pick' | 'block_pack' | 'unblock'

export type DamageSeverity = 'minor' | 'major' | 'total_loss'
export type DamageResolution = 'discard' | 'return_supplier' | 'sell_as_b' | 'pending'

// Onda B — cartão do painel tempo real (KDS)
export interface BoardCard {
  id:           string
  reference:    string
  channel:      string | null
  platform:     string | null
  accountLabel: string | null
  companyName:  string | null
  itemsCount:   number
  deadline:     string | null
  urgency:      'ok' | 'soon' | 'late' | 'none'
  logisticType: string | null
  customerName: string | null
  /** apelido do comprador no marketplace (ex.: VALCAJUEIRO) */
  customerNickname?: string | null
  /** itens do pedido (SKU, nome, qtd, foto de capa) — painel/TV */
  items?: Array<{ sku: string; title: string | null; qty: number; image_url: string | null; components?: Array<{ sku: string; name: string | null; qty: number; image_url: string | null }> | null }>
  status:       string
  blockReason?: string | null
}

export interface FulfillmentCustomer {
  name?:    string
  doc?:     string
  phone?:   string
  email?:   string
  address?: Record<string, unknown>
}

export interface SeedItem {
  sku:         string
  title?:      string
  qty:         number
  productId?:  string
  barcode?:    string
}

export interface FulfillmentSettings {
  organization_id:              string
  ai_damage_triage_enabled:     boolean
  ai_pack_verification_enabled: boolean
  ai_smart_queue_enabled:       boolean
  photo_required_always:        boolean
  photo_required_above_cents:   number
  photo_required_vip_channels:  string[]
  auto_ingest_enabled:          boolean
  auto_ingest_sources:          string[]
  default_warehouse_id:         string | null
  enforce_roles:                boolean
  default_sla_hours:            number
  settings:                     Record<string, unknown>
}

/** Fluxo fiscal da expedição — chaves dentro de `settings.settings` (jsonb).
 *  • nf_antes_da_etiqueta (padrão SIM): sem NF-e autorizada a etiqueta não sai,
 *    e na conferência os itens da nota têm de bater com o separado.
 *  • emissor_nf_ml (padrão 'mercadolivre'): quem emite a NF dos pedidos do ML.
 *    'mercadolivre' = emissor do próprio ML → o emissor do e-Click NÃO emite
 *    pedido ML (evita nota em duplicidade); a etiqueta lê a nota da API do ML.
 *  • test_mode: etiqueta ML simulada (nada vai ao ML) e trava fiscal desligada.
 *  • auto_ingest_since (ISO): virada da auto-ingestão — gravada ao ligar; pedido
 *    pago antes dela não entra sozinho na fila. */
export interface FluxoFiscal {
  testMode: boolean
  nfAntesDaEtiqueta: boolean
  emissorNfMl: 'mercadolivre' | 'eclick'
}

export function fluxoFiscal(s: Pick<FulfillmentSettings, 'settings'> | null | undefined): FluxoFiscal {
  const x = (s?.settings ?? {}) as { test_mode?: unknown; nf_antes_da_etiqueta?: unknown; emissor_nf_ml?: unknown }
  return {
    testMode: x.test_mode === true,
    nfAntesDaEtiqueta: x.nf_antes_da_etiqueta !== false,
    emissorNfMl: x.emissor_nf_ml === 'eclick' ? 'eclick' : 'mercadolivre',
  }
}

export const DEFAULT_FULFILLMENT_SETTINGS: Omit<FulfillmentSettings, 'organization_id'> = {
  ai_damage_triage_enabled:     false,
  ai_pack_verification_enabled: false,
  ai_smart_queue_enabled:       false,
  photo_required_always:        false,
  photo_required_above_cents:   15000,
  photo_required_vip_channels:  [],
  auto_ingest_enabled:          false,
  auto_ingest_sources:          ['marketplace', 'storefront'],
  default_warehouse_id:         null,
  enforce_roles:                false,
  default_sla_hours:            24,
  settings:                     {},
}
