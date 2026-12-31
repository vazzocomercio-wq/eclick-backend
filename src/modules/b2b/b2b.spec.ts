jest.mock('../../common/supabase', () => ({ supabaseAdmin: {} }))
import { calcular, descontoTotal, precoUnitario } from './b2b.precos'
import { cnpjValido } from './b2b.service'

const cond = { discount_pct: 5, extra_discount_pct: 2, tiers: [{ min_kg: 50, discount_pct: 3 }, { min_kg: 200, discount_pct: 6 }] }

describe('preço do portal de revenda', () => {
  it('soma tabela, cliente e a maior faixa alcançada', () => {
    expect([49.99, 50, 199, 200].map(kg => descontoTotal(cond, kg))).toEqual([7, 10, 10, 13])
    expect(descontoTotal({ discount_pct: 80, extra_discount_pct: 50, tiers: [] }, 1)).toBe(90)
  })
  it('preço especial é final e item sem preço não vira zero', () => {
    expect(precoUnitario({ base: 100, special: 70 }, 50)).toBe(70)
    expect(precoUnitario({ base: null, special: null }, 5)).toBeNull()
    expect(precoUnitario({ base: 59.9, special: null }, 7)).toBe(55.71)
  })
  it('o total bate com unitário × quantidade', () => {
    const r = calcular([{ qty: 30, kg: 1, base: 59.9, special: null }, { qty: 20, kg: 1, base: 100, special: 80 }, { qty: 1, kg: 1, base: null, special: null }], cond)
    expect(r).toEqual({ kg: 51, pct: 10, unit: [53.91, 80, null], units: 51, subtotal: 3217.3, hasUnpriced: true })
  })
})
it('CNPJ: numérico, com letras e inválidos', () => {
  expect(['11.222.333/0001-81', '12.ABC.345/01DE-35'].map(cnpjValido)).toEqual([true, true])
  expect(['11.222.333/0001-80', '00000000000000', '123', ''].map(cnpjValido)).toEqual([false, false, false, false])
})
