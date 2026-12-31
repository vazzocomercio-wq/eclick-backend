import { supabaseAdmin } from '../../common/supabase'

/** Chave "venda ao consumidor final" da loja (store_config.consumer_sales). */
export interface ConsumerSales {
  enabled:       boolean
  reseller_name: string | null
  reseller_url:  string | null
}

/** Só fica desligada quando a loja desligou de propósito (NULL = ligada). */
export function vendaConsumidorDesligada(cfg: { consumer_sales?: unknown } | null | undefined): boolean {
  return (cfg?.consumer_sales as ConsumerSales | null | undefined)?.enabled === false
}

/** Mesma checagem pra quem só tem o org_id. `select('*')` de propósito: segue
 *  funcionando se o código subir antes da migration 20260793. */
export async function orgSemVendaConsumidor(orgId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('store_config').select('*').eq('organization_id', orgId).eq('is_primary', true).maybeSingle()
  if (error) throw new Error(`Erro ao ler a loja: ${error.message}`)
  return vendaConsumidorDesligada(data)
}

/** Limpa o que veio do painel: link só http(s), textos curtos. */
export function sanitizarConsumerSales(v: unknown): ConsumerSales | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const texto = (x: unknown, max: number) => (typeof x === 'string' && x.trim() ? x.trim().slice(0, max) : null)
  const url = texto(o.reseller_url, 500)
  return {
    enabled:       o.enabled !== false,
    reseller_name: texto(o.reseller_name, 80),
    reseller_url:  url && /^https?:\/\/\S+$/i.test(url) ? url : null,
  }
}

const PRECO = ['price', 'sale_price', 'sale_start_at', 'sale_end_at', 'sale_badge_text', 'effective_price',
  'on_sale', 'discount_pct', 'has_sale_set', 'wholesale_enabled', 'wholesale_levels', 'variations']

/** Tira todo preço do produto: a tabela de farm/revenda não é pública. */
export function semPreco(p: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(p).filter(([k]) => !PRECO.includes(k)))
}
