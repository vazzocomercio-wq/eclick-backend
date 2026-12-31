import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { supabaseAdmin } from '../../common/supabase'
import { ActiveBridgeClient } from '../active-bridge/active-bridge.client'
import { StockService } from '../stock/stock.service'
import { hashPassword, signJwt, verifyJwt, verifyPassword } from '../storefront-customers/storefront-customers.service'
import { daLoja } from '../store-config/loja'
import { calcular } from './b2b.precos'
import {
  STATUS_PEDIDO, type B2bCustomer, type B2bItem, type B2bOrder, type B2bOrderStatus, type B2bProduct,
  type B2bSettings, type B2bStore, type B2bTable,
} from './b2b.types'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const CONVITE_MS = 7 * 24 * 3600_000
const PADRAO: B2bSettings = {
  enabled: false, allow_signup: true, box_units: null, payment_text: null, shipping_text: null, pipeline_id: null, stage_id: null,
}
/** Hash qualquer: login de e-mail que não existe leva o mesmo tempo do que existe. */
const SENHA_FALSA = hashPassword(randomBytes(16).toString('hex'))

export interface CadastroB2b {
  kind?: string; company_name?: string; contact_name?: string; email?: string; phone?: string
  doc?: string | null; city?: string | null; state?: string | null
}
export interface PedidoB2b {
  mode?: string; client_key?: string; items?: Array<{ product_id?: string; qty?: number }>
  delivery?: string; note?: string; expected_subtotal?: number
}

/** Erro do banco vira log + mensagem simples: o cliente não vê detalhe interno. */
function ok<T>(r: { data: T; error: { message: string } | null }, fazendo: string): T {
  if (r.error) {
    new Logger('B2b').error(`${fazendo}: ${r.error.message}`)
    throw new BadRequestException(`Não foi possível ${fazendo}. Tente de novo.`)
  }
  return r.data
}
const texto = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

export function cnpjValido(v: string): boolean {
  // aceita também o CNPJ com letras, em vigor desde julho de 2026
  const c = v.toUpperCase().replace(/[^0-9A-Z]/g, '')
  if (!/^[0-9A-Z]{12}\d{2}$/.test(c) || /^(.)\1+$/.test(c)) return false
  const dv = (base: string) => {
    let peso = 2, soma = 0
    for (let i = base.length - 1; i >= 0; i--) { soma += (base.charCodeAt(i) - 48) * peso; peso = peso === 9 ? 2 : peso + 1 }
    const r = soma % 11
    return r < 2 ? 0 : 11 - r
  }
  const d1 = dv(c.slice(0, 12))
  return c.endsWith(`${d1}${dv(c.slice(0, 12) + d1)}`)
}

/** Dados do cadastro, limpos. `parcial` = edição: só mexe no que veio. */
function limparCadastro(b: CadastroB2b, parcial = false): Partial<B2bCustomer> {
  const r: Partial<B2bCustomer> = {}
  const obrigatorio = (k: 'company_name' | 'contact_name' | 'email' | 'phone', nome: string, v: string | null) => {
    if (b[k] === undefined && parcial) return
    if (!v) throw new BadRequestException(`Informe ${nome}.`)
    r[k] = v
  }
  obrigatorio('company_name', 'o nome da empresa', texto(b.company_name, 120))
  obrigatorio('contact_name', 'o seu nome', texto(b.contact_name, 80))
  const email = texto(b.email, 160)?.toLowerCase() ?? null
  obrigatorio('email', 'um e-mail válido', email && EMAIL.test(email) ? email : null)
  const fone = (texto(b.phone, 30) ?? '').replace(/\D/g, '')
  obrigatorio('phone', 'o WhatsApp com DDD', fone.length >= 10 && fone.length <= 13 ? fone : null)
  if (!(parcial && b.kind === undefined)) {
    if (b.kind !== 'farm' && b.kind !== 'revenda') throw new BadRequestException('Escolha farm ou revenda.')
    r.kind = b.kind
  }
  if (b.doc !== undefined) {
    const doc = texto(b.doc, 20)
    if (doc && !cnpjValido(doc)) throw new BadRequestException('CNPJ inválido. Confira os números.')
    r.doc = doc ? doc.toUpperCase().replace(/[^0-9A-Z]/g, '') : null
  }
  if (b.city !== undefined) r.city = texto(b.city, 80)
  if (b.state !== undefined) r.state = texto(b.state, 2)?.toUpperCase() ?? null
  return r
}

function exigirSenha(s: unknown): string {
  if (typeof s !== 'string' || s.length < 8 || s.length > 200) throw new BadRequestException('A senha precisa ter pelo menos 8 caracteres.')
  return s
}

