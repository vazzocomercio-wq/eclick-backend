-- Venda ao consumidor final: chave liga/desliga por loja.
--
-- Loja que atende só farms/revendedores deixa a vitrine no ar SEM preço e sem
-- compra, apontando o consumidor pro revendedor oficial. Formato:
--   { "enabled": false, "reseller_name": "...", "reseller_url": "https://..." }
--
-- Aditiva: NULL = ligada (comportamento atual de todas as lojas).
-- ADD COLUMN herda os grants da tabela existente.

ALTER TABLE store_config
  ADD COLUMN IF NOT EXISTS consumer_sales jsonb;

COMMENT ON COLUMN store_config.consumer_sales IS
  'Venda ao consumidor final {enabled, reseller_name, reseller_url}. NULL = ligada.';
