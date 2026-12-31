import { BadRequestException, Body, Controller, Delete, Get, Headers, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common'
import { Public } from '../../common/decorators/public.decorator'
import { ReqUser } from '../../common/decorators/user.decorator'
import { RateLimit, RateLimitGuard } from '../../common/guards/rate-limit.guard'
import { SupabaseAuthGuard } from '../../common/guards/supabase-auth.guard'
import { RequirePermission, RequirePermissionGuard } from '../rbac'
import { LojaSelecionada } from '../store-config/loja'
import { B2bService, type CadastroB2b, type PedidoB2b } from './b2b.service'
import type { B2bCustomer, B2bSettings, B2bTable } from './b2b.types'

interface Usuario { id: string; orgId: string | null }
const org = (u: Usuario): string => {
  if (!u.orgId) throw new BadRequestException('orgId ausente')
  return u.orgId
}

/** Portal de pedidos (farms e revendedores). Login próprio: `Authorization: Bearer <token>`. */
@Controller('public/b2b')
@Public()
@UseGuards(RateLimitGuard)
export class B2bPublicController {
  constructor(private readonly svc: B2bService) {}

  @Get('store/:slug')
  vitrine(@Param('slug') slug: string) { return this.svc.vitrine(slug) }

  @Post('store/:slug/signup')
  @RateLimit({ limit: 5, windowMs: 60_000, keyPrefix: 'b2b-signup' })
  cadastrar(@Param('slug') slug: string, @Body() body: CadastroB2b & { password?: string }) { return this.svc.cadastrar(slug, body ?? {}) }

  @Post('store/:slug/login') @HttpCode(200)
  @RateLimit({ limit: 8, windowMs: 60_000, keyPrefix: 'b2b-login' })
  entrar(@Param('slug') slug: string, @Body() body: { email?: string; password?: string }) { return this.svc.entrar(slug, body ?? {}) }

  @Post('store/:slug/password') @HttpCode(200)
  @RateLimit({ limit: 8, windowMs: 60_000, keyPrefix: 'b2b-password' })
  criarSenha(@Param('slug') slug: string, @Body() body: { invite?: string; password?: string }) { return this.svc.criarSenha(slug, body ?? {}) }

  @Get('me/catalog')
  catalogo(@Headers('authorization') auth?: string) { return this.svc.catalogo(auth) }

  @Get('me/orders')
  pedidos(@Headers('authorization') auth?: string) { return this.svc.meusPedidos(auth) }

  @Post('me/orders')
  @RateLimit({ limit: 20, windowMs: 60_000, keyPrefix: 'b2b-order' })
  pedir(@Headers('authorization') auth: string | undefined, @Body() body: PedidoB2b) { return this.svc.criarPedido(auth, body ?? {}) }
}

/** Painel: Loja › Farms e revendas. A loja vem no cabeçalho `x-store-id`. */
@Controller('store/b2b')
@UseGuards(SupabaseAuthGuard, RequirePermissionGuard)
export class B2bController {
  constructor(private readonly svc: B2bService) {}

  @Get()
  @RequirePermission('store.view')
  painel(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined) { return this.svc.painel(org(u), loja) }

  @Put('settings')
  @RequirePermission('store.update')
  settings(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Body() b: Partial<B2bSettings>) { return this.svc.salvarSettings(org(u), loja, b ?? {}) }

  @Post('tables')
  @RequirePermission('store.update')
  criarTabela(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Body() b: Partial<B2bTable>) { return this.svc.salvarTabela(org(u), loja, null, b ?? {}) }

  @Patch('tables/:id')
  @RequirePermission('store.update')
  editarTabela(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() b: Partial<B2bTable>) { return this.svc.salvarTabela(org(u), loja, id, b ?? {}) }

  @Delete('tables/:id')
  @RequirePermission('store.update')
  apagarTabela(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Param('id', ParseUUIDPipe) id: string) { return this.svc.apagarTabela(org(u), loja, id) }

  @Post('customers')
  @RequirePermission('store.update')
  criarCliente(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Body() b: Partial<B2bCustomer>) { return this.svc.salvarCliente(org(u), loja, null, b ?? {}) }

  @Patch('customers/:id')
  @RequirePermission('store.update')
  editarCliente(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() b: Partial<B2bCustomer>) { return this.svc.salvarCliente(org(u), loja, id, b ?? {}) }

  @Post('customers/:id/invite')
  @RequirePermission('store.update')
  convite(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Param('id', ParseUUIDPipe) id: string) { return this.svc.convite(org(u), loja, id) }

  @Patch('products/:id')
  @RequirePermission('store.update')
  produto(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() b: { price?: number | null; video_url?: string | null; visible?: boolean }) { return this.svc.salvarProduto(org(u), loja, id, b ?? {}) }

  @Patch('orders/:id')
  @RequirePermission('store.update')
  pedido(@ReqUser() u: Usuario, @LojaSelecionada() loja: string | undefined, @Param('id', ParseUUIDPipe) id: string, @Body() b: { status?: string; adjustment?: number; shipping?: number; team_note?: string | null; tracking_code?: string | null }) { return this.svc.atualizarPedido(org(u), loja, id, b ?? {}) }
}