/** O que o próprio cliente pode ver do cadastro dele. */
const clientePublico = (c: B2bCustomer) => ({
  id: c.id, kind: c.kind, status: c.status, company_name: c.company_name, contact_name: c.contact_name,
  email: c.email, phone: c.phone, doc: c.doc, city: c.city, state: c.state,
})
/** O que o painel vê (sem senha nem convite). */
const clientePainel = (c: B2bCustomer) => ({
  ...clientePublico(c), price_table_id: c.price_table_id, extra_discount_pct: Number(c.extra_discount_pct), notes: c.notes,
  has_password: !!c.password_hash, last_login_at: c.last_login_at, created_at: c.created_at,
})
const pedidoPublico = (o: B2bOrder) => ({
  id: o.id, number: o.number, status: o.status, items: o.items, units: o.units, kg: Number(o.kg), subtotal: Number(o.subtotal),
  adjustment: Number(o.adjustment), shipping: Number(o.shipping), total: Number(o.total), has_unpriced: o.has_unpriced,
  delivery: o.delivery, customer_note: o.customer_note, team_note: o.team_note, tracking_code: o.tracking_code, created_at: o.created_at,
})
const tabelaNormal = (t: B2bTable): B2bTable => ({
  ...t, discount_pct: Number(t.discount_pct), min_order_kg: num(t.min_order_kg), min_order_value: num(t.min_order_value),
  tiers: t.tiers ?? [], special_prices: t.special_prices ?? {},
})

@Injectable()
export class B2bService {
  private readonly logger = new Logger(B2bService.name)
  constructor(private readonly bridge: ActiveBridgeClient, private readonly stock: StockService) {}

  // ── Leitura comum ───────────────────────────────────────────────────────

  private async settings(storeId: string): Promise<B2bSettings> {
    const d = ok(await supabaseAdmin.from('b2b_settings').select('*').eq('store_id', storeId).maybeSingle(), 'ler as configurações')
    return { ...PADRAO, ...(d as Partial<B2bSettings> | null) }
  }

  /** Portal tem chave própria: abre mesmo com a vitrine ainda fora do ar. */
  private async lojaAberta(slug: string): Promise<{ store: B2bStore; settings: B2bSettings }> {
    const d = ok(await supabaseAdmin.from('store_config')
      .select('id, organization_id, store_name, store_slug, logo_url, whatsapp_number, status')
      .eq('store_slug', slug).maybeSingle(), 'abrir a loja') as B2bStore | null
    const settings = d ? await this.settings(d.id) : PADRAO
    if (!d || !settings.enabled || d.status === 'suspended') throw new NotFoundException('Esta página de pedidos não está aberta.')
    return { store: d, settings }
  }

  private async tabelas(orgId: string, storeId: string): Promise<B2bTable[]> {
    const d = ok(await supabaseAdmin.from('b2b_price_tables').select('*')
      .eq('organization_id', orgId).eq('store_id', storeId).order('created_at', { ascending: true }), 'ler as tabelas')
    return ((d ?? []) as unknown as B2bTable[]).map(tabelaNormal)
  }

  /** Tabela do cliente; sem tabela própria, a padrão. */
  private async tabelaDo(c: B2bCustomer): Promise<B2bTable> {
    const todas = await this.tabelas(c.organization_id, c.store_id)
    const t = todas.find(x => x.id === c.price_table_id) ?? todas.find(x => x.is_default)
    if (!t) throw new BadRequestException('A tabela de preços ainda não foi configurada.')
    return t
  }

