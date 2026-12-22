import {
  Controller, Get, Post, Put, Patch, Delete, Body, Param, Query, UseGuards, BadRequestException, Res,
} from '@nestjs/common'
import type { Response } from 'express'
import { SupabaseAuthGuard } from '../../common/guards/supabase-auth.guard'
import { ReqUser } from '../../common/decorators/user.decorator'
import { FulfillmentService } from './fulfillment.service'
import { FulfillmentReturnsService, type ReturnItemCondition } from './fulfillment-returns.service'
import { FulfillmentWaveService } from './fulfillment-wave.service'
import { FulfillmentAccountsService, type CompanyRole } from './fulfillment-accounts.service'
import { FulfillmentInvoicesService, type InvoiceKind, type InvoiceStatus, type InvoiceItem } from './fulfillment-invoices.service'
import { FulfillmentPackagingService, type PackagingKind, type PackagingKitItem } from './fulfillment-packaging.service'
import { FulfillmentFiscalService, type FiscalProvider, type FiscalEnvironment, type RegimeTributario } from './fulfillment-fiscal.service'
import { FulfillmentSefazService, type DestOverride } from './fulfillment-sefaz.service'
import { FulfillmentDanfeService } from './fulfillment-danfe.service'
import { FulfillmentLocationsService, type LocationType, type AddressScheme } from './fulfillment-locations.service'
import { FulfillmentCartsService } from './fulfillment-carts.service'
import { FulfillmentQzService } from './fulfillment-qz.service'
import { PRINT_AGENT_PROVIDER, PRINT_AGENT_KEY } from './fulfillment-print-agent.controller'
import { CredentialsService } from '../credentials/credentials.service'
import { createHash, randomBytes } from 'node:crypto'
import type { SeedItem, SourceType, FulfillmentSettings, DamageSeverity, DamageResolution, OperatorRole } from './fulfillment.types'

interface ReqUserPayload { id: string; orgId: string | null }

/**
 * F12 Fulfillment — endpoints do operador + setup.
 * Todos exigem login (SupabaseAuthGuard) e são escopados por org.
 */
@Controller('fulfillment')
@UseGuards(SupabaseAuthGuard)
export class FulfillmentController {
  constructor(
    private readonly svc: FulfillmentService,
    private readonly returns: FulfillmentReturnsService,
    private readonly waves: FulfillmentWaveService,
    private readonly accounts: FulfillmentAccountsService,
    private readonly invoices: FulfillmentInvoicesService,
    private readonly packaging: FulfillmentPackagingService,
    private readonly fiscal: FulfillmentFiscalService,
    private readonly sefaz: FulfillmentSefazService,
    private readonly danfe: FulfillmentDanfeService,
    private readonly locations: FulfillmentLocationsService,
    private readonly carts: FulfillmentCartsService,
    private readonly qz: FulfillmentQzService,
    private readonly credentials: CredentialsService,
  ) {}

  private org(u: ReqUserPayload): string {
    if (!u.orgId) throw new BadRequestException('Usuário sem organização.')
    return u.orgId
  }

  // ── Setup ───────────────────────────────────────────────────────────
  @Get('settings')
  getSettings(@ReqUser() u: ReqUserPayload) {
    return this.svc.getSettings(this.org(u))
  }

  @Put('settings')
  updateSettings(@ReqUser() u: ReqUserPayload, @Body() body: Partial<FulfillmentSettings>) {
    return this.svc.updateSettings(this.org(u), body ?? {})
  }

  @Get('warehouses')
  listWarehouses(@ReqUser() u: ReqUserPayload) {
    return this.svc.listWarehouses(this.org(u))
  }

  @Post('warehouses')
  createWarehouse(@ReqUser() u: ReqUserPayload, @Body() body: { name: string; code: string; address?: Record<string, unknown> }) {
    return this.svc.createWarehouse(this.org(u), body)
  }

  @Get('dashboard')
  dashboard(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.dashboard(this.org(u), warehouseId)
  }

  // Full (Mercado Livre): só acompanhamento — o ML separa e envia do galpão dele
  @Get('full')
  full(@ReqUser() u: ReqUserPayload, @Query('days') days?: string) {
    return this.svc.fullOrders(this.org(u), days ? Number(days) : 30)
  }

  // Painel tempo real "McDonald's" (Onda B)
  @Get('board')
  board(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.board(this.org(u), warehouseId)
  }

  // Aguardando coleta — staging por empresa → conta (Onda C)
  @Get('collection')
  collection(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string, @Query('days') days?: string) {
    return this.svc.collectionQueue(this.org(u), warehouseId, days ? Number(days) : undefined)
  }

