/** Banco falso: responde por tabela e anota cada filtro usado. */
type Q = { table: string; ops: string[] }
const db: { log: Q[]; resp: (q: Q) => unknown } = { log: [], resp: () => null }
jest.mock('../../common/supabase', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      const q: Q = { table, ops: [] }
      db.log.push(q)
      const p: unknown = new Proxy({}, {
        get: (_t, m: string) => m === 'then'
          ? (ok: (v: unknown) => unknown) => Promise.resolve({ data: db.resp(q), error: null, count: 0 }).then(ok)
          : (...a: unknown[]) => { q.ops.push(`${m}(${a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(',')})`); return p },
      })
      return p
    },
  },
}))

import { StoreConfigService, lojaSecundaria } from './store-config.service'
import { PaymentsService } from '../payments/payments.service'

const PRINCIPAL = { id: 'l1', organization_id: 'org', store_slug: 'casa', status: 'active', is_primary: true }
const SEGUNDA = { id: 'l2', organization_id: 'org', store_slug: 'filamento', status: 'active', is_primary: false, show_out_of_stock: false }
const cfg = (x: unknown) => x as Parameters<typeof lojaSecundaria>[0]
const svc = new StoreConfigService()
const ops = (table: string) => db.log.filter(q => q.table === table).map(q => q.ops.join(' '))
beforeEach(() => { db.log = []; db.resp = () => null })

describe('vitrine por loja', () => {
  it('principal continua usando storefront_visible e estoque', async () => {
    db.resp = () => [{ id: 'p', price: 10 }]
    expect(await svc.listPublicProducts('org', {}, lojaSecundaria(cfg(PRINCIPAL)))).toMatchObject([{ id: 'p', price: 10 }])
    const [q] = ops('products')
    expect(q).toContain('eq(organization_id,org)')
    expect(q).toContain('eq(storefront_visible,true) gt(stock,0)')
    expect(q).not.toContain('store_products')
  })

  it('secundária só mostra o que está nela, com o preço dela', async () => {
    db.resp = () => [{ id: 'p', price: 10, sale_price: 8, store_products: [{ price: 7 }] }, { id: 'q', price: 5, store_products: [{ price: null }] }]
    const r = await svc.listPublicProducts('org', {}, lojaSecundaria(cfg(SEGUNDA)))
    expect(r[0]).toMatchObject({ price: 7, effective_price: 7, on_sale: false })
    expect(r[1]).toMatchObject({ price: 5 })
    expect(r[0]).not.toHaveProperty('store_products')
    const [q] = ops('products')
    expect(q).toContain('eq(organization_id,org)')
    expect(q).toContain('eq(store_products.store_id,l2) eq(store_products.visible,true) gt(stock,0)')
    expect(q).not.toContain('eq(storefront_visible')
  })

  it('secundária pode mostrar produto sem estoque', async () => {
    db.resp = () => []
    await svc.listPublicProducts('org', {}, lojaSecundaria(cfg({ ...SEGUNDA, show_out_of_stock: true })))
    expect(ops('products')[0]).not.toContain('gt(stock')
  })
})

describe('painel', () => {
  it('sem loja escolhida mexe só na principal', async () => {
    db.resp = () => PRINCIPAL
    await svc.update('org', { store_name: 'X' })
    expect(ops('store_config')[0]).toContain('eq(organization_id,org) eq(is_primary,true)')
  })
  it('com loja escolhida mexe só nela, sempre dentro da empresa', async () => {
    db.resp = () => SEGUNDA
    await svc.update('org', { store_name: 'X' }, 'l2')
    expect(ops('store_config')[0]).toContain('eq(organization_id,org) eq(id,l2)')
  })
  it('recusa produto de outra empresa', async () => {
    db.resp = q => q.table === 'store_config' ? SEGUNDA : [{ id: 'a' }]
    await expect(svc.setStoreProducts('org', 'l2', [{ product_id: 'a' }, { product_id: 'alheio' }])).rejects.toThrow('não é desta empresa')
    expect(ops('store_products')).toHaveLength(0)
  })
  it('mudar o preço não reexibe um produto oculto', async () => {
    db.resp = q => q.table === 'store_config' ? SEGUNDA : q.table === 'products' ? [{ id: 'a' }] : [{ product_id: 'a', visible: false, price: 3 }]
    await svc.setStoreProducts('org', 'l2', [{ product_id: 'a', price: 9 }])
    expect(ops('store_products')[1]).toMatch(/"visible":false,"price":9/)
  })
})

describe('checkout', () => {
  const pay = Object.create(PaymentsService.prototype)
  const itens = [{ productId: 'p', name: 'x', price: 1, qty: 2 }]
  const prod = { id: 'p', name: 'Rolo', price: 10, stock: 5, storefront_visible: true }
  beforeEach(() => { pay.bonus = { evaluateCart: jest.fn(async () => []) }; pay.logger = { warn() {} } })

  it('secundária: produto só da principal não pode ser comprado', async () => {
    db.resp = q => q.table === 'products' ? [prod] : []
    expect(await pay.revalidateItems({ orgId: 'org', storeId: 'l2', principal: false }, itens)).toEqual([])
  })
  it('secundária: cobra o preço dela e não aplica brinde da principal', async () => {
    db.resp = q => q.table === 'products' ? [{ ...prod, storefront_visible: false }] : [{ product_id: 'p', price: 7 }]
    expect(await pay.revalidateItems({ orgId: 'org', storeId: 'l2', principal: false }, itens)).toMatchObject([{ price: 7, qty: 2 }])
    expect(pay.bonus.evaluateCart).not.toHaveBeenCalled()
  })
  it('principal: igual a antes', async () => {
    db.resp = () => [prod]
    expect(await pay.revalidateItems({ orgId: 'org', storeId: 'l1', principal: true }, itens)).toMatchObject([{ price: 10, qty: 2 }])
    expect(pay.bonus.evaluateCart).toHaveBeenCalled()
    expect(ops('store_products')).toHaveLength(0)
  })
})
