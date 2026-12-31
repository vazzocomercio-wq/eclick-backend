const loja: { atual: Record<string, unknown> | null } = { atual: null }
jest.mock('../../common/supabase', () => {
  const q: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'eq']) q[m] = () => q
  q.maybeSingle = async () => ({ data: loja.atual, error: null })
  return { supabaseAdmin: q }
})

import { orgSemVendaConsumidor, sanitizarConsumerSales, semPreco, vendaConsumidorDesligada } from './venda-consumidor'
import { paraPublico } from './store-config.service'
import { PaymentsService } from '../payments/payments.service'

describe('venda ao consumidor', () => {
  it('fica ligada quando a loja nunca mexeu na chave', () => {
    expect(vendaConsumidorDesligada({})).toBe(false)
    expect(vendaConsumidorDesligada({ consumer_sales: null })).toBe(false)
    expect(vendaConsumidorDesligada({ consumer_sales: { enabled: true } })).toBe(false)
  })

  it('desliga só quando enabled = false', async () => {
    loja.atual = { consumer_sales: { enabled: false } }
    expect(await orgSemVendaConsumidor('org')).toBe(true)
  })

  it('recusa link que não é http(s)', () => {
    expect(sanitizarConsumerSales({ enabled: false, reseller_url: 'javascript:alert(1)' })).toEqual(
      { enabled: false, reseller_name: null, reseller_url: null })
    expect(sanitizarConsumerSales({ enabled: false, reseller_name: ' Loja ', reseller_url: 'https://loja.test' })).toEqual(
      { enabled: false, reseller_name: 'Loja', reseller_url: 'https://loja.test' })
  })

  it('tira todo preço do produto', () => {
    expect(semPreco({ id: '1', name: 'x', price: 10, sale_price: 9, effective_price: 9, wholesale_levels: [1] }))
      .toEqual({ id: '1', name: 'x' })
  })

  const checkout = () => {
    const svc = Object.create(PaymentsService.prototype)
    svc.revalidateItems = async () => []
    return svc.checkout({ slug: 'l', items: [{ productId: 'a', qty: 1 }], customer: { name: 'a', email: 'a@a.test' }, gateway: 'mercadopago' })
  }
  it('o checkout recusa compra com a chave desligada', async () => {
    loja.atual = { organization_id: 'org', consumer_sales: { enabled: false } }
    await expect(checkout()).rejects.toThrow('farms e revendedores')
  })
  it('o checkout segue normal com a chave ligada', async () => {
    loja.atual = { organization_id: 'org' }
    await expect(checkout()).rejects.toThrow('Nenhum dos itens')
  })
})

describe('produto público', () => {
  it('não expõe custo, fornecedor nem proforma', () => {
    expect(paraPublico({
      id: '1', price: 10, cost_price: 5, my_price: 6, tax_on_freight: true, supplier_raw_data: {}, last_purchase_cost: 4,
      attributes: { material: 'PLA', proforma: 'X', referencia_interna: 'Y' },
    })).toEqual({ id: '1', price: 10, attributes: { material: 'PLA' } })
  })

  it('esconde só a embalagem neutra da ficha', () => {
    expect(paraPublico({ attributes: { cor: 'Preto', embalagem: 'neutra' } })).toEqual({ attributes: { cor: 'Preto' } })
    expect(paraPublico({ attributes: { embalagem: 'Caixa' } })).toEqual({ attributes: { embalagem: 'Caixa' } })
  })

  it('tira do texto livre a frase com proforma e mantém o resto', () => {
    expect(paraPublico({
      description: 'Filamento PETG, cor Preto. Diametro 1,75 mm, rolo de 1000 g liquidos com carretel. Importado - proforma ABC123. Embalagem neutra (sem caixa e etiqueta).',
      bullets: ['Rolo de 1 kg', 'Proforma ABC123'],
    })).toEqual({
      description: 'Filamento PETG, cor Preto. Diametro 1,75 mm, rolo de 1000 g liquidos com carretel.',
      bullets: ['Rolo de 1 kg'],
    })
  })
})