  // ── NF-e (Onda D — preparação + validação de conferência fiscal) ─────
  @Get('orders/:foId/invoices')
  listInvoices(@ReqUser() u: ReqUserPayload, @Param('foId') foId: string) {
    return this.invoices.listForOrder(this.org(u), foId)
  }

  @Put('orders/:foId/invoices')
  upsertInvoice(@ReqUser() u: ReqUserPayload, @Param('foId') foId: string, @Body() body: {
    id?: string; companyId?: string | null; kind?: InvoiceKind; status?: InvoiceStatus
    number?: string | null; series?: string | null; accessKey?: string | null
    danfeUrl?: string | null; xmlUrl?: string | null; provider?: string | null; items?: InvoiceItem[]
  }) {
    return this.invoices.upsertForOrder(this.org(u), foId, body ?? {})
  }

  @Post('invoices/:id/validate')
  validateInvoice(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.invoices.validate(this.org(u), id)
  }

  @Delete('invoices/:id')
  removeInvoice(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.invoices.remove(this.org(u), id)
  }

  // ── Embalagens (Onda E — tipos + kits + sugestão) ────────────────────
  @Get('packaging/types')
  listPackagingTypes(@ReqUser() u: ReqUserPayload) {
    return this.packaging.listTypes(this.org(u))
  }
  @Post('packaging/types')
  createPackagingType(@ReqUser() u: ReqUserPayload, @Body() body: { name: string; kind?: PackagingKind; width_cm?: number | null; height_cm?: number | null; depth_cm?: number | null; weight_g?: number | null; cost_cents?: number | null; stock?: number | null }) {
    return this.packaging.createType(this.org(u), body)
  }
  @Patch('packaging/types/:id')
  updatePackagingType(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.packaging.updateType(this.org(u), id, body ?? {})
  }
  @Delete('packaging/types/:id')
  removePackagingType(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.packaging.removeType(this.org(u), id)
  }

  @Get('packaging/kits')
  listPackagingKits(@ReqUser() u: ReqUserPayload) {
    return this.packaging.listKits(this.org(u))
  }
  @Post('packaging/kits')
  createPackagingKit(@ReqUser() u: ReqUserPayload, @Body() body: { name: string; items?: PackagingKitItem[] }) {
    return this.packaging.createKit(this.org(u), body)
  }
  @Patch('packaging/kits/:id')
  updatePackagingKit(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { name?: string; items?: PackagingKitItem[]; is_active?: boolean }) {
    return this.packaging.updateKit(this.org(u), id, body ?? {})
  }
  @Delete('packaging/kits/:id')
  removePackagingKit(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.packaging.removeKit(this.org(u), id)
  }

  @Post('pack-tasks/:id/packaging')
  setPackaging(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { packagingTypeId?: string | null; packagingKitId?: string | null }) {
    return this.packaging.setPackaging(this.org(u), id, body ?? {})
  }

  @Get('orders/:foId/packaging-suggest')
  suggestPackaging(@ReqUser() u: ReqUserPayload, @Param('foId') foId: string) {
    return this.packaging.suggest(this.org(u), foId)
  }

  // ── Fiscal / Faturador F1 — config de NF-e por empresa + produto ─────
  @Get('fiscal/companies/:companyId')
  getCompanyFiscal(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string) {
    return this.fiscal.getCompanyFiscal(this.org(u), companyId)
  }

  @Put('fiscal/companies/:companyId')
  upsertCompanyFiscal(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string, @Body() body: {
    provider?: FiscalProvider | null; environment?: FiscalEnvironment; providerToken?: string | null
    providerCompanyRef?: string | null; inscricaoEstadual?: string | null; regimeTributario?: RegimeTributario | null
    cnae?: string | null; fiscalAddress?: Record<string, unknown>
    invoiceSalePct?: number; invoicePurchasePct?: number
    certificateStatus?: 'pending' | 'uploaded' | 'expired'; certificateExpiresAt?: string | null
  }) {
    return this.fiscal.upsertCompanyFiscal(this.org(u), u.id, companyId, body ?? {})
  }

  @Get('fiscal/companies/:companyId/readiness')
  fiscalReadiness(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string) {
    return this.fiscal.readiness(this.org(u), companyId)
  }

