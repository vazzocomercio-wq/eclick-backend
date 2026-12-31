import { BadRequestException, createParamDecorator, ExecutionContext } from '@nestjs/common'
import { supabaseAdmin } from '../../common/supabase'

/**
 * Uma organização pode ter várias lojas: UMA principal (`is_primary`) e as
 * secundárias. Cashback, cupons, blog, kits, fidelidade, afiliados, brindes e
 * recuperação de carrinho pertencem à principal — nas secundárias ficam como
 * se estivessem desligados, pra não vazar promoção de uma marca na outra.
 */

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

/** Loja escolhida no painel (cabeçalho `x-store-id`). Ausente = principal. */
export const LojaSelecionada = createParamDecorator((_: unknown, ctx: ExecutionContext): string | undefined => {
  const id = ctx.switchToHttp().getRequest().headers['x-store-id'] as string | undefined
  if (!id) return undefined
  if (!UUID.test(id)) throw new BadRequestException('Loja inválida.')
  return id
})

/** Restringe uma consulta de store_config à loja escolhida (sem escolha = principal).
 *  Quem chama continua filtrando `organization_id`: é o que impede ler loja alheia. */
export function daLoja<Q>(q: Q, storeId?: string): Q {
  const f = q as { eq(c: string, v: unknown): Q }
  return storeId ? f.eq('id', storeId) : f.eq('is_primary', true)
}

/** Org dona da loja, SÓ se for a principal e estiver no ar. */
export async function orgDaLojaPrincipal(slug: string): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from('store_config').select('organization_id')
    .eq('store_slug', slug).eq('status', 'active').eq('is_primary', true).maybeSingle()
  return (data?.organization_id as string) ?? null
}

/** Pedido/visita veio de uma loja secundária? (slug desconhecido = não) */
export async function ehLojaSecundaria(slug: string | null | undefined): Promise<boolean> {
  if (!slug) return false
  const { data } = await supabaseAdmin
    .from('store_config').select('is_primary').eq('store_slug', slug).maybeSingle()
  return data?.is_primary === false
}
