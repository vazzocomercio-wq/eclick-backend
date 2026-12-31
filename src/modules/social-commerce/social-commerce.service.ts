import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common'
import { Cron } from '@nestjs/schedule'
import { supabaseAdmin } from '../../common/supabase'
import { MetaCatalogService } from './meta-catalog.service'
import type {
  SocialCommerceChannel,
  SocialCommerceChannelRow,
  SocialCommerceProductRow,
  ProductSyncStatus,
  MetaProductData,
  CatalogOrphan,
} from './social-commerce.types'

/** Força https:// em URLs de imagem. Meta rejeita/não-carrega image_link
 *  em http (insecure). Fotos do ML vêm de http://http2.mlstatic.com mas o
 *  mesmo host serve em https — só trocar o protocolo. URLs já https ou
 *  protocol-relative (//) passam intactas; vazias retornam ''. */
function toHttps(url: string | null | undefined): string {
  if (!url) return ''
  const trimmed = url.trim()
  if (trimmed.startsWith('https://')) return trimmed
  if (trimmed.startsWith('http://'))  return 'https://' + trimmed.slice('http://'.length)
  if (trimmed.startsWith('//'))       return 'https:' + trimmed
  return trimmed
}

interface ProductForSync {
  id:                    string
  organization_id:       string
  name:                  string
  brand:                 string | null
  category:              string | null
  price:                 number | null
  sale_price:            number | null
  sale_start_at:         string | null
  sale_end_at:           string | null
  stock:                 number | null
  description:           string | null
  ai_short_description:  string | null
  photo_urls:            string[] | null
  channel_titles:        Record<string, string> | null
  channel_descriptions:  Record<string, string> | null
  gtin:                  string | null
  condition:             string | null
  ml_permalink:          string | null
  sku:                   string | null
  storefront_visible:    boolean | null
}

@Injectable()
export class SocialCommerceService {
  private readonly logger = new Logger(SocialCommerceService.name)

  constructor(private readonly meta: MetaCatalogService) {}

  // ─────────────────────────────────────────────────────────────────
  // STATUS / SETUP
  // ─────────────────────────────────────────────────────────────────

  async getStatus(orgId: string, channel: SocialCommerceChannel): Promise<SocialCommerceChannelRow | null> {
    const { data, error } = await supabaseAdmin
      .from('social_commerce_channels')
      .select('*')
      .eq('organization_id', orgId)
      .eq('channel', channel)
      .maybeSingle()
    if (error) throw new BadRequestException(`Erro: ${error.message}`)
    return (data as SocialCommerceChannelRow) ?? null
  }

  /** Verifica a saude do token AGORA (sem esperar o cron das 06:00) e
   *  persiste o resultado. Usado pelo botao "Verificar conexao" da tela e
   *  logo depois do re-OAuth, pra confirmar que a data nova pegou. */
  async refreshTokenHealth(
    orgId: string,
    channel: SocialCommerceChannel = 'instagram_shop',
  ): Promise<{ alert: string | null; valid: boolean; data_access_expires_at: string | null }> {
    const ch = await this.getStatus(orgId, channel)
    if (!ch?.access_token) throw new BadRequestException('Canal sem token — conecte o Meta primeiro')

    const health = await this.meta.debugToken(ch.access_token)
    const patch  = this.meta.buildTokenHealthPatch(health)
    await supabaseAdmin
      .from('social_commerce_channels')
      .update({
        config:           { ...(ch.config ?? {}), ...patch },
        token_expires_at: health.expires_at,
      })
      .eq('id', ch.id)

    return {
      alert:                  patch.token_alert as string | null,
      valid:                  health.is_valid,
      data_access_expires_at: health.data_access_expires_at,
    }
  }

  async listAvailablePages(orgId: string): Promise<Array<{ id: string; name: string; instagram_business_account?: { id: string } }>> {
    const ch = await this.getStatus(orgId, 'instagram_shop')
    if (!ch?.access_token) throw new BadRequestException('Conecte o Meta primeiro')
    return this.meta.listPages(ch.access_token)
  }

  async listAvailableCatalogs(orgId: string, businessId?: string): Promise<Array<{ id: string; name: string }>> {
    const ch = await this.getStatus(orgId, 'instagram_shop')
    if (!ch?.access_token) throw new BadRequestException('Conecte o Meta primeiro')
    return this.meta.listCatalogs(ch.access_token, businessId)
  }

  // ── Instagram Shopping — Tag de produtos (Frente 2) ──────────────────

  /** Resolve o IG Business Account a partir da Page configurada e persiste
   *  em config.instagram_account_id (corrige o null herdado do setup que
   *  só capturava a Page). Retorna a conta IG resolvida. */
  async resolveInstagramAccount(orgId: string): Promise<{
    id: string; username?: string; name?: string; profile_picture_url?: string
  }> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    const pageId = (ch.config as Record<string, unknown>)?.page_id as string | undefined
      ?? ch.external_account_id
    if (!pageId) throw new BadRequestException('Page do Facebook não configurada no canal')

    const igAccount = await this.meta.getInstagramAccount(ch.access_token!, pageId)
    if (!igAccount) {
      throw new BadRequestException(
        'A Página do Facebook não tem uma conta Instagram Business vinculada. ' +
        'Vincule @vazzooficial à Página Vazzo no Meta Business Suite.',
      )
    }

    await supabaseAdmin
      .from('social_commerce_channels')
      .update({ config: { ...(ch.config as Record<string, unknown>), instagram_account_id: igAccount.id, instagram_username: igAccount.username } })
      .eq('id', ch.id)