  @Post('fiscal/companies/:companyId/certificate')
  uploadCertificate(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string, @Body() body: { pfxBase64: string; password: string }) {
    if (!body?.pfxBase64) throw new BadRequestException('Envie o arquivo do certificado (.pfx).')
    return this.fiscal.uploadCertificate(this.org(u), u.id, companyId, { pfxBase64: body.pfxBase64, password: body.password ?? '' })
  }

  @Get('fiscal/companies/:companyId/certificate')
  certificateInfo(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string) {
    return this.fiscal.getCertificateInfo(this.org(u), companyId)
  }

  // Faturador F2b — testa a conexão com a SEFAZ (status do serviço) usando o cert
  @Get('fiscal/companies/:companyId/sefaz-status')
  sefazStatus(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string) {
    return this.sefaz.statusServico(this.org(u), companyId)
  }

  // Faturador F2b — emite uma NF-e de TESTE (homologação) pra validar a emissão
  @Post('fiscal/companies/:companyId/test-emit')
  testEmit(@ReqUser() u: ReqUserPayload, @Param('companyId') companyId: string) {
    return this.sefaz.emitTest(this.org(u), companyId)
  }

  // Faturador F2b-3 — emite a NF-e REAL de um pedido de marketplace.
  // dryRun=true monta e devolve o XML sem assinar/enviar (não consome número).
  @Post('fiscal/emit')
  emitOrder(@ReqUser() u: ReqUserPayload, @Body() body: { externalOrderId: string; dryRun?: boolean; dest?: DestOverride }) {
    if (!body?.externalOrderId?.trim()) throw new BadRequestException('Informe externalOrderId (nº do pedido no marketplace).')
    return this.sefaz.emitForOrder(this.org(u), body.externalOrderId.trim(), { dryRun: !!body.dryRun, dest: body.dest })
  }

  // Faturador F2b-6 — FILA FISCAL: pedidos na janela de despacho + o que falta
  // em cada um pra virar nota (semáforo da tela de trabalho).
  @Get('fiscal/fila')
  filaFiscal(@ReqUser() u: ReqUserPayload) {
    return this.sefaz.filaFiscal(this.org(u))
  }

  // Emite o lote. Sem body = todos os pedidos PRONTOS da fila.
  @Post('fiscal/emitir-lote')
  emitirLote(@ReqUser() u: ReqUserPayload, @Body() body?: { orderSns?: string[] }) {
    return this.sefaz.emitirLote(this.org(u), body?.orderSns)
  }

  // Reenvia pro marketplace as notas emitidas que ainda não foram aceitas.
  @Post('fiscal/reenviar-marketplace')
  reenviarMarketplace(@ReqUser() u: ReqUserPayload) {
    return this.sefaz.reenviarNotasPendentes(this.org(u))
  }

  // Faturador F2b-8 — CONTROLE: histórico de notas por plataforma/conta/período.
  @Get('fiscal/notas')
  listarNotas(@ReqUser() u: ReqUserPayload, @Query() q: {
    plataforma?: string; conta?: string; status?: 'issued' | 'cancelled'
    de?: string; ate?: string; busca?: string; limite?: string; offset?: string
  }) {
    return this.sefaz.listarNotas(this.org(u), {
      plataforma: q.plataforma, conta: q.conta, status: q.status,
      de: q.de, ate: q.ate, busca: q.busca,
      limite: q.limite ? Number(q.limite) : undefined,
      offset: q.offset ? Number(q.offset) : undefined,
    })
  }

  // Contas que alimentam o filtro da tela de controle
  @Get('fiscal/notas/contas')
  contasComNota(@ReqUser() u: ReqUserPayload) {
    return this.sefaz.contasComNota(this.org(u))
  }

  // Link temporário do XML (procNFe — o arquivo de distribuição)
  @Get('fiscal/notas/:id/xml')
  xmlDaNota(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.sefaz.arquivoDaNota(this.org(u), id, 'xml')
  }

  // DANFE em PDF — gerado a partir do XML autorizado (sempre fiel à nota)
  @Get('fiscal/notas/:id/danfe')
  async danfeDaNota(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Res() res: Response) {
    const { buffer, filename } = await this.danfe.gerarDanfe(this.org(u), id)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.send(buffer)
  }

  // Faturador F2b-7 — CANCELA a NF-e (evento 110111). Prazo de 24h na SEFAZ.
  @Post('fiscal/cancelar')
  cancelarNota(@ReqUser() u: ReqUserPayload, @Body() body: { invoiceId?: string; accessKey?: string; justificativa: string }) {
    if (!body?.justificativa?.trim()) throw new BadRequestException('Informe a justificativa do cancelamento (mín. 15 caracteres).')
    if (!body.invoiceId && !body.accessKey) throw new BadRequestException('Informe a nota (invoiceId ou accessKey).')
    return this.sefaz.cancelarNota(this.org(u), body)
  }

