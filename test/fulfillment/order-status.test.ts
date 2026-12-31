// npx tsx --test test/fulfillment/order-status.test.ts
import assert from 'node:assert/strict'
import test from 'node:test'
process.env.SUPABASE_URL ??= 'http://127.0.0.1:9'
process.env.SUPABASE_SECRET_KEY ??= 'x'
process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'x'

const load = () => import('../../src/modules/fulfillment/order-status.service')

test('até sair do CD vale a separação; depois vale o transporte', async () => {
  const { resolveStage } = await load()
  assert.equal(resolveStage('received', 'ready_to_ship', 'paid'), 'received')
  assert.equal(resolveStage('picking', 'ready_to_ship', 'paid'), 'picking')
  assert.equal(resolveStage('packing', null, 'paid'), 'packing')
  assert.equal(resolveStage('packed', 'ready_to_ship', 'paid'), 'ready')
  assert.equal(resolveStage('shipped', 'ready_to_ship', 'paid'), 'ready')
  assert.equal(resolveStage('shipped', 'shipped', 'paid'), 'shipped')
  assert.equal(resolveStage('shipped', 'delivered', 'paid'), 'delivered')
  assert.equal(resolveStage('received', 'shipped', 'paid'), 'shipped')
  assert.equal(resolveStage('shipped', 'not_delivered', 'paid'), 'delivery_failed')
  assert.equal(resolveStage('blocked', null, 'paid'), 'checking')
  assert.equal(resolveStage('received', null, 'cancelled'), 'cancelled')
  assert.equal(resolveStage(null, null, 'paid'), 'received')
  assert.equal(resolveStage(null, 'pending', 'awaiting_payment'), 'awaiting_payment')
})
test('telefone: ignora 55 e o nono dígito; vazio nunca confere', async () => {
  const { samePhone } = await load()
  assert.equal(samePhone('5571999990000', '(71) 99999-0000'), true)
  assert.equal(samePhone('557199990000', '71999990000'), true)
  assert.equal(samePhone('5511999990000', '71999990000'), false)
  assert.equal(samePhone('', ''), false)
  assert.equal(samePhone(null, '71999990000'), false)
})