  private async produtos(orgId: string, storeId: string, soVisiveis: boolean): Promise<Array<B2bProduct & { visible: boolean; store_price: number | null }>> {
    let q = supabaseAdmin.from('store_products').select('product_id, visible, price, video_url').eq('organization_id', orgId).eq('store_id', storeId)
    if (soVisiveis) q = q.eq('visible', true)
    const naLoja = ok(await q.limit(1000), 'ler os produtos') as Array<{ product_id: string; visible: boolean; price: number | null; video_url: string | null }>
    if (!naLoja.length) return []
    const ids = naLoja.map(x => x.product_id)
    const partes = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, i * 100 + 100))
    const [reservas, ...lidos] = await Promise.all([
      supabaseAdmin.rpc('b2b_reserved', { p_org: orgId }),
      ...partes.map(p => supabaseAdmin.from('products')
        .select('id, sku, name, price, stock, photo_urls, attributes, weight_kg').eq('organization_id', orgId).in('id', p)),
    ])
    const reservado = new Map((ok(reservas, 'ler o estoque') as Array<{ product_id: string; qty: number }>).map(r => [r.product_id, Number(r.qty)]))
    const cadastro = new Map(lidos.flatMap(r => ok(r, 'ler os produtos') as Array<Record<string, unknown>>).map(p => [p.id as string, p]))
    return naLoja.flatMap(l => {
      const p = cadastro.get(l.product_id)
      if (!p) return []
      const a = (p.attributes ?? {}) as Record<string, unknown>
      const s = (k: string) => (a[k] == null ? '' : String(a[k]))
      const material = s('material') || 'Outros'
      const finish = s('acabamento')
      const gramas = Number(a.peso_liquido_g)
      return [{
        id: l.product_id, sku: (p.sku as string) ?? null, name: p.name as string, material, finish,
        line: [material, finish].filter(Boolean).join(' '), color: s('cor') || (p.name as string), hex: s('cor_hex') || '#71717A',
        image: ((p.photo_urls as string[] | null) ?? [])[0] ?? null, video_url: l.video_url,
        kg: gramas > 0 ? gramas / 1000 : Number(p.weight_kg) || 1,
        available: Math.max(0, Number(p.stock ?? 0) - (reservado.get(l.product_id) ?? 0)),
        base: num(l.price) ?? (Number(p.price) > 0 ? Number(p.price) : null),
        visible: l.visible, store_price: num(l.price),
      }]
    }).sort((x, y) => Number(y.material === 'PLA') - Number(x.material === 'PLA') || x.line.localeCompare(y.line, 'pt-BR') || x.color.localeCompare(y.color, 'pt-BR'))
  }

  // ── Entrada do cliente ──────────────────────────────────────────────────

  async vitrine(slug: string) {
    const { store, settings } = await this.lojaAberta(slug)
    return { store_name: store.store_name, logo_url: store.logo_url, whatsapp_number: store.whatsapp_number, allow_signup: settings.allow_signup }
  }

  private sessao(c: B2bCustomer) {
    return {
      token: signJwt({ sub: c.id, org_id: c.organization_id, email: c.email, aud: 'b2b', store_id: c.store_id, sv: c.session_version }),
      customer: clientePublico(c),
    }
  }

  private async porEmail(storeId: string, email: string): Promise<B2bCustomer | null> {
    return ok(await supabaseAdmin.from('b2b_customers').select('*').eq('store_id', storeId).eq('email', email).maybeSingle(), 'entrar') as B2bCustomer | null
  }

  async cadastrar(slug: string, body: CadastroB2b & { password?: string }) {
    const { store, settings } = await this.lojaAberta(slug)
    if (!settings.allow_signup) throw new ForbiddenException('O cadastro está fechado. Fale com a nossa equipe.')
    const dados = limparCadastro(body)
    if (!dados.doc) throw new BadRequestException('Informe o CNPJ.')
    const senha = exigirSenha(body.password)
    if (await this.porEmail(store.id, dados.email!)) throw new ConflictException('Este e-mail já tem cadastro. Entre com a sua senha.')
    const c = ok(await supabaseAdmin.from('b2b_customers').insert({
      ...dados, store_id: store.id, organization_id: store.organization_id, status: 'pending', password_hash: hashPassword(senha),
    }).select('*').single(), 'criar o cadastro') as B2bCustomer
    void this.avisarActive(c, settings, {
      title: `${c.company_name}: pediu acesso ao portal`, dedup_key: `b2b_customer:${c.id}`,
      message: `${c.contact_name} pediu acesso ao portal de pedidos (${c.kind === 'farm' ? 'farm' : 'revenda'}). CNPJ ${c.doc}. ${[c.city, c.state].filter(Boolean).join('/')}\nAprove em e-Click › Loja › Farms e revendas.`,
    })
    return this.sessao(c)
  }

  async entrar(slug: string, body: { email?: string; password?: string }) {
    const { store } = await this.lojaAberta(slug)
    const c = await this.porEmail(store.id, String(body.email ?? '').trim().toLowerCase())
    const certa = verifyPassword(String(body.password ?? '').slice(0, 200), c?.password_hash ?? SENHA_FALSA)
    if (!c || !c.password_hash || !certa) throw new UnauthorizedException('E-mail ou senha não conferem.')
    if (c.status === 'blocked') throw new ForbiddenException('Seu acesso está pausado. Fale com a nossa equipe.')
    await supabaseAdmin.from('b2b_customers').update({ last_login_at: new Date().toISOString() }).eq('id', c.id)
    return this.sessao(c)
  }

  /** Link de criar senha, mandado pela equipe. Vale uma vez, por 7 dias. */
  async criarSenha(slug: string, body: { invite?: string; password?: string }) {
    const { store } = await this.lojaAberta(slug)
    const senha = exigirSenha(body.password)
    const vencido = new BadRequestException('Este link venceu ou já foi usado. Peça um novo para a nossa equipe.')
    if (typeof body.invite !== 'string' || body.invite.length < 20) throw vencido
    const hash = sha(body.invite)
    const c = ok(await supabaseAdmin.from('b2b_customers').select('*').eq('store_id', store.id).eq('invite_hash', hash).maybeSingle(), 'abrir o link') as B2bCustomer | null
    if (!c?.invite_hash || !timingSafeEqual(Buffer.from(c.invite_hash), Buffer.from(hash)) || Date.parse(c.invite_expires_at ?? '') < Date.now()) throw vencido
    if (c.status === 'blocked') throw new ForbiddenException('Seu acesso está pausado. Fale com a nossa equipe.')
    const novo = ok(await supabaseAdmin.from('b2b_customers').update({
      password_hash: hashPassword(senha), invite_hash: null, invite_expires_at: null,
      session_version: c.session_version + 1, last_login_at: new Date().toISOString(),
    }).eq('id', c.id).eq('invite_hash', hash).select('*').maybeSingle(), 'salvar a senha') as B2bCustomer | null
    if (!novo) throw vencido
    return this.sessao(novo)
  }

  /** Confere o token em toda chamada: bloquear ou trocar a senha derruba a sessão na hora. */
  async clienteDoToken(auth: string | undefined): Promise<{ customer: B2bCustomer; settings: B2bSettings }> {
    const sair = new UnauthorizedException('Sua sessão terminou. Entre de novo.')
    if (!auth?.startsWith('Bearer ')) throw sair
    let t: Record<string, unknown>
    try { t = verifyJwt(auth.slice(7).trim()) as unknown as Record<string, unknown> } catch { throw sair }
    if (t.aud !== 'b2b' || !UUID.test(String(t.sub))) throw sair
    const c = ok(await supabaseAdmin.from('b2b_customers').select('*').eq('id', t.sub as string).maybeSingle(), 'abrir a sua conta') as B2bCustomer | null
    if (!c || c.status === 'blocked' || c.session_version !== t.sv || c.store_id !== t.store_id) throw sair
    const settings = await this.settings(c.store_id)
    if (!settings.enabled) throw new NotFoundException('Esta página de pedidos não está aberta.')
    return { customer: c, settings }
  }

  private exigirAtivo(c: B2bCustomer) {
    if (c.status !== 'active') throw new ForbiddenException('Seu cadastro ainda está em análise.')
  }

  // ── Catálogo e pedido do cliente ────────────────────────────────────────

  async catalogo(auth: string | undefined) {
    const { customer: c, settings } = await this.clienteDoToken(auth)
    if (c.status !== 'active') return { customer: clientePublico(c), products: [], table: null, settings: null }
    const [t, produtos] = await Promise.all([this.tabelaDo(c), this.produtos(c.organization_id, c.store_id, true)])
    return {
      customer: clientePublico(c),
      table: {
        discount_pct: t.discount_pct, extra_discount_pct: Number(c.extra_discount_pct), tiers: t.tiers,
        min_order_kg: t.min_order_kg, min_order_value: t.min_order_value, policy_text: t.policy_text,
      },
      settings: { box_units: settings.box_units, payment_text: settings.payment_text, shipping_text: settings.shipping_text },
      products: produtos.map(({ visible: _v, store_price: _p, ...p }) => ({ ...p, special: num(t.special_prices[p.id]) })),
    }
  }

  async meusPedidos(auth: string | undefined) {
    const { customer: c } = await this.clienteDoToken(auth)
    const d = ok(await supabaseAdmin.from('b2b_orders').select('*').eq('customer_id', c.id).order('created_at', { ascending: false }).limit(100), 'ler os pedidos')
    return ((d ?? []) as unknown as B2bOrder[]).map(pedidoPublico)
  }

  async criarPedido(auth: string | undefined, body: PedidoB2b) {
    const { customer: c, settings } = await this.clienteDoToken(auth)
    this.exigirAtivo(c)
    const fechar = body.mode === 'fechar'
    if (!fechar && body.mode !== 'atendente') throw new BadRequestException('Escolha fechar o pedido ou enviar ao atendente.')
    if (!UUID.test(String(body.client_key))) throw new BadRequestException('Pedido inválido. Atualize a página.')
    const pedidos = new Map<string, number>()
    for (const i of Array.isArray(body.items) ? body.items.slice(0, 500) : []) {
      const qty = Number(i?.qty)
      if (!UUID.test(String(i?.product_id)) || !Number.isInteger(qty) || qty < 1 || qty > 100_000) throw new BadRequestException('Confira as quantidades do pedido.')
      pedidos.set(i.product_id!, (pedidos.get(i.product_id!) ?? 0) + qty)
    }
    if (!pedidos.size) throw new BadRequestException('Escolha pelo menos um filamento.')

    const [t, produtos] = await Promise.all([this.tabelaDo(c), this.produtos(c.organization_id, c.store_id, true)])
    const linhas = [...pedidos].map(([id, qty]) => ({ p: produtos.find(x => x.id === id), qty }))
    if (linhas.some(l => !l.p)) throw new ConflictException('Um dos filamentos saiu do catálogo. Atualize a página.')
    const itens = linhas.map(l => ({ p: l.p!, qty: l.qty }))
    const r = calcular(
      itens.map(({ p, qty }) => ({ qty, kg: p.kg, base: p.base, special: num(t.special_prices[p.id]) })),
      { discount_pct: t.discount_pct, extra_discount_pct: Number(c.extra_discount_pct), tiers: t.tiers },
    )
    if (Math.abs(Number(body.expected_subtotal) - r.subtotal) > 0.01) throw new ConflictException('Os preços mudaram. Atualize a página e confira o novo total.')
    if (fechar) {
      if (r.hasUnpriced) throw new BadRequestException('Há filamento sem preço no pedido. Envie ao atendente.')
      if (t.min_order_kg && r.kg < t.min_order_kg) throw new BadRequestException(`O pedido mínimo é de ${t.min_order_kg} kg.`)
      if (t.min_order_value && r.subtotal < t.min_order_value) throw new BadRequestException(`O pedido mínimo é de R$ ${t.min_order_value.toFixed(2).replace('.', ',')}.`)
    }
    const items: B2bItem[] = itens.map(({ p, qty }, i) => ({
      product_id: p.id, sku: p.sku, name: p.name, color: p.color, hex: p.hex, qty, kg: p.kg, unit_price: r.unit[i],
    }))
    const { data, error } = await supabaseAdmin.rpc('b2b_create_order', { p: {
      store_id: c.store_id, organization_id: c.organization_id, customer_id: c.id, client_key: body.client_key,
      status: fechar ? 'novo' : 'atendente', items, units: r.units, kg: r.kg, subtotal: r.subtotal, has_unpriced: r.hasUnpriced,
      price_table: t.name, discount_pct: r.pct, delivery: texto(body.delivery, 500), customer_note: texto(body.note, 1000),
    } })
    const falta = /SEM_ESTOQUE:(.*)/.exec(error?.message ?? '')?.[1]
    if (falta) throw new ConflictException(`Acabou o estoque de: ${falta}. Diminua a quantidade ou envie ao atendente.`)
    const o = ok({ data: (Array.isArray(data) ? data[0] : data) as B2bOrder, error }, 'gravar o pedido')
    void this.avisarActive(c, settings, {
      title: `Pedido ${o.number}: ${c.company_name}`, dedup_key: `b2b_order:${o.id}`, orderId: o.id,
      message: `${fechar ? 'Pedido fechado no portal' : 'Pedido enviado ao atendente'}: ${o.units} rolos, ${Number(o.kg)} kg, ${Number(o.subtotal).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}${o.has_unpriced ? ' (há itens sem preço)' : ''}\n${items.map(i => `${i.qty}x ${i.name}`).join('\n')}${o.customer_note ? `\nObs.: ${o.customer_note}` : ''}`,
    })
    return pedidoPublico(o)
  }

  /** Vira cartão no funil. Falha aqui nunca derruba o pedido, que já está gravado. */
  private async avisarActive(c: B2bCustomer, s: B2bSettings, m: { title: string; message: string; dedup_key: string; orderId?: string }): Promise<void> {
    if (!s.pipeline_id || !s.stage_id) return
    try {
      const r = await this.bridge.createLead({
        organization_id: c.organization_id, pipeline_id: s.pipeline_id, stage_id: s.stage_id,
        contact: { name: c.contact_name, email: c.email, phone: c.phone },
        title: m.title, message: m.message, tags: [c.kind, 'portal'], dedup_key: m.dedup_key,
      })
      if (m.orderId && r.deal_id) await supabaseAdmin.from('b2b_orders').update({ active_deal_id: r.deal_id }).eq('id', m.orderId)
    } catch (e) {
      this.logger.warn(`Active não recebeu ${m.dedup_key}: ${(e as Error).message}`)
    }
  }

  // ── Painel ──────────────────────────────────────────────────────────────

  private async lojaDoPainel(orgId: string, storeId?: string): Promise<B2bStore> {
    const d = ok(await daLoja(supabaseAdmin.from('store_config')
      .select('id, organization_id, store_name, store_slug, logo_url, whatsapp_number, status').eq('organization_id', orgId), storeId).maybeSingle(), 'abrir a loja')
    if (!d) throw new NotFoundException('Loja não encontrada.')
    return d as unknown as B2bStore
  }

  async painel(orgId: string, storeId?: string) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const [settings, tables, clientes, pedidos, products] = await Promise.all([
      this.settings(store.id), this.tabelas(orgId, store.id),
      supabaseAdmin.from('b2b_customers').select('*').eq('organization_id', orgId).eq('store_id', store.id).order('created_at', { ascending: false }).limit(1000),
      supabaseAdmin.from('b2b_orders').select('*').eq('organization_id', orgId).eq('store_id', store.id).order('created_at', { ascending: false }).limit(300),
      this.produtos(orgId, store.id, false),
    ])
    return {
      store, settings, tables, products,
      customers: (ok(clientes, 'ler os clientes') as unknown as B2bCustomer[]).map(clientePainel),
      orders: (ok(pedidos, 'ler os pedidos') as unknown as B2bOrder[]).map(o => ({
        ...pedidoPublico(o), customer_id: o.customer_id, price_table: o.price_table, discount_pct: Number(o.discount_pct), active_deal_id: o.active_deal_id,
      })),
    }
  }

  async salvarSettings(orgId: string, storeId: string | undefined, b: Partial<B2bSettings>) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const s = { ...(await this.settings(store.id)), ...b }
    if (s.box_units != null && (!Number.isInteger(s.box_units) || s.box_units < 2 || s.box_units > 1000)) throw new BadRequestException('Rolos por caixa: use um número de 2 a 1000.')
    if ([s.pipeline_id, s.stage_id].some(x => x && !UUID.test(x))) throw new BadRequestException('Funil inválido.')
    if (s.enabled && !(await this.tabelas(orgId, store.id)).some(t => t.is_default)) throw new BadRequestException('Crie a tabela padrão antes de abrir o portal.')
    ok(await supabaseAdmin.from('b2b_settings').upsert({
      store_id: store.id, organization_id: orgId, enabled: s.enabled === true, allow_signup: s.allow_signup !== false, box_units: s.box_units,
      payment_text: texto(s.payment_text, 1000), shipping_text: texto(s.shipping_text, 1000),
      pipeline_id: s.pipeline_id || null, stage_id: s.stage_id || null, updated_at: new Date().toISOString(),
    }, { onConflict: 'store_id' }), 'salvar')
    return { ok: true }
  }

  async salvarTabela(orgId: string, storeId: string | undefined, id: string | null, b: Partial<B2bTable>) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const todas = await this.tabelas(orgId, store.id)
    const atual = id ? todas.find(t => t.id === id) : undefined
    if (id && !atual) throw new NotFoundException('Tabela não encontrada.')
    const t = { discount_pct: 0, tiers: [], special_prices: {}, min_order_kg: null, min_order_value: null, policy_text: null, ...atual, ...b }
    const nome = texto(t.name, 60)
    if (!nome) throw new BadRequestException('Dê um nome para a tabela.')
    const pct = (v: unknown, oque: string) => {
      const n = num(v)
      if (n === null || n < 0 || n > 90) throw new BadRequestException(`${oque}: use de 0 a 90%.`)
      return n
    }
    const positivo = (v: unknown, oque: string) => {
      const n = num(v)
      if (n !== null && n <= 0) throw new BadRequestException(`${oque}: use um valor maior que zero, ou deixe vazio.`)
      return n
    }
    const tiers = (Array.isArray(t.tiers) ? t.tiers : []).slice(0, 10)
      .map(f => ({ min_kg: positivo(f?.min_kg, 'Faixa de volume') ?? 0, discount_pct: pct(f?.discount_pct, 'Faixa de volume') }))
      .filter(f => f.min_kg > 0).sort((x, y) => x.min_kg - y.min_kg)
    if (new Set(tiers.map(f => f.min_kg)).size !== tiers.length) throw new BadRequestException('Há duas faixas com o mesmo peso.')
    const especiais = Object.fromEntries(Object.entries(t.special_prices ?? {}).flatMap(([k, v]) => {
      const n = positivo(v, 'Preço especial')
      return UUID.test(k) && n !== null ? [[k, n]] : []
    }))
    const linha = {
      store_id: store.id, organization_id: orgId, name: nome, discount_pct: pct(t.discount_pct, 'Desconto'), tiers, special_prices: especiais,
      min_order_kg: positivo(t.min_order_kg, 'Pedido mínimo'), min_order_value: positivo(t.min_order_value, 'Pedido mínimo'),
      policy_text: texto(t.policy_text, 4000), updated_at: new Date().toISOString(),
    }
    // A primeira vira a padrão; depois disso a padrão só muda em `tornarPadrao`.
    const r = id
      ? await supabaseAdmin.from('b2b_price_tables').update(linha).eq('id', id).eq('organization_id', orgId).select('*').single()
      : await supabaseAdmin.from('b2b_price_tables').insert({ ...linha, is_default: !todas.some(x => x.is_default) }).select('*').single()
    return tabelaNormal(ok(r, 'salvar a tabela') as unknown as B2bTable)
  }

  async apagarTabela(orgId: string, storeId: string | undefined, id: string) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const t = (await this.tabelas(orgId, store.id)).find(x => x.id === id)
    if (!t) throw new NotFoundException('Tabela não encontrada.')
    if (t.is_default) throw new BadRequestException('A tabela padrão não pode ser apagada.')
    const usam = ok(await supabaseAdmin.from('b2b_customers').select('company_name').eq('price_table_id', id).limit(3), 'conferir a tabela') as Array<{ company_name: string }>
    if (usam.length) throw new BadRequestException(`Esta tabela está em uso por ${usam.map(u => u.company_name).join(', ')}. Troque a tabela deles antes.`)
    ok(await supabaseAdmin.from('b2b_price_tables').delete().eq('id', id).eq('organization_id', orgId), 'apagar a tabela')
    return { ok: true }
  }

  async salvarCliente(orgId: string, storeId: string | undefined, id: string | null, b: CadastroB2b & Partial<Pick<B2bCustomer, 'status' | 'price_table_id' | 'extra_discount_pct' | 'notes'>>) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const atual = id
      ? ok(await supabaseAdmin.from('b2b_customers').select('*').eq('id', id).eq('organization_id', orgId).eq('store_id', store.id).maybeSingle(), 'abrir o cliente') as B2bCustomer | null
      : null
    if (id && !atual) throw new NotFoundException('Cliente não encontrado.')
    const linha: Record<string, unknown> = limparCadastro(b, !!id)
    if (b.status !== undefined) {
      if (!['pending', 'active', 'blocked'].includes(b.status)) throw new BadRequestException('Situação inválida.')
      linha.status = b.status
      if (atual && b.status === 'blocked') linha.session_version = atual.session_version + 1
    }
    if (b.price_table_id !== undefined) {
      if (b.price_table_id && !(await this.tabelas(orgId, store.id)).some(t => t.id === b.price_table_id)) throw new BadRequestException('Tabela não encontrada.')
      linha.price_table_id = b.price_table_id || null
    }
    if (b.extra_discount_pct !== undefined) {
      const n = num(b.extra_discount_pct) ?? 0
      if (n < 0 || n > 90) throw new BadRequestException('Desconto do cliente: use de 0 a 90%.')
      linha.extra_discount_pct = n
    }
    if (b.notes !== undefined) linha.notes = texto(b.notes, 2000)
    if (linha.email) {
      const dono = await this.porEmail(store.id, linha.email as string)
      if (dono && dono.id !== id) throw new ConflictException('Já existe um cliente com este e-mail.')
    }
    const r = id
      ? await supabaseAdmin.from('b2b_customers').update({ ...linha, updated_at: new Date().toISOString() }).eq('id', id).eq('organization_id', orgId).select('*').single()
      : await supabaseAdmin.from('b2b_customers').insert({ status: 'active', ...linha, store_id: store.id, organization_id: orgId }).select('*').single()
    return clientePainel(ok(r, 'salvar o cliente') as unknown as B2bCustomer)
  }

  /** Gera o link de criar senha (serve também para "esqueci a senha"). */
  async convite(orgId: string, storeId: string | undefined, id: string) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const invite = randomBytes(32).toString('base64url')
    const c = ok(await supabaseAdmin.from('b2b_customers')
      .update({ invite_hash: sha(invite), invite_expires_at: new Date(Date.now() + CONVITE_MS).toISOString() })
      .eq('id', id).eq('organization_id', orgId).eq('store_id', store.id).select('id').maybeSingle(), 'gerar o link')
    if (!c) throw new NotFoundException('Cliente não encontrado.')
    return { path: `/loja/${store.store_slug}/pedidos#convite=${invite}` }
  }

  async salvarProduto(orgId: string, storeId: string | undefined, productId: string, b: { price?: number | null; video_url?: string | null; visible?: boolean }) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const linha: Record<string, unknown> = { updated_at: new Date().toISOString() }
    if (b.price !== undefined) {
      const n = num(b.price)
      if (n !== null && n <= 0) throw new BadRequestException('O preço deve ser maior que zero.')
      linha.price = n
    }
    if (b.video_url !== undefined) {
      const u = texto(b.video_url, 500)
      if (u && !/^https:\/\/\S+$/i.test(u)) throw new BadRequestException('O link do vídeo precisa começar com https://')
      linha.video_url = u
    }
    if (b.visible !== undefined) linha.visible = b.visible === true
    const d = ok(await supabaseAdmin.from('store_products').update(linha)
      .eq('organization_id', orgId).eq('store_id', store.id).eq('product_id', productId).select('product_id').maybeSingle(), 'salvar o produto')
    if (!d) throw new NotFoundException('Este produto não está nesta loja.')
    return { ok: true }
  }

  async atualizarPedido(orgId: string, storeId: string | undefined, id: string, b: {
    status?: string; adjustment?: number; shipping?: number; team_note?: string | null; tracking_code?: string | null
  }) {
    const store = await this.lojaDoPainel(orgId, storeId)
    const o = ok(await supabaseAdmin.from('b2b_orders').select('*').eq('id', id).eq('organization_id', orgId).eq('store_id', store.id).maybeSingle(), 'abrir o pedido') as B2bOrder | null
    if (!o) throw new NotFoundException('Pedido não encontrado.')
    const linha: Record<string, unknown> = { updated_at: new Date().toISOString() }
    const status = b.status as B2bOrderStatus | undefined
    if (status !== undefined && status !== o.status) {
      if (!STATUS_PEDIDO.includes(status)) throw new BadRequestException('Situação inválida.')
      if (o.status === 'cancelado' || o.status === 'entregue') throw new BadRequestException('Este pedido já foi encerrado.')
      if (o.status === 'enviado' && status !== 'entregue' && status !== 'cancelado') throw new BadRequestException('O pedido já saiu: só pode ir para entregue ou cancelado.')
      if (o.has_unpriced && !['atendente', 'cancelado'].includes(status) && !(num(b.adjustment) ?? Number(o.adjustment))) {
        throw new BadRequestException('Há item sem preço. Informe o acréscimo combinado antes de confirmar.')
      }
      linha.status = status
    }
    if (b.adjustment !== undefined) linha.adjustment = num(b.adjustment) ?? 0
    if (b.shipping !== undefined) linha.shipping = num(b.shipping) ?? 0
    if (Number(linha.shipping ?? 0) < 0 || Number(o.subtotal) + Number(linha.adjustment ?? o.adjustment) + Number(linha.shipping ?? o.shipping) < 0) {
      throw new BadRequestException('O total do pedido não pode ficar negativo.')
    }
    if (b.team_note !== undefined) linha.team_note = texto(b.team_note, 1000)
    if (b.tracking_code !== undefined) linha.tracking_code = texto(b.tracking_code, 60)
    const novo = ok(await supabaseAdmin.from('b2b_orders').update(linha).eq('id', id).eq('status', o.status).select('*').maybeSingle(), 'salvar o pedido') as B2bOrder | null
    if (!novo) throw new ConflictException('Outra pessoa acabou de mudar este pedido. Atualize a página.')
    return { order: pedidoPublico(novo), stock_warning: await this.moverEstoque(o, novo) }
  }

  /** Saiu da casa: baixa o estoque. Cancelado depois de sair: devolve. As duas são idempotentes. */
  private async moverEstoque(antes: B2bOrder, depois: B2bOrder): Promise<string | null> {
    const saiu = ['enviado', 'entregue']
    const baixar = !saiu.includes(antes.status) && saiu.includes(depois.status)
    const devolver = saiu.includes(antes.status) && depois.status === 'cancelado'
    if (!baixar && !devolver) return null
    const falhou: string[] = []
    for (const i of depois.items) {
      const r = await this.stock.applySaleMovement({
        productId: i.product_id, quantity: i.qty, externalOrderId: `b2b:${depois.id}`, status: baixar ? 'shipped' : 'cancelled', channel: 'b2b',
      }).catch(() => 'noop' as const)
      if (r === 'noop') falhou.push(i.name)
    }
    return falhou.length ? `Confira o estoque à mão: ${falhou.join(', ')}.` : null
  }
}