  // Carta de correção (110110) — só erro que NÃO seja de valor/imposto/destinatário.
  @Post('fiscal/carta-correcao')
  cartaCorrecao(@ReqUser() u: ReqUserPayload, @Body() body: { invoiceId?: string; accessKey?: string; correcao: string }) {
    if (!body?.correcao?.trim()) throw new BadRequestException('Informe o texto da correção (mín. 15 caracteres).')
    if (!body.invoiceId && !body.accessKey) throw new BadRequestException('Informe a nota (invoiceId ou accessKey).')
    return this.sefaz.cartaDeCorrecao(this.org(u), body)
  }

  // Faturador F2b-4 — coletor de endereços: recebe os dados do comprador lidos
  // no Seller Center (a Open API mascara até o despacho, que exige a NF).
  @Post('fiscal/shopee-addresses')
  importShopeeAddresses(@ReqUser() u: ReqUserPayload, @Body() body: { items: Array<{ orderSn?: string; name?: string | null; doc?: string | null; addressLine?: string | null }> }) {
    if (!Array.isArray(body?.items) || body.items.length === 0) throw new BadRequestException('Envie items[] com os pedidos coletados.')
    return this.fiscal.importShopeeAddresses(this.org(u), body.items)
  }

  @Get('fiscal/products')
  listProductFiscal(@ReqUser() u: ReqUserPayload) {
    return this.fiscal.listProductFiscal(this.org(u))
  }

  // F2b-9 — o que trava a emissão: produtos vendidos e ainda sem NCM.
  @Get('fiscal/products/pendentes')
  produtosPendentesNcm(@ReqUser() u: ReqUserPayload, @Query('dias') dias?: string) {
    const d = Number(dias)
    return this.fiscal.produtosPendentesNcm(this.org(u), Number.isFinite(d) && d > 0 ? Math.min(d, 730) : 120)
  }

  // grava só as linhas que o usuário confirmou na tela (a sugestão é rascunho)
  @Put('fiscal/products')
  upsertProductFiscalLote(@ReqUser() u: ReqUserPayload, @Body() body: { items: Array<{ productId: string } & Record<string, unknown>> }) {
    return this.fiscal.upsertProductFiscalLote(this.org(u), body?.items ?? [])
  }

  @Put('fiscal/products/:productId')
  upsertProductFiscal(@ReqUser() u: ReqUserPayload, @Param('productId') productId: string, @Body() body: {
    ncm?: string | null; cest?: string | null; origem?: string | null
    cfop_sale?: string | null; cfop_transfer?: string | null; cst_csosn?: string | null
    unit?: string | null; tax_rate?: number | null
  }) {
    return this.fiscal.upsertProductFiscal(this.org(u), productId, body ?? {})
  }

  // ── Operadores + produtividade (Sprint 2) ────────────────────────────
  @Get('org-members')
  orgMembers(@ReqUser() u: ReqUserPayload) {
    return this.svc.listOrgMembers(this.org(u))
  }

  @Get('operators')
  operators(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.listOperators(this.org(u), warehouseId)
  }