    return igAccount
  }

  /** IG account id atual (do config) ou resolve on-the-fly. */
  private async getIgUserId(ch: SocialCommerceChannelRow): Promise<string> {
    const cfg = (ch.config ?? {}) as Record<string, unknown>
    const cached = cfg.instagram_account_id as string | null | undefined
    if (cached) return cached
    const pageId = (cfg.page_id as string | undefined) ?? ch.external_account_id
    if (!pageId) throw new BadRequestException('Page do Facebook não configurada')
    const ig = await this.meta.getInstagramAccount(ch.access_token!, pageId)
    if (!ig) throw new BadRequestException('Página sem conta Instagram Business vinculada')
    await supabaseAdmin
      .from('social_commerce_channels')
      .update({ config: { ...cfg, instagram_account_id: ig.id, instagram_username: ig.username } })
      .eq('id', ch.id)
    return ig.id
  }

  /** Lista posts/reels do IG, marcando quais já têm produtos tagueados
   *  (1 chamada extra de product_tags por mídia — só pros que são IMAGE/
   *  CAROUSEL, que aceitam tag). */
  /** Apaga posts do feed. IRREVERSIVEL — nao ha "desfazer" na Meta.
   *
   *  Feito em lote porque o caso de uso e limpar o feed pra recomecar a
   *  marca (Vazzo, 08/2026: 10 posts da linha antiga de iluminacao). Nao
   *  para no primeiro erro: devolve o que apagou e o que falhou, pra tela
   *  poder mostrar exatamente o que sobrou. */
  async deleteInstagramMedia(orgId: string, mediaIds: string[]): Promise<{
    deleted: string[]
    failed:  Array<{ id: string; error: string }>
  }> {
    if (!mediaIds?.length) throw new BadRequestException('Nenhum post informado')
    const ch = await this.requireConnected(orgId, 'instagram_shop')

    const deleted: string[] = []
    const failed:  Array<{ id: string; error: string }> = []
    for (const id of mediaIds) {
      try {
        await this.meta.deleteInstagramMedia(ch.access_token!, id)
        deleted.push(id)
      } catch (e) {
        failed.push({ id, error: (e as Error).message })
      }
    }
    this.logger.log(`[social-commerce.deleteMedia] org=${orgId.slice(0,8)} apagados=${deleted.length} falhas=${failed.length}`)
    return { deleted, failed }
  }

  async listInstagramMedia(orgId: string, after?: string): Promise<{
    data: Array<{
      id: string; media_type: string; media_url?: string; thumbnail_url?: string
      caption?: string; permalink?: string; timestamp?: string; tagged_count: number
    }>
    after?: string
  }> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    const igUserId = await this.getIgUserId(ch)
    const media = await this.meta.listInstagramMedia(ch.access_token!, igUserId, 25, after)

    // Anota tagged_count por mídia (best-effort — falha não quebra a lista)
    const withTags = await Promise.all(media.data.map(async m => {
      let tagged_count = 0
      try {
        const tags = await this.meta.getMediaProductTags(ch.access_token!, m.id)
        tagged_count = tags.length
      } catch { /* mídia que não aceita tag ou sem permissão — ignora */ }
      return { ...m, tagged_count }
    }))
    return { data: withTags, after: media.after }
  }

  /** Produtos disponíveis pra taguear — vem do CATÁLOGO META (não do nosso
   *  DB), porque o product_tags do Instagram exige o `id` NUMÉRICO do produto
   *  no catálogo (ex: 35920057667609727), e não o SKU/retailer_id que
   *  guardamos em external_product_id. Esse `id` é o que vai pra tag. */
  async listTaggableProducts(orgId: string, search?: string): Promise<Array<{
    id: string; retailer_id?: string; name: string; image?: string; price?: string
  }>> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    const products = await this.meta.listCatalogProducts(ch.access_token!, ch.external_catalog_id!, 500)
    let rows = products.map(p => ({
      id:          p.id,
      retailer_id: p.retailer_id,
      name:        p.name ?? '',
      image:       p.image_url,
      price:       p.price,
    }))
    if (search?.trim()) {
      const q = search.trim().toLowerCase()
      rows = rows.filter(r => r.name.toLowerCase().includes(q) || (r.retailer_id ?? '').toLowerCase().includes(q))
    }
    return rows
  }

  /** Lê tags existentes de uma mídia. */
  async getMediaTags(orgId: string, mediaId: string) {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    return this.meta.getMediaProductTags(ch.access_token!, mediaId)
  }

  /** Tagueia produtos numa mídia. `tags[].product_id` é o ID NUMÉRICO do
   *  produto no catálogo Meta (vem de listTaggableProducts, NÃO é o SKU).
   *  x,y opcionais (0-1, só pra IMAGE). */
  async tagProductsOnMedia(orgId: string, mediaId: string, tags: Array<{
    product_id: string; x?: number; y?: number
  }>): Promise<{ success: boolean; tagged: number }> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    if (!tags.length) throw new BadRequestException('Nenhum produto pra taguear')
    await this.meta.tagProductsOnMedia(
      ch.access_token!,
      mediaId,
      tags.map(t => ({ product_id: t.product_id, x: t.x, y: t.y })),
    )
    // Valida na fonte (regra de ouro Meta) — confirma que landou
    const after = await this.meta.getMediaProductTags(ch.access_token!, mediaId)
    return { success: true, tagged: after.length }
  }

  /** Remove tags de produtos de uma mídia. productIds = IDs numéricos Meta. */
  async untagProductsOnMedia(orgId: string, mediaId: string, productIds: string[]): Promise<{ success: boolean }> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    return this.meta.untagProductsOnMedia(ch.access_token!, mediaId, productIds)
  }

  /** Salva escolhas finais (Page + IG Business Account + Catalog ID).
   *  Marca o canal como 'connected'. */
  async setupCatalog(orgId: string, body: {
    page_id:               string
    instagram_account_id?: string
    catalog_id:            string
    pixel_id?:             string
  }): Promise<SocialCommerceChannelRow> {
    if (!body.page_id || !body.catalog_id) {
      throw new BadRequestException('page_id e catalog_id obrigatórios')
    }
    const ch = await this.getStatus(orgId, 'instagram_shop')
    if (!ch) throw new BadRequestException('Conecte o Meta primeiro (POST /social-commerce/instagram/connect)')

    const { data, error } = await supabaseAdmin
      .from('social_commerce_channels')
      .update({
        external_account_id: body.instagram_account_id ?? body.page_id,
        external_catalog_id: body.catalog_id,
        external_pixel_id:   body.pixel_id ?? null,
        config: {
          ...ch.config,
          page_id:              body.page_id,
          instagram_account_id: body.instagram_account_id ?? null,
          catalog_id:           body.catalog_id,
          currency:             'BRL',
          auto_sync:            true,
        },
        status: 'connected',
        last_error: null,
      })
      .eq('id', ch.id)
      .select('*')
      .maybeSingle()
    if (error || !data) throw new BadRequestException(`Erro: ${error?.message ?? 'falha no update'}`)
    return data as SocialCommerceChannelRow
  }

  // ── WhatsApp Business — vincular catalog ao WABA ────────────────────

  /** Lista WhatsApp Business Accounts (WABAs) do user.
   *  Reusa o access_token do channel 'instagram_shop' — o OAuth Meta
   *  cobre todos os scopes (catalog + whatsapp + business). */
  async listAvailableWabas(orgId: string): Promise<Array<{
    id: string; name: string; business_id: string | null
    phone_numbers?: Array<{ id: string; display_phone_number: string; verified_name: string }>
  }>> {
    const ch = await this.getStatus(orgId, 'instagram_shop')
    if (!ch?.access_token) throw new BadRequestException('Conecte o Meta primeiro')
    return this.meta.listWabas(ch.access_token)
  }

  /** Configura o canal whatsapp_business: vincula o catalog ao WABA no
   *  Meta + persiste linha em social_commerce_channels. Reusa o token
   *  Meta da row instagram_shop. */
  async setupWhatsAppCatalog(orgId: string, body: {
    waba_id:           string
    catalog_id:        string
    phone_number_id?:  string  // pra envio futuro via Cloud API
    display_phone?:    string  // pra widget "Ver catalogo" da loja
  }): Promise<SocialCommerceChannelRow> {
    if (!body.waba_id || !body.catalog_id) {
      throw new BadRequestException('waba_id e catalog_id obrigatórios')
    }
    const ig = await this.getStatus(orgId, 'instagram_shop')
    if (!ig?.access_token) {
      throw new BadRequestException('Conecte o Meta primeiro (POST /social-commerce/instagram/connect)')
    }

    // 1) Vincula no Meta (POST /{waba_id}/product_catalogs?catalog_id=)
    await this.meta.linkCatalogToWaba(ig.access_token, body.waba_id, body.catalog_id)

    // 2) Upsert row whatsapp_business
    const existing = await this.getStatus(orgId, 'whatsapp_business')
    const configPatch = {
      waba_id:          body.waba_id,
      catalog_id:       body.catalog_id,
      phone_number_id:  body.phone_number_id ?? null,
      display_phone:    body.display_phone ?? null,
    }

    if (existing) {
      const { data, error } = await supabaseAdmin
        .from('social_commerce_channels')
        .update({
          access_token:        ig.access_token,
          token_expires_at:    ig.token_expires_at,
          external_account_id: body.waba_id,
          external_catalog_id: body.catalog_id,
          config: { ...existing.config, ...configPatch },
          status: 'connected',
          last_error: null,
        })
        .eq('id', existing.id)
        .select('*').maybeSingle()
      if (error || !data) throw new BadRequestException(`Erro: ${error?.message ?? 'sem dados'}`)
      return data as SocialCommerceChannelRow
    }

    const { data, error } = await supabaseAdmin
      .from('social_commerce_channels')
      .insert({
        organization_id:     orgId,
        channel:             'whatsapp_business',
        access_token:        ig.access_token,
        token_expires_at:    ig.token_expires_at,
        external_account_id: body.waba_id,
        external_catalog_id: body.catalog_id,
        config:              configPatch,
        status:              'connected',
      })
      .select('*').maybeSingle()
    if (error || !data) throw new BadRequestException(`Erro: ${error?.message ?? 'sem dados'}`)
    return data as SocialCommerceChannelRow
  }

  /** Bypass — quando o BM eh SMB business type, a Meta recusa linkCatalogToWaba
   *  com erro #10 mesmo se a UI tambem nao oferecer caminho manual. Esse
   *  metodo PULA a chamada Meta e salva o channel local como connected
   *  pra a UI da loja exibir o widget "Ver catalogo". A vinculacao Meta
   *  real fica pendente ate Business Verification aprovar — apos isso,
   *  rodar `setupWhatsAppCatalog` normal pra fazer o link via API. */
  async setupWhatsAppCatalogManual(orgId: string, body: {
    waba_id:           string
    catalog_id:        string
    phone_number_id?:  string
    display_phone?:    string
  }): Promise<SocialCommerceChannelRow> {
    if (!body.waba_id || !body.catalog_id) {
      throw new BadRequestException('waba_id e catalog_id obrigatórios')
    }
    const ig = await this.getStatus(orgId, 'instagram_shop')
    if (!ig?.access_token) {
      throw new BadRequestException('Conecte o Meta primeiro')
    }

    const existing = await this.getStatus(orgId, 'whatsapp_business')
    const configPatch = {
      waba_id:          body.waba_id,
      catalog_id:       body.catalog_id,
      phone_number_id:  body.phone_number_id ?? null,
      display_phone:    body.display_phone ?? null,
      manual_link:      true,  // marca como vinculado manualmente (sem chamada API Meta)
    }

    if (existing) {
      const { data, error } = await supabaseAdmin
        .from('social_commerce_channels')
        .update({
          access_token:        ig.access_token,
          token_expires_at:    ig.token_expires_at,
          external_account_id: body.waba_id,
          external_catalog_id: body.catalog_id,
          config: { ...existing.config, ...configPatch },
          status: 'connected',
          last_error: null,
        })
        .eq('id', existing.id)
        .select('*').maybeSingle()
      if (error || !data) throw new BadRequestException(`Erro: ${error?.message ?? 'sem dados'}`)
      return data as SocialCommerceChannelRow
    }

    const { data, error } = await supabaseAdmin
      .from('social_commerce_channels')
      .insert({
        organization_id:     orgId,
        channel:             'whatsapp_business',
        access_token:        ig.access_token,
        token_expires_at:    ig.token_expires_at,
        external_account_id: body.waba_id,
        external_catalog_id: body.catalog_id,
        config:              configPatch,
        status:              'connected',
      })
      .select('*').maybeSingle()
    if (error || !data) throw new BadRequestException(`Erro: ${error?.message ?? 'sem dados'}`)
    return data as SocialCommerceChannelRow
  }

  /** Desvincula no Meta + zera status local. */
  async disconnectWhatsAppCatalog(orgId: string): Promise<{ ok: true }> {
    const ch = await this.getStatus(orgId, 'whatsapp_business')
    if (ch?.access_token && ch.external_account_id && ch.external_catalog_id) {
      try {
        await this.meta.unlinkCatalogFromWaba(ch.access_token, ch.external_account_id, ch.external_catalog_id)
      } catch { /* best-effort — segue desconectando local */ }
    }
    return this.disconnect(orgId, 'whatsapp_business')
  }

  /** Auto-sync usado pelo ProductsService quando produto vira
   *  storefront_visible=true. Best-effort: se a org nao tem canal Meta
   *  conectado, retorna { skipped:true } sem lancar. Se tem, dispara
   *  syncProduct em paralelo (settled — falha de um nao bloqueia os
   *  outros). Idempotente. */
  async tryAutoSyncProducts(
    orgId: string,
    productIds: string[],
  ): Promise<{ skipped: boolean; synced: number; failed: number }> {
    if (!productIds || productIds.length === 0) {
      return { skipped: true, synced: 0, failed: 0 }
    }
    const ch = await this.getStatus(orgId, 'instagram_shop')
    if (!ch || ch.status !== 'connected') {
      // Sem canal Meta conectado — silencioso. Lojista podera rodar sync
      // depois quando conectar.
      return { skipped: true, synced: 0, failed: 0 }
    }
    const results = await Promise.allSettled(
      productIds.map(pid => this.syncProduct(orgId, pid)),
    )
    const synced = results.filter(r => r.status === 'fulfilled').length
    const failed = results.length - synced
    return { skipped: false, synced, failed }
  }

  async disconnect(orgId: string, channel: SocialCommerceChannel): Promise<{ ok: true }> {
    const { error } = await supabaseAdmin
      .from('social_commerce_channels')
      .update({
        access_token:     null,
        refresh_token:    null,
        token_expires_at: null,
        status:           'disconnected',
        last_error:       null,
      })
      .eq('organization_id', orgId)
      .eq('channel', channel)
    if (error) throw new BadRequestException(`Erro: ${error.message}`)
    return { ok: true }
  }

  // ─────────────────────────────────────────────────────────────────
  // SYNC
  // ─────────────────────────────────────────────────────────────────

  /** Sincroniza 1 produto pra Meta. Cria mapping em
   *  social_commerce_products se ainda não existir. */
  async syncProduct(orgId: string, productId: string): Promise<{
    ok:                   true
    external_product_id?: string
    sync_status:          ProductSyncStatus
  }> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    const product = await this.fetchProduct(productId, orgId)
    const storeSlug = await this.fetchStoreSlug(orgId)

    const metaData = this.mapToMetaFormat(product, ch, storeSlug)
    const retailerId = product.sku || product.id

    // Marca como syncing
    await this.upsertProductMapping(ch, productId, orgId, { sync_status: 'syncing' })

    try {
      // CREATE se o item ainda nao existe — ver comentario no syncAll.
      const existe = await this.meta.catalogHasRetailerId(ch.access_token!, ch.external_catalog_id!, retailerId)
      const result = await this.meta.batchUpdateProducts(
        ch.access_token!,
        ch.external_catalog_id!,
        [{ method: existe ? 'UPDATE' : 'CREATE', retailer_id: retailerId, data: metaData }],
      )

      if (result.errors && result.errors.length > 0) {
        const msg = result.errors.map(e => e.message).join('; ').slice(0, 300)
        await this.upsertProductMapping(ch, productId, orgId, {
          sync_status: 'error',
          last_error:  msg,
        })
        await this.bumpChannelMetric(ch.id, { sync_errors: ch.sync_errors + 1 })
        throw new BadRequestException(`Meta rejeitou: ${msg}`)
      }

      const externalId = result.handles?.[0] ?? `${retailerId}`
      await this.upsertProductMapping(ch, productId, orgId, {
        sync_status:        'synced',
        external_product_id: externalId,
        last_synced_at:     new Date().toISOString(),
        synced_data:        metaData as unknown as Record<string, unknown>,
        last_error:         null,
      })
      await this.bumpChannelMetric(ch.id, { products_synced: ch.products_synced + 1, last_sync_at: new Date().toISOString(), last_sync_status: 'success' })
      return { ok: true, external_product_id: externalId, sync_status: 'synced' }
    } catch (e) {
      const msg = (e as Error).message ?? 'erro'
      await this.upsertProductMapping(ch, productId, orgId, {
        sync_status: 'error',
        last_error:  msg.slice(0, 300),
      })
      throw e
    }
  }

  /** Sync em massa — todo produto visível na vitrine (`storefront_visible=true`)
   *  com nome + preço vai pro catálogo Meta.
   *
   *  Implementação: UMA chamada batch por chunk de 1000 produtos
   *  (Meta `items_batch` aceita até 5000 items). Antes era 1 chamada por
   *  produto — bate rate limit #80014 com 100+ produtos rapidinho. */
  async syncAll(orgId: string): Promise<{
    synced: number
    failed: number
    skipped: number
    /** Quantos sairam do ar por nao estarem mais na vitrine. */
    unpublished: number
  }> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')
    const storeSlug = await this.fetchStoreSlug(orgId)

    // 1) Lista produtos visíveis com tudo que mapToMetaFormat precisa
    const { data: products, error } = await supabaseAdmin
      .from('products')
      .select(`
        id, organization_id, name, brand, category, price, stock,
        sale_price, sale_start_at, sale_end_at,
        description, ai_short_description, photo_urls,
        channel_titles, channel_descriptions, gtin, condition,
        ml_permalink, sku, storefront_visible
      `)
      .eq('organization_id', orgId)
      .eq('storefront_visible', true)
      .limit(5000)
    if (error) throw new BadRequestException(`Erro ao listar: ${error.message}`)
    // Vitrine vazia nao e motivo pra pular a limpeza — pelo contrario: se
    // TODO produto saiu da loja, todo item do catalogo virou orfao.
    if (!products?.length) {
      return { synced: 0, failed: 0, skipped: 0, unpublished: await this.unpublishOrphans(orgId, ch) }
    }

    // 2) Constrói requests + pula inválidos. Item que ainda nao existe no
    // catalogo vai como CREATE: `UPDATE` de retailer_id desconhecido responde
    // sem erro e nao cria nada (5 produtos novos ficaram de fora em 02/11/2026).
    const noCatalogo = new Set(
      (await this.meta.listCatalogProducts(ch.access_token!, ch.external_catalog_id!, 100_000))
        .map(i => i.retailer_id)
        .filter((r): r is string => Boolean(r)),
    )
    type R = { method: 'CREATE' | 'UPDATE'; retailer_id: string; data: MetaProductData; product_id: string }
    const requests: R[] = []
    let skipped = 0
    for (const p of products as ProductForSync[]) {
      if (!p.name?.trim() || !p.price || Number(p.price) <= 0) {
        skipped++
        continue
      }
      const metaData = this.mapToMetaFormat(p, ch, storeSlug)
      const retailerId = p.sku || p.id
      const method = noCatalogo.has(retailerId) ? 'UPDATE' : 'CREATE'
      requests.push({ method, retailer_id: retailerId, data: metaData, product_id: p.id })
    }
    if (!requests.length) {
      return { synced: 0, failed: 0, skipped, unpublished: await this.unpublishOrphans(orgId, ch) }
    }

    // 3) Envia em chunks de 1000 (margem do limite 5000 da Meta)
    const CHUNK_SIZE = 1000
    let synced = 0, failed = 0
    const now = new Date().toISOString()

    for (let i = 0; i < requests.length; i += CHUNK_SIZE) {
      const chunk = requests.slice(i, i + CHUNK_SIZE)
      try {
        const result = await this.meta.batchUpdateProducts(
          ch.access_token!,
          ch.external_catalog_id!,
          chunk.map(r => ({ method: r.method, retailer_id: r.retailer_id, data: r.data })),
        )

        // Erros em batch (rate limit, auth, etc) — marca todo o chunk como error
        if (result.errors && result.errors.length > 0) {
          const errMsg = result.errors.map(e => e.message).join('; ').slice(0, 300)
          const errorRows = chunk.map(r => ({
            channel_id:      ch.id,
            product_id:      r.product_id,
            organization_id: orgId,
            sync_status:     'error' as const,
            last_error:      errMsg,
          }))
          await supabaseAdmin
            .from('social_commerce_products')
            .upsert(errorRows, { onConflict: 'channel_id,product_id' })
          failed += chunk.length
          this.logger.warn(`[social-commerce.syncAll] chunk ${i / CHUNK_SIZE} (${chunk.length} items) falhou: ${errMsg}`)
          continue
        }

        // Sucesso — marca todos como synced num upsert só
        const successRows = chunk.map((r, idx) => ({
          channel_id:          ch.id,
          product_id:          r.product_id,
          organization_id:     orgId,
          sync_status:         'synced' as const,
          external_product_id: result.handles?.[idx] ?? r.retailer_id,
          last_synced_at:      now,
          synced_data:         r.data as unknown as Record<string, unknown>,
          last_error:          null,
        }))
        await supabaseAdmin
          .from('social_commerce_products')
          .upsert(successRows, { onConflict: 'channel_id,product_id' })
        synced += chunk.length
      } catch (e) {
        const msg = (e as Error).message ?? 'erro'
        this.logger.warn(`[social-commerce.syncAll] chunk ${i / CHUNK_SIZE} excecao: ${msg}`)
        failed += chunk.length
      }
    }

    // 4) Atualiza contadores. O catalog Meta eh compartilhado entre
    //    instagram_shop e whatsapp_business (mesmo external_catalog_id),
    //    entao TODOS os canais do org que apontam pro mesmo catalog devem
    //    refletir o sync — senao a tela do WhatsApp mostra "0 sincronizados"
    //    mesmo depois do sync rodar (porque o counter so subiu na row do IG).
    //
    //    products_synced/sync_errors sao SETADOS (nao somados): syncAll
    //    re-sincroniza TODOS os produtos visiveis a cada chamada, entao o
    //    total deste run JA E o total atual. Somar inflava o numero a cada
    //    clique + cron (chegou em 2714 com ~260 produtos reais).
    const status = failed === 0 ? 'success' : (synced > 0 ? 'partial' : 'error')
    await supabaseAdmin
      .from('social_commerce_channels')
      .update({
        products_synced:  synced,
        sync_errors:      failed,
        last_sync_at:     now,
        last_sync_status: status,
      })
      .eq('organization_id', orgId)
      .eq('external_catalog_id', ch.external_catalog_id!)

    // 5) Tira do ar quem saiu da vitrine. Ate aqui o syncAll so mandava
    //    UPDATE dos visiveis e nunca desfazia nada — produto retirado da
    //    loja continuava `published` no catalogo pra sempre, com preco e
    //    estoque congelados no dia em que saiu (na Vazzo eram 265 itens
    //    fantasma contra 46 reais, auditoria 23/08/2026).
    const unpublished = await this.unpublishOrphans(orgId, ch)

    return { synced, failed, skipped, unpublished }
  }

  /** Produtos que estao mapeados no catalogo da Meta mas ja NAO estao mais
   *  visiveis na vitrine. Read-only — serve pro preview da tela e pro
   *  unpublishOrphans. */
  async listCatalogOrphans(orgId: string): Promise<CatalogOrphan[]> {
    const ch = await this.requireConnected(orgId, 'instagram_shop')

    const { data: mapped } = await supabaseAdmin
      .from('social_commerce_products')
      .select('product_id')
      .eq('organization_id', orgId)
      .eq('channel_id', ch.id)
      .neq('sync_status', 'paused')
    const mappedIds = ((mapped ?? []) as Array<{ product_id: string }>).map(r => r.product_id)
    if (mappedIds.length === 0) return []

    const { data: visible } = await supabaseAdmin
      .from('products')
      .select('id')
      .eq('organization_id', orgId)
      .eq('storefront_visible', true)
      .limit(5000)
    const visibleIds = new Set(((visible ?? []) as Array<{ id: string }>).map(r => r.id))

    const orphanIds = mappedIds.filter(id => !visibleIds.has(id))
    if (orphanIds.length === 0) return []

    // Busca em lotes: o `in.()` do PostgREST vai na URL e estoura com
    // muitos UUIDs.
    const out: CatalogOrphan[] = []
    const LOTE = 100
    for (let i = 0; i < orphanIds.length; i += LOTE) {
      const { data } = await supabaseAdmin
        .from('products')
        .select('id, name, sku, price, stock')
        .in('id', orphanIds.slice(i, i + LOTE))
      for (const p of (data ?? []) as Array<{
        id: string; name: string; sku: string | null; price: number | null; stock: number | null
      }>) {
        out.push({
          product_id:  p.id,
          // Mesma regra do sync: `sku || id`. Precisa bater, senao a Meta
          // nao acha o item pra esconder.
          retailer_id: p.sku || p.id,
          name:        p.name,
          sku:         p.sku,
          price:       p.price,
          stock:       p.stock,
        })
      }
    }
    return out
  }

  /** ARQUIVA os orfaos (`status: archived`) — somem da loja do Instagram
   *  e do catalogo do WhatsApp, mas continuam no catalogo.
   *
   *  Arquivamos em vez de DELETE de proposito: e reversivel (voltou pra
   *  vitrine, o mapToMetaFormat manda `status: active` de novo) e nao
   *  quebra a tag de produto em post ja publicado.
   *
   *  🔴 O campo e `status`, nao `visibility`. Ver o comentario em
   *  MetaProductData: `visibility: 'staging'` responde 200, grava a
   *  string e NAO esconde nada. Quem for mexer aqui, confira lendo de
   *  volta — tem que virar `visibility: 'hidden'`. */
  private async unpublishOrphans(
    orgId: string,
    ch: SocialCommerceChannelRow,
  ): Promise<number> {
    let orphans: CatalogOrphan[]
    try {
      orphans = await this.listCatalogOrphans(orgId)
    } catch (e) {
      this.logger.warn(`[social-commerce.unpublish] listagem falhou: ${(e as Error).message}`)
      return 0
    }
    if (orphans.length === 0) return 0

    this.logger.log(`[social-commerce.unpublish] escondendo ${orphans.length} produto(s) fora da vitrine`)

    const CHUNK_SIZE = 1000
    let hidden = 0
    for (let i = 0; i < orphans.length; i += CHUNK_SIZE) {
      const chunk = orphans.slice(i, i + CHUNK_SIZE)
      try {
        const result = await this.meta.batchUpdateProducts(
          ch.access_token!,
          ch.external_catalog_id!,
          chunk.map(o => ({
            method:      'UPDATE' as const,
            retailer_id: o.retailer_id,
            // So os campos que mudam: a Meta faz merge no item existente.
            data:        { status: 'archived' } as unknown as MetaProductData,
          })),
        )
        if (result.errors && result.errors.length > 0) {
          this.logger.warn(
            `[social-commerce.unpublish] chunk ${i / CHUNK_SIZE}: ${result.errors.map(e => e.message).join('; ').slice(0, 300)}`,
          )
          continue
        }
        // 'paused' = fora do ar de proposito. Diferente de 'error', e o
        // listCatalogOrphans ignora esses na proxima passada.
        await supabaseAdmin
          .from('social_commerce_products')
          .update({ sync_status: 'paused', last_synced_at: new Date().toISOString(), last_error: null })
          .eq('organization_id', orgId)
          .eq('channel_id', ch.id)
          .in('product_id', chunk.map(o => o.product_id))
        hidden += chunk.length
      } catch (e) {
        this.logger.warn(`[social-commerce.unpublish] chunk ${i / CHUNK_SIZE} excecao: ${(e as Error).message}`)
      }
    }
    return hidden
  }

  /** Worker — produtos com sync_status pending/error de canais conectados.
   *  Cross-org, retorna até `limit`. */
  async listPendingSyncs(limit = 20): Promise<Array<{
    organization_id: string
    product_id:      string
    channel:         SocialCommerceChannel
  }>> {
    const { data, error } = await supabaseAdmin
      .from('social_commerce_products')
      .select(`
        organization_id, product_id,
        channel:social_commerce_channels!inner(channel, status)
      `)
      .in('sync_status', ['pending', 'error'])
      .limit(limit)
    if (error) {
      this.logger.warn(`[social-commerce] listPendingSyncs: ${error.message}`)
      return []
    }
    type Row = {
      organization_id: string
      product_id:      string
      channel: { channel: SocialCommerceChannel; status: string } | { channel: SocialCommerceChannel; status: string }[]
    }
    return ((data ?? []) as Row[])
      .map(r => {
        const ch = Array.isArray(r.channel) ? r.channel[0] : r.channel
        return ch?.status === 'connected'
          ? { organization_id: r.organization_id, product_id: r.product_id, channel: ch.channel }
          : null
      })
      .filter((x): x is { organization_id: string; product_id: string; channel: SocialCommerceChannel } => x !== null)
  }

  /** Onda 3 / S3 — TikTok Shop readiness checklist. Não exige integração
   *  real ainda; só verifica se o produto está pronto pra ir quando a API
   *  liberar no Brasil. */
  async tiktokReadiness(orgId: string, productId: string): Promise<{
    ready: boolean
    checks: Array<{ key: string; ok: boolean; label: string; hint?: string }>
  }> {
    const { data: p, error } = await supabaseAdmin
      .from('products')
      .select('id, name, photo_urls, price, category, channel_titles')
      .eq('id', productId)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (error) throw new BadRequestException(`Erro: ${error.message}`)
    if (!p)    throw new NotFoundException('Produto não encontrado')

    // Conta vídeos do creative aprovados ligados ao produto (best-effort)
    const { count: videoCount } = await supabaseAdmin
      .from('creative_videos')
      .select('id', { count: 'exact', head: true })
      .eq('product_id', productId)
      .eq('status', 'approved')

    const photos: string[] = (p as { photo_urls: string[] | null }).photo_urls ?? []
    const ttTitle = ((p as { channel_titles: Record<string, string> | null }).channel_titles?.tiktok)
      ?? (p as { name: string }).name
    const checks = [
      { key: 'has_video',     label: 'Tem vídeo aprovado',           ok: (videoCount ?? 0) > 0,
        hint: 'Gere via IA Criativo (E3a) — TikTok Shop requer vídeo curto' },
      { key: 'short_title',   label: 'Título ≤ 60 chars',            ok: ttTitle.length <= 60,
        hint: `Título atual: ${ttTitle.length} chars. Defina channel_titles.tiktok mais curto.` },
      { key: 'has_price',     label: 'Tem preço',                    ok: ((p as { price: number | null }).price ?? 0) > 0 },
      { key: 'enough_photos', label: '≥ 5 imagens',                  ok: photos.length >= 5,
        hint: `Atual: ${photos.length}. TikTok Shop exige boa cobertura visual.` },
      { key: 'has_category',  label: 'Categoria definida',           ok: Boolean((p as { category: string | null }).category) },
    ]
    return { ready: checks.every(c => c.ok), checks }
  }

  async listSyncedProducts(orgId: string, channel: SocialCommerceChannel): Promise<SocialCommerceProductRow[]> {
    const ch = await this.getStatus(orgId, channel)
    if (!ch) return []
    const { data, error } = await supabaseAdmin
      .from('social_commerce_products')
      .select('*')
      .eq('channel_id', ch.id)
      .order('updated_at', { ascending: false })
    if (error) throw new BadRequestException(`Erro: ${error.message}`)
    return (data ?? []) as SocialCommerceProductRow[]
  }

  /** Adiciona produtos ao escopo de sync (cria rows pending). */
  async addProductsToSync(orgId: string, channel: SocialCommerceChannel, productIds: string[]): Promise<{ added: number }> {
    const ch = await this.requireConnected(orgId, channel)
    const rows = productIds.map(pid => ({
      channel_id:      ch.id,
      product_id:      pid,
      organization_id: orgId,
      sync_status:     'pending' as ProductSyncStatus,
    }))
    const { error } = await supabaseAdmin
      .from('social_commerce_products')
      .upsert(rows, { onConflict: 'channel_id,product_id' })
    if (error) throw new BadRequestException(`Erro: ${error.message}`)
    return { added: productIds.length }
  }

  async removeProductsFromSync(orgId: string, channel: SocialCommerceChannel, productIds: string[]): Promise<{ removed: number }> {
    const ch = await this.getStatus(orgId, channel)
    if (!ch) return { removed: 0 }

    // Manda DELETE pro Meta também
    if (ch.access_token && ch.external_catalog_id) {
      const products = await supabaseAdmin
        .from('social_commerce_products')
        .select('product_id, external_product_id')
        .eq('channel_id', ch.id)
        .in('product_id', productIds)
      const items = (products.data ?? [])
        .filter(p => p.external_product_id)
        .map(p => ({
          method:      'DELETE' as const,
          retailer_id: p.product_id,
        }))
      if (items.length > 0) {
        try {
          await this.meta.batchUpdateProducts(ch.access_token, ch.external_catalog_id, items)
        } catch (e) {
          this.logger.warn(`[social-commerce.removeProducts] Meta delete falhou: ${(e as Error).message}`)
        }
      }
    }

    const { error } = await supabaseAdmin
      .from('social_commerce_products')
      .delete()
      .eq('channel_id', ch.id)
      .in('product_id', productIds)
    if (error) throw new BadRequestException(`Erro: ${error.message}`)
    return { removed: productIds.length }
  }

  // ─────────────────────────────────────────────────────────────────
  // HELPERS
  // ─────────────────────────────────────────────────────────────────

  private async requireConnected(orgId: string, channel: SocialCommerceChannel): Promise<SocialCommerceChannelRow> {
    const ch = await this.getStatus(orgId, channel)
    if (!ch) throw new NotFoundException('Canal não conectado')
    if (ch.status !== 'connected') {
      throw new BadRequestException(`Canal está ${ch.status}. Refaça setup pra continuar.`)
    }
    if (!ch.access_token || !ch.external_catalog_id) {
      throw new BadRequestException('Canal sem token ou catálogo configurado')
    }
    return ch
  }

  private async fetchProduct(productId: string, orgId: string): Promise<ProductForSync> {
    // landing_page_enabled / landing_page_slug nao existem mais em products
    // (eram da fase antiga de "landing page por produto"). storefront_visible
    // substitui o conceito. URL publica do produto eh montada via
    // store_config.store_slug (lookup separado em fetchStoreSlug).
    const { data, error } = await supabaseAdmin
      .from('products')
      .select(`
        id, organization_id, name, brand, category, price, stock,
        sale_price, sale_start_at, sale_end_at,
        description, ai_short_description, photo_urls,
        channel_titles, channel_descriptions, gtin, condition,
        ml_permalink, sku, storefront_visible
      `)
      .eq('id', productId)
      .eq('organization_id', orgId)
      .maybeSingle()
    if (error)  throw new BadRequestException(`Erro: ${error.message}`)
    if (!data)  throw new NotFoundException('Produto não encontrado')
    return data as ProductForSync
  }

  /** Cache de store_slug por org_id pra evitar N queries durante syncAll. */
  private storeSlugCache = new Map<string, string | null>()
  private async fetchStoreSlug(orgId: string): Promise<string | null> {
    if (this.storeSlugCache.has(orgId)) return this.storeSlugCache.get(orgId) ?? null
    const { data } = await supabaseAdmin
      .from('store_config')
      .select('store_slug')
      .eq('organization_id', orgId).eq('is_primary', true)
      .maybeSingle()
    const slug = (data?.store_slug as string | null) ?? null
    this.storeSlugCache.set(orgId, slug)
    return slug
  }

  private async upsertProductMapping(
    ch: SocialCommerceChannelRow,
    productId: string,
    orgId: string,
    patch: Partial<SocialCommerceProductRow>,
  ): Promise<void> {
    await supabaseAdmin
      .from('social_commerce_products')
      .upsert(
        {
          channel_id:      ch.id,
          product_id:      productId,
          organization_id: orgId,
          ...patch,
        },
        { onConflict: 'channel_id,product_id' },
      )
  }

  private async bumpChannelMetric(channelId: string, patch: Partial<SocialCommerceChannelRow>): Promise<void> {
    await supabaseAdmin
      .from('social_commerce_channels')
      .update(patch)
      .eq('id', channelId)
  }

  /** Onda 3 / S2 — mapeia produto do catálogo pra formato Meta.
   *  `storeSlug` vem do store_config da org — usado pra montar a URL
   *  publica do produto na vitrine (`/loja/{slug}/produto/{id}`). Quando
   *  ausente, cai pro ml_permalink ou pra URL admin de fallback. */
  private mapToMetaFormat(
    p: ProductForSync,
    ch: SocialCommerceChannelRow,
    storeSlug: string | null,
  ): MetaProductData {
    const title = p.channel_titles?.instagram
      ?? p.channel_titles?.loja_propria
      ?? p.name

    const description = p.channel_descriptions?.instagram
      ?? p.ai_short_description
      ?? p.description
      ?? p.name

    const imageUrl = (p.photo_urls && p.photo_urls.length > 0) ? toHttps(p.photo_urls[0]) : ''
    if (!imageUrl) {
      throw new BadRequestException(`Produto ${p.id} sem photo_url — Meta exige imagem`)
    }

    const frontendBase = process.env.FRONTEND_URL ?? 'https://eclick.app.br'
    const productUrl = storeSlug
      ? `${frontendBase}/loja/${storeSlug}/produto/${p.id}`
      : (p.ml_permalink ?? `${frontendBase}/p/${p.id}`)

    const condition: MetaProductData['condition'] =
      p.condition === 'used'        ? 'used'
      : p.condition === 'refurbished' ? 'refurbished'
      : 'new'

    const stockNum = p.stock ?? 0
    const priceNum = p.price ?? 0

    if (priceNum <= 0) {
      throw new BadRequestException(`Produto ${p.id} sem preço — Meta exige price > 0`)
    }

    const out: MetaProductData = {
      title:        title.substring(0, 150),
      description:  description.substring(0, 9999),
      availability: stockNum > 0 ? 'in stock' : 'out of stock',
      condition,
      price:        `${priceNum.toFixed(2)} BRL`,
      link:         productUrl,
      image_link:   imageUrl,
      brand:        p.brand ?? 'Sem marca',
      // Explicito de proposito: produto que VOLTOU pra vitrine precisa
      // sair do arquivo que o unpublishOrphans pos nele. Omitir aqui
      // deixaria ele escondido pra sempre.
      status:       'active',
    }
    // item_type='PRODUCT_ITEM' vai no top-level do batch (em meta-catalog
    // batchUpdateProducts) — nao em cada item.data.
    if (p.photo_urls && p.photo_urls.length > 1) {
      out.additional_image_link = p.photo_urls.slice(1, 10).map(toHttps)
    }
    if (p.gtin)     out.gtin = p.gtin
    if (p.category) out.custom_label_0 = p.category

    // Promocao da loja (espelho da campanha do ML) vai como sale_price com a
    // mesma janela — a Meta mostra o preco riscado e volta sozinha ao cheio
    // no fim. Sem promo vigente manda VAZIO: omitir manteria a promo antiga.
    const salePrice = Number(p.sale_price ?? 0)
    const nowMs = Date.now()
    const vigente = salePrice > 0 && salePrice < priceNum
      && (!p.sale_start_at || Date.parse(p.sale_start_at) <= nowMs)
      && (!p.sale_end_at   || Date.parse(p.sale_end_at)   >  nowMs)
    if (vigente) {
      out.sale_price = `${salePrice.toFixed(2)} BRL`
      out.sale_price_effective_date = p.sale_end_at
        ? `${p.sale_start_at ?? new Date(nowMs).toISOString()}/${p.sale_end_at}`
        : ''
    } else {
      out.sale_price = ''
      out.sale_price_effective_date = ''
    }
    return out
  }

  // ─────────────────────────────────────────────────────────────────
  // CRON — sync diario do catalogo Meta
  // ─────────────────────────────────────────────────────────────────

  /** Reconciliacao noturna: 05:00 BRT (08:00 UTC) varre todas as orgs
   *  com canal `instagram_shop` connected e roda `syncAll`.
   *
   *  Justificativa: auto-sync ao marcar produto visivel cobre o caso
   *  comum, mas pode falhar (Meta API com 5xx, throttle, token expirado
   *  no momento exato). Cron pega o que escapou + reflete mudancas de
   *  preco/stock/foto que o lojista faz fora do toggle de visibilidade.
   *
   *  Best-effort: erros por org sao logados e nao quebram o loop. */
  @Cron('0 5 * * *', { name: 'syncSocialCommerceCatalogs', timeZone: 'America/Sao_Paulo' })
  async dailyCatalogSync(): Promise<void> {
    const { data: channels, error } = await supabaseAdmin
      .from('social_commerce_channels')
      .select('organization_id, id')
      .eq('channel', 'instagram_shop')
      .eq('status', 'connected')

    if (error) {
      this.logger.error(`[daily-sync] select channels falhou: ${error.message}`)
      return
    }
    if (!channels || channels.length === 0) {
      this.logger.log('[daily-sync] nenhum canal conectado — skip')
      return
    }

    this.logger.log(`[daily-sync] iniciando — ${channels.length} canais`)
    let totalSynced = 0, totalFailed = 0
    for (const ch of channels as Array<{ organization_id: string; id: string }>) {
      try {
        const r = await this.syncAll(ch.organization_id)
        totalSynced += r.synced
        totalFailed += r.failed
        this.logger.log(
          `[daily-sync] org=${ch.organization_id.slice(0,8)} synced=${r.synced} failed=${r.failed} skipped=${r.skipped}`,
        )
      } catch (e) {
        this.logger.warn(`[daily-sync] org=${ch.organization_id.slice(0,8)} falhou: ${(e as Error).message}`)
      }
    }
    this.logger.log(`[daily-sync] concluido — synced=${totalSynced} failed=${totalFailed}`)
  }

  /** Saude do token Meta: 06:00 BRT, logo depois do sync diario.
   *
   *  Existe porque a conexao com a Meta morre SEM aviso. O token
   *  long-lived nao expira, mas a Meta corta o acesso a dados 90 dias
   *  depois da ultima interacao do lojista com o app — e nada no produto
   *  olhava essa data. Resultado real (auditoria de 23/08/2026): o
   *  `token_expires_at` na tela marcava 26/05, ja vencido, enquanto tudo
   *  funcionava; e o data access de verdade venceria em 6 dias, sem
   *  ninguem saber.
   *
   *  Roda `debug_token` em cada canal conectado, grava a verdade em
   *  `config` e deixa `config.token_alert` pronto pra tela exibir.
   *
   *  O mesmo token serve instagram_shop E whatsapp_business (mesmo app
   *  Meta), entao os dois canais sao verificados. */
  @Cron('0 6 * * *', { name: 'checkMetaTokenHealth', timeZone: 'America/Sao_Paulo' })
  async checkTokenHealth(): Promise<void> {
    const { data: channels, error } = await supabaseAdmin
      .from('social_commerce_channels')
      .select('id, organization_id, channel, access_token, config, status')
      .in('channel', ['instagram_shop', 'whatsapp_business'])
      .in('status', ['connected', 'connecting'])

    if (error) {
      this.logger.error(`[token-health] select channels falhou: ${error.message}`)
      return
    }
    if (!channels?.length) {
      this.logger.log('[token-health] nenhum canal conectado — skip')
      return
    }

    let alertas = 0, invalidos = 0
    for (const ch of channels as Array<{
      id: string; organization_id: string; channel: string
      access_token: string | null; config: Record<string, unknown> | null; status: string
    }>) {
      if (!ch.access_token) continue
      try {
        const health = await this.meta.debugToken(ch.access_token)
        const patch  = this.meta.buildTokenHealthPatch(health)

        // Token invalido derruba o canal pra 'error': sem isso o sync
        // segue tentando todo dia e falhando em silencio.
        const update: Record<string, unknown> = {
          config:           { ...(ch.config ?? {}), ...patch },
          token_expires_at: health.expires_at,
        }
        if (!health.is_valid && !health.error) {
          update.status     = 'error'
          update.last_error = 'Conexao com a Meta expirada — reconecte em Configuracoes'
          invalidos++
        }
        await supabaseAdmin.from('social_commerce_channels').update(update).eq('id', ch.id)

        const alerta = patch.token_alert as string | null
        if (alerta) {
          alertas++
          this.logger.warn(`[token-health] org=${ch.organization_id.slice(0,8)} ${ch.channel}: ${alerta}`)
        }
      } catch (e) {
        this.logger.warn(`[token-health] org=${ch.organization_id.slice(0,8)} ${ch.channel} falhou: ${(e as Error).message}`)
      }
    }
    this.logger.log(`[token-health] concluido — ${channels.length} canais, ${alertas} alerta(s), ${invalidos} invalido(s)`)
  }
}
