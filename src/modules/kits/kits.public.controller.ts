import { Controller, Get, Param, Query } from '@nestjs/common'
import { KitsService, type KitType } from './kits.service'
import { Public } from '../../common/decorators/public.decorator'
import { orgDaLojaPrincipal } from '../store-config/loja'
import { orgSemVendaConsumidor } from '../store-config/venda-consumidor'

/**
 * Endpoints públicos de kits pra vitrine — "Monte o ambiente".
 *
 *   GET /public/store/by-slug/:slug/kits                      → kits ativos da loja
 *       ?types=by_room,cross_sell&limit=12
 *   GET /public/store/by-slug/:slug/kits/by-product/:productId → kits que contêm o produto
 *
 * Sem auth (vitrine pública). Retorna só kits status='active' e 100%
 * disponíveis (todos os itens visíveis + com estoque).
 */
@Controller('public/store')
export class KitsPublicController {
  constructor(private readonly svc: KitsService) {}

  @Get('by-slug/:slug/kits')
  @Public()
  async listForStore(
    @Param('slug') slug: string,
    @Query('types') types?: string,
    @Query('limit') limit?: string,
  ) {
    const orgId = await orgDaLojaPrincipal(slug)
    if (!orgId) return [] // loja fora do ar ou secundária: não tem kits
    if (await orgSemVendaConsumidor(orgId)) return []
    const kitTypes = types
      ? (types.split(',').map(s => s.trim()).filter(Boolean) as KitType[])
      : undefined
    return this.svc.listPublicForStore(orgId, {
      kitTypes,
      limit: limit ? Number(limit) : undefined,
    })
  }

  @Get('by-slug/:slug/kits/by-product/:productId')
  @Public()
  async listForProduct(
    @Param('slug') slug: string,
    @Param('productId') productId: string,
  ) {
    const orgId = await orgDaLojaPrincipal(slug)
    if (!orgId) return [] // loja fora do ar ou secundária: não tem kits
    if (await orgSemVendaConsumidor(orgId)) return []
    return this.svc.listPublicForProduct(orgId, productId)
  }
}