  @Post('operators')
  addOperator(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId: string; userId: string; role: OperatorRole }) {
    return this.svc.addOperator(this.org(u), u.id, body)
  }

  @Patch('operators/:id')
  updateOperator(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { role?: OperatorRole; is_active?: boolean; operator_code?: string | null }) {
    return this.svc.updateOperator(this.org(u), u.id, id, body ?? {})
  }

  @Delete('operators/:id')
  removeOperator(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.svc.removeOperator(this.org(u), u.id, id)
  }

  @Get('productivity')
  productivity(@ReqUser() u: ReqUserPayload, @Query('days') days?: string, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.productivity(this.org(u), { days: days ? Number(days) : undefined, warehouseId })
  }

  @Post('reconcile')
  reconcile(@ReqUser() u: ReqUserPayload) {
    return this.svc.reconcileOrg(this.org(u))
  }

  // ── Devoluções (Sprint 5) ────────────────────────────────────────────
  @Get('returns')
  listReturns(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.returns.list(this.org(u), warehouseId)
  }

  @Get('returns/:id')
  getReturn(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.returns.get(this.org(u), id)
  }

  @Post('returns')
  registerReturn(@ReqUser() u: ReqUserPayload, @Body() body: {
    warehouseId?: string; fulfillmentOrderId?: string; reference?: string
    customer?: Record<string, unknown>; reason?: string
    items?: Array<{ sku: string; productId?: string; qty: number; title?: string }>
  }) {
    return this.returns.register(this.org(u), u.id, body ?? {})
  }

  @Post('returns/:id/resolve')
  resolveReturn(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { resolutions: Array<{ sku: string; condition: ReturnItemCondition }> }) {
    if (!Array.isArray(body?.resolutions)) throw new BadRequestException('Informe as resoluções dos itens.')
    return this.returns.resolve(this.org(u), u.id, id, body.resolutions)
  }

  // ── Seed (ingestão de pedido → tarefas) ──────────────────────────────
  @Post('pick-tasks/seed')
  seed(@ReqUser() u: ReqUserPayload, @Body() body: {
    source: SourceType; warehouseId?: string; orderId?: string; externalOrderId?: string
    customer?: Record<string, unknown>; items?: SeedItem[]; channel?: string
  }) {
    if (!body?.source) throw new BadRequestException('Informe a origem do pedido (source).')
    return this.svc.seed(this.org(u), body)
  }

  // ── Picking ──────────────────────────────────────────────────────────
  @Get('pick-tasks/queue')
  pickQueue(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.pickQueue(this.org(u), warehouseId)
  }

  /** Confirmar separação: itens já no carrinho (ticar ou bipar na tela). */
  @Post('pick-tasks/stage')
  stage(@ReqUser() u: ReqUserPayload, @Body() body: { taskIds: string[]; staged?: boolean }) {
    if (!Array.isArray(body?.taskIds)) throw new BadRequestException('Envie taskIds[].')
    return this.svc.stageTasks(this.org(u), u.id, body.taskIds, body.staged !== false)
  }

  @Post('pick-tasks/:id/scan-item')
  scanItem(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { code: string }) {
    if (!body?.code) throw new BadRequestException('Código bipado vazio.')
    return this.svc.scanItem(this.org(u), u.id, id, body.code)
  }

  /** Concluir item sem bipar — só supervisor, com motivo (M16). */
  @Post('pick-tasks/:id/complete')
  pickComplete(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.pickComplete(this.org(u), u.id, id, body?.reason ?? '')
  }

  /** Supervisor: tira do bloqueio (volta pra etapa onde parou) — M7. */
  @Post('orders/:foId/unblock')
  unblockOrder(@ReqUser() u: ReqUserPayload, @Param('foId') foId: string, @Body() body: { note?: string }) {
    return this.svc.unblockOrder(this.org(u), u.id, foId, body?.note)
  }

  /** Supervisor: cancela o pedido no CD, com motivo — M7. */
  @Post('orders/:foId/cancel')
  cancelOrder(@ReqUser() u: ReqUserPayload, @Param('foId') foId: string, @Body() body: { reason?: string }) {
    return this.svc.cancelOrderBySupervisor(this.org(u), u.id, foId, body?.reason ?? '')
  }

  @Post('pick-tasks/:id/block')
  pickBlock(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.pickBlock(this.org(u), u.id, id, body?.reason ?? '')
  }

  // ── Packing ──────────────────────────────────────────────────────────
  @Get('pack-tasks/queue')
  packQueue(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.packQueue(this.org(u), warehouseId)
  }

  @Post('pack-tasks/:id/scan-order')
  packScanOrder(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { code: string }) {
    if (!body?.code) throw new BadRequestException('Código bipado vazio.')
    return this.svc.packScanOrder(this.org(u), u.id, id, body.code)
  }

  @Post('pack-tasks/:id/photo')
  packPhoto(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { imageBase64: string; mimeType?: string }) {
    if (!body?.imageBase64) throw new BadRequestException('Foto ausente.')
    return this.svc.packPhoto(this.org(u), u.id, id, body.imageBase64, body.mimeType)
  }

  @Post('pack-tasks/:id/complete')
  packComplete(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.svc.packComplete(this.org(u), u.id, id)
  }

  // ── Avarias ──────────────────────────────────────────────────────────
  @Post('damage-reports')
  reportDamage(@ReqUser() u: ReqUserPayload, @Body() body: {
    warehouseId?: string; pickTaskId?: string; fulfillmentOrderId?: string
    sku: string; severity: DamageSeverity; description?: string; photosBase64?: string[]; resolution?: DamageResolution
  }) {
    if (!body?.sku || !body?.severity) throw new BadRequestException('SKU e severidade são obrigatórios.')
    return this.svc.reportDamage(this.org(u), u.id, body)
  }

  // ── Saída / expedição (conferência de pacotes + romaneio) ─────────────
  @Get('saida')
  saida(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.saidaQueue(this.org(u), warehouseId)
  }
  @Post('saida/confirmar')
  confirmarSaida(@ReqUser() u: ReqUserPayload, @Body() body: { foIds: string[]; pacotes?: number; expected?: number; destino?: string | null; notes?: string | null; warehouseId?: string | null }) {
    if (!Array.isArray(body?.foIds)) throw new BadRequestException('Envie foIds[].')
    return this.svc.confirmarSaida(this.org(u), u.id, body)
  }
  @Get('saida/romaneios')
  romaneios(@ReqUser() u: ReqUserPayload, @Query('limit') limit?: string) {
    return this.svc.romaneios(this.org(u), limit ? Number(limit) : 20)
  }

  /** Pedidos ML separados esperando nota/etiqueta (aviso "etiqueta pronta"). */
  @Get('nf-ml/aguardando')
  notasMlAguardando(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.svc.notasMlAguardandoEtiqueta(this.org(u), warehouseId)
  }

  /** NF-e do pedido ML pelo emissor do ML: pede (se faltar) e devolve a situação. */
  @Post('orders/:id/nf-ml')
  notaMl(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.svc.notaMlDoPedido(this.org(u), u.id, id)
  }

  // ── Etiqueta ─────────────────────────────────────────────────────────
  @Post('shipment-labels/print')
  printLabel(@ReqUser() u: ReqUserPayload, @Body() body: { fulfillmentOrderId: string; origem?: 'conferencia' | 'bipagem'; remoto?: boolean }) {
    if (!body?.fulfillmentOrderId) throw new BadRequestException('fulfillmentOrderId obrigatório.')
    return this.svc.printLabel(this.org(u), u.id, body.fulfillmentOrderId, body.origem === 'bipagem' ? 'bipagem' : 'conferencia', body.remoto === true)
  }

  // ── Fila de impressão remota (celular → computador da etiquetadora) ──
  @Get('print-jobs/proximos')
  printJobsProximos(@ReqUser() u: ReqUserPayload) {
    return this.svc.printJobsProximos(this.org(u))
  }
  @Get('print-jobs/:id')
  printJobStatus(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.svc.printJobStatus(this.org(u), id)
  }
  @Post('print-jobs/:id/reenviar')
  printJobReenviar(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.svc.printJobReenviar(this.org(u), id)
  }
  @Post('print-jobs/:id/resultado')
  printJobResultado(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { ok: boolean; erro?: string | null; impressora?: string | null }) {
    return this.svc.printJobResultado(this.org(u), id, { ok: body?.ok === true, erro: body?.erro ?? null, impressora: body?.impressora ?? null })
  }

  // ── Etiquetas do dia (operação simples, sem bipar) ───────────────────
  @Get('etiquetas')
  etiquetasPendentes(@ReqUser() u: ReqUserPayload, @Query('dias') dias?: string) {
    return this.svc.etiquetasPendentes(this.org(u), dias ? Number(dias) : undefined)
  }

  @Post('etiquetas/imprimir')
  imprimirEtiqueta(@ReqUser() u: ReqUserPayload, @Body() body: { externalOrderId: string }) {
    if (!body?.externalOrderId) throw new BadRequestException('externalOrderId obrigatório.')
    return this.svc.imprimirEtiquetaPedido(this.org(u), u.id, String(body.externalOrderId))
  }

  // QZ Tray: certificado público da org (instalado 1x no QZ do computador) e
  // assinatura de cada requisição — sem isso o QZ pede "Allow" a cada impressão
  /** Gera (ou troca) o código do PROGRAMA DE IMPRESSÃO do computador da etiquetadora.
   *  Mostrado UMA vez; o anterior deixa de valer. */
  @Post('print-agent/codigo')
  async printAgentCodigo(@ReqUser() u: ReqUserPayload) {
    const orgId = this.org(u)
    const segredo = randomBytes(32).toString('hex')
    await this.credentials.saveCredential(orgId, u.id, PRINT_AGENT_PROVIDER, PRINT_AGENT_KEY, createHash('sha256').update(segredo).digest('hex'))
    return { codigo: `eca_${orgId}_${segredo}` }
  }

  @Get('qz/certificado')
  qzCertificado(@ReqUser() u: ReqUserPayload) {
    return this.qz.certificado(this.org(u), u.id).then((certificate) => ({ certificate }))
  }

  @Post('qz/assinar')
  qzAssinar(@ReqUser() u: ReqUserPayload, @Body() body: { toSign: string }) {
    return this.qz.assinar(this.org(u), u.id, body?.toSign).then((signature) => ({ signature }))
  }

  // ── Empresas & Contas (Onda A — multi-CNPJ / multiconta) ─────────────
  @Get('companies')
  listCompanies(@ReqUser() u: ReqUserPayload) {
    return this.accounts.listCompanies(this.org(u))
  }

  @Post('companies')
  createCompany(@ReqUser() u: ReqUserPayload, @Body() body: { name: string; cnpj?: string | null; role?: CompanyRole }) {
    if (!body?.name?.trim()) throw new BadRequestException('Informe o nome da empresa.')
    return this.accounts.createCompany(this.org(u), body)
  }

  @Patch('companies/:id')
  updateCompany(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { name?: string; cnpj?: string | null; role?: CompanyRole; is_active?: boolean }) {
    return this.accounts.updateCompany(this.org(u), id, body ?? {})
  }

  @Get('accounts')
  listAccounts(@ReqUser() u: ReqUserPayload) {
    return this.accounts.listAccounts(this.org(u))
  }

  @Patch('accounts/:id')
  updateAccount(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { company_id?: string | null; label?: string; is_active?: boolean; invoice_sale_pct?: number | null; invoice_purchase_pct?: number | null }) {
    return this.accounts.updateAccount(this.org(u), id, body ?? {})
  }

  // ── Wave IA (separação em ondas — W1) ─────────────────────────────────
  @Get('waves')
  listWaves(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.waves.listWaves(this.org(u), warehouseId)
  }

  @Get('waves/:id')
  getWave(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.waves.getWave(this.org(u), id)
  }

  @Post('waves')
  createWave(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId?: string; name?: string; fulfillmentOrderIds?: string[] }) {
    if (!Array.isArray(body?.fulfillmentOrderIds) || body.fulfillmentOrderIds.length === 0) {
      throw new BadRequestException('Selecione ao menos 1 pedido pra montar a onda.')
    }
    return this.waves.createWave(this.org(u), u.id, { warehouseId: body.warehouseId, name: body.name, fulfillmentOrderIds: body.fulfillmentOrderIds })
  }

  @Post('waves/suggest')
  suggestWave(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId?: string; selectedIds?: string[] }) {
    return this.waves.suggestForWave(this.org(u), body?.warehouseId, body?.selectedIds ?? [])
  }

  @Post('waves/:id/release')
  releaseWave(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.waves.releaseWave(this.org(u), u.id, id)
  }

  @Post('waves/:id/scan-item')
  scanWaveItem(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { code: string }) {
    if (!body?.code) throw new BadRequestException('Código bipado vazio.')
    return this.waves.scanWaveItem(this.org(u), u.id, id, body.code)
  }

  @Post('waves/:id/orders/:foId/complete')
  completeWaveOrder(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Param('foId') foId: string) {
    return this.waves.completeOrderInWave(this.org(u), u.id, id, foId)
  }

  @Post('waves/:id/cancel')
  cancelWave(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.waves.cancelWave(this.org(u), id)
  }

  // ── Endereçamento de estoque (WMS slotting) ───────────────────────────
  @Get('locations')
  listLocations(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.locations.listLocations(this.org(u), warehouseId)
  }

  // estáticos ANTES de :id (NestJS resolve por ordem de declaração)
  @Get('locations/scheme')
  getScheme(@ReqUser() u: ReqUserPayload) {
    return this.locations.getScheme(this.org(u)).then((scheme) => ({ scheme }))
  }

  @Put('locations/scheme')
  setScheme(@ReqUser() u: ReqUserPayload, @Body() body: { scheme: AddressScheme }) {
    return this.locations.setScheme(this.org(u), body?.scheme)
  }

  @Post('locations/generate')
  generateLocations(@ReqUser() u: ReqUserPayload, @Body() body: {
    warehouseId: string; scheme?: AddressScheme
    colFrom?: string; colTo?: string; setores?: Record<string, string>
    ruaFrom?: number; ruaTo?: number; posicaoFrom?: number; posicaoTo?: number
    estanteFrom: number; estanteTo: number; nivelFrom: number; nivelTo: number; type?: LocationType
  }) {
    return this.locations.generateGrid(this.org(u), body)
  }

  @Post('locations/sector')
  setSector(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId: string; coluna: string; setor: string | null }) {
    if (!body?.warehouseId || !body?.coluna) throw new BadRequestException('Informe o CD e a coluna.')
    return this.locations.setSector(this.org(u), body.warehouseId, body.coluna, body.setor ?? null)
  }

  @Post('locations/import')
  importLocations(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId: string; rows: Array<{ sku: string; code: string }> }) {
    if (!body?.warehouseId) throw new BadRequestException('Informe o CD (warehouseId).')
    return this.locations.bulkImport(this.org(u), body.warehouseId, body.rows ?? [])
  }

  @Post('locations/abc-suggest')
  abcSuggest(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId: string; apply?: boolean; limit?: number }) {
    if (!body?.warehouseId) throw new BadRequestException('Informe o CD (warehouseId).')
    return this.locations.abcSuggest(this.org(u), body.warehouseId, { apply: body.apply, limit: body.limit })
  }

  @Post('locations/assign')
  assignProduct(@ReqUser() u: ReqUserPayload, @Body() body: { productId: string; warehouseId: string; code: string; isPrimary?: boolean }) {
    if (!body?.productId || !body?.warehouseId || !body?.code) throw new BadRequestException('Informe produto, CD e endereço.')
    return this.locations.assignProduct(this.org(u), { productId: body.productId, warehouseId: body.warehouseId, code: body.code, isPrimary: body.isPrimary })
  }

  @Delete('locations/assign/:id')
  unassignProduct(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.locations.unassignProduct(this.org(u), id)
  }

  @Get('locations/product/:productId')
  productLocations(@ReqUser() u: ReqUserPayload, @Param('productId') productId: string) {
    return this.locations.productLocations(this.org(u), productId)
  }

  @Post('locations')
  createLocation(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId: string; code?: string; coluna?: string; setor?: string; rua?: number; estante?: number; nivel?: number; posicao?: number; type?: LocationType }) {
    return this.locations.createLocation(this.org(u), body)
  }

  @Patch('locations/:id')
  updateLocation(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { is_active?: boolean; type?: LocationType; sequence?: number }) {
    return this.locations.updateLocation(this.org(u), id, body ?? {})
  }

  @Delete('locations/:id')
  deleteLocation(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.locations.deleteLocation(this.org(u), id)
  }

  @Get('locations/:id/products')
  locationProducts(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.locations.locationProducts(this.org(u), id)
  }

  // Capture-on-pick: bipou a prateleira de um item sem endereço → grava o vínculo
  @Post('pick-tasks/:id/set-location')
  setPickLocation(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { code: string }) {
    if (!body?.code) throw new BadRequestException('Bipe o endereço da prateleira.')
    return this.locations.setLocationForPickTask(this.org(u), id, body.code)
  }

  // ── Carrinhos de coleta (cubagem) ─────────────────────────────────────
  @Get('carts')
  listCarts(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.carts.listCarts(this.org(u), warehouseId)
  }
  @Post('carts')
  createCart(@ReqUser() u: ReqUserPayload, @Body() body: { warehouseId?: string | null; name: string; width_cm: number; length_cm: number; height_cm: number; fill_factor?: number }) {
    return this.carts.createCart(this.org(u), body)
  }
  @Patch('carts/:id')
  updateCart(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { name?: string; width_cm?: number; length_cm?: number; height_cm?: number; fill_factor?: number; is_active?: boolean }) {
    return this.carts.updateCart(this.org(u), id, body ?? {})
  }
  @Delete('carts/:id')
  deleteCart(@ReqUser() u: ReqUserPayload, @Param('id') id: string) {
    return this.carts.deleteCart(this.org(u), id)
  }

  // ── Medição de produtos (tela de medição: bipar + digitar) ────────────
  @Get('products-to-measure')
  productsToMeasure(@ReqUser() u: ReqUserPayload, @Query('warehouse_id') warehouseId?: string) {
    return this.carts.productsToMeasure(this.org(u), warehouseId)
  }
  @Post('products/measure')
  measureProduct(@ReqUser() u: ReqUserPayload, @Body() body: { productId?: string; sku?: string; width_cm: number; length_cm: number; height_cm: number; weight_kg?: number | null }) {
    return this.carts.measureProduct(this.org(u), body)
  }

  // ── Plano de carrinhos da onda ────────────────────────────────────────
  @Post('waves/:id/cart-plan')
  planWaveCarts(@ReqUser() u: ReqUserPayload, @Param('id') id: string, @Body() body: { cartId: string }) {
    if (!body?.cartId) throw new BadRequestException('Escolha um carrinho.')
    return this.carts.planWaveCarts(this.org(u), id, body.cartId)
  }
}
