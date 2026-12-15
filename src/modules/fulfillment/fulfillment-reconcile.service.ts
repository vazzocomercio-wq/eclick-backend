import { Injectable, Logger } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { supabaseAdmin } from '../../common/supabase'
import { FulfillmentService } from './fulfillment.service'

/**
 * F12 Sprint 3 — reconciliação periódica. Rede de segurança: se um webhook de
 * pagamento se perder, o pedido pago não vira fila. A cada 30min varremos as
 * orgs com auto-ingestão ligada e ingerimos os pagos recentes que ficaram de
 * fora. Idempotente (reusa autoIngest* → seed com UNIQUE).
 */
@Injectable()
export class FulfillmentReconcileService {
  private readonly logger = new Logger(FulfillmentReconcileService.name)

  constructor(private readonly fulfillment: FulfillmentService) {}

  @Cron('0 */30 * * * *', { name: 'fulfillment-reconcile' })
  async reconcileAll(): Promise<void> {
    try {
      const { data: orgs } = await supabaseAdmin
        .from('fulfillment_settings').select('organization_id').eq('auto_ingest_enabled', true)
      const list = (orgs ?? []) as Array<{ organization_id: string }>
      if (list.length === 0) return
      let total = 0
      for (const o of list) {
        try {
          const r = await this.fulfillment.reconcileOrg(o.organization_id)
          total += (r.storefront ?? 0) + (r.marketplace ?? 0)
        } catch (e) {
          this.logger.warn(`[reconcile] org=${o.organization_id.slice(0, 8)}: ${(e as Error).message}`)
        }
      }
      if (total > 0) this.logger.log(`[reconcile] tick: ${total} pedido(s) reconciliado(s) em ${list.length} org(s)`)
    } catch (e) {
      this.logger.warn(`[reconcile] tick falhou: ${(e as Error).message}`)
    }
    await this.sweepAll()
  }

  /** A cada 3 min: notas do ML "em processamento" (instabilidade ML/SEFAZ) — consulta
   *  e marca as autorizadas pra aparecerem em "Etiqueta pronta para imprimir". */
  @Cron('30 */3 * * * *', { name: 'fulfillment-nf-ml-pendentes' })
  async conferirNotasMl(): Promise<void> {
    try {
      const { data: orgs } = await supabaseAdmin.from('fulfillment_settings').select('organization_id')
      for (const o of (orgs ?? []) as Array<{ organization_id: string }>) {
        try { await this.fulfillment.conferirNotasMlPendentes(o.organization_id) }
        catch (e) { this.logger.warn(`[nf-ml] conferência org=${o.organization_id.slice(0, 8)}: ${(e as Error).message}`) }
      }
    } catch (e) {
      this.logger.warn(`[nf-ml] conferência tick falhou: ${(e as Error).message}`)
    }
  }

  /** Cancelado no marketplace / Full → sai da fila do CD. Roda em TODA org que tem
   *  CD configurado (mesmo com auto-ingestão desligada pode haver pedido aberto). */
  private async sweepAll(): Promise<void> {
    try {
      const { data: orgs } = await supabaseAdmin.from('fulfillment_settings').select('organization_id')
      for (const o of (orgs ?? []) as Array<{ organization_id: string }>) {
        try { await this.fulfillment.sweepMarketplaceClosed(o.organization_id) }
        catch (e) { this.logger.warn(`[sweep] org=${o.organization_id.slice(0, 8)}: ${(e as Error).message}`) }
        // despachado por fora (agência/coleta) → sai da fila do CD (status ao vivo do ML)
        try { await this.fulfillment.sweepDespachadosForaDoCd(o.organization_id) }
        catch (e) { this.logger.warn(`[sweep-despachados] org=${o.organization_id.slice(0, 8)}: ${(e as Error).message}`) }
        // uma vez só: pendentes pagos antes da virada que o ML ainda mostra pra enviar
        try { await this.fulfillment.importarPendentesAntesDaVirada(o.organization_id) }
        catch (e) { this.logger.warn(`[pre-virada] org=${o.organization_id.slice(0, 8)}: ${(e as Error).message}`) }
      }
    } catch (e) {
      this.logger.warn(`[sweep] tick falhou: ${(e as Error).message}`)
    }
  }
}
