-- Mais de uma loja por organização.
--
-- A loja que já existe vira a PRINCIPAL e segue igual: vitrine por
-- products.storefront_visible, cashback, cupons, blog, kits etc.
-- As demais (secundárias) têm vitrine própria em store_products, com preço
-- opcional por loja (NULL = preço do produto).
--
-- Aditiva e compatível com o código anterior: enquanto só existir a principal,
-- nada muda. A 2ª loja só deve ser criada DEPOIS do deploy do backend.

ALTER TABLE public.store_config
  ADD COLUMN IF NOT EXISTS is_primary boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS show_out_of_stock boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.store_config.is_primary IS
  'Loja principal da organização (1 por org). As demais usam store_products.';
COMMENT ON COLUMN public.store_config.show_out_of_stock IS
  'Loja secundária: mostra na vitrine também o produto sem estoque.';

-- Troca "1 loja por org" por "1 loja PRINCIPAL por org".
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_config_principal
  ON public.store_config (organization_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS idx_store_config_org ON public.store_config (organization_id);
ALTER TABLE public.store_config DROP CONSTRAINT IF EXISTS store_config_organization_id_key;

CREATE TABLE IF NOT EXISTS public.store_products (
  store_id        uuid NOT NULL REFERENCES public.store_config(id) ON DELETE CASCADE,
  product_id      uuid NOT NULL REFERENCES public.products(id)     ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  visible         boolean NOT NULL DEFAULT true,
  price           numeric(12,2) CHECK (price IS NULL OR price > 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_store_products_org     ON public.store_products (organization_id, store_id);
CREATE INDEX IF NOT EXISTS idx_store_products_product ON public.store_products (product_id);

ALTER TABLE public.store_products ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS store_products_select ON public.store_products;
CREATE POLICY store_products_select ON public.store_products FOR SELECT TO authenticated
USING (organization_id IN (SELECT organization_id FROM public.organization_members WHERE user_id = auth.uid()));

-- Escrita só pelo backend (confere se loja e produto são da mesma org).
GRANT ALL    ON TABLE public.store_products TO service_role;
GRANT SELECT ON TABLE public.store_products TO authenticated;

COMMENT ON TABLE public.store_products IS
  'Vitrine das lojas secundárias. A principal usa products.storefront_visible.';

-- Histórico do visual por loja (NULL = principal, inclusive o histórico antigo).
ALTER TABLE public.store_design_versions
  ADD COLUMN IF NOT EXISTS store_id uuid REFERENCES public.store_config(id) ON DELETE CASCADE;
