/**
 * Regra de preço do portal de revenda. Copiada em `src/lib/b2b/precos.ts` do
 * frontend (mostra o total ao vivo); quem manda é esta, no fechamento.
 *
 *  - Preço especial do produto na tabela é FINAL: não soma nenhum desconto.
 *  - Nos demais: desconto da tabela + faixa de volume + desconto do cliente,
 *    somados (5% + 3% = 8%) e aplicados sobre o preço base.
 */
export interface Faixa { min_kg: number; discount_pct: number }
export interface Condicao { discount_pct: number; extra_discount_pct: number; tiers: Faixa[] }
export interface LinhaPreco { qty: number; kg: number; base: number | null; special: number | null }

export const DESCONTO_MAXIMO = 90
const cent = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

/** Maior faixa alcançada pelo peso do pedido. */
export function faixaAtual(tiers: Faixa[], kg: number): Faixa | null {
  return tiers.filter(t => kg >= t.min_kg).sort((a, b) => b.min_kg - a.min_kg)[0] ?? null
}

export function descontoTotal(c: Condicao, kg: number): number {
  return Math.min(DESCONTO_MAXIMO, cent(c.discount_pct + c.extra_discount_pct + (faixaAtual(c.tiers, kg)?.discount_pct ?? 0)))
}

export function precoUnitario(l: Pick<LinhaPreco, 'base' | 'special'>, pct: number): number | null {
  if (l.special != null) return l.special
  return l.base == null ? null : Math.max(0.01, cent(l.base * (1 - pct / 100)))
}

export function calcular(linhas: LinhaPreco[], c: Condicao) {
  const kg = cent(linhas.reduce((s, l) => s + l.qty * l.kg, 0))
  const pct = descontoTotal(c, kg)
  const unit = linhas.map(l => precoUnitario(l, pct))
  return {
    kg, pct, unit,
    units:       linhas.reduce((s, l) => s + l.qty, 0),
    subtotal:    cent(linhas.reduce((s, l, i) => s + (unit[i] ?? 0) * l.qty, 0)),
    hasUnpriced: unit.some(u => u == null),
  }
}
