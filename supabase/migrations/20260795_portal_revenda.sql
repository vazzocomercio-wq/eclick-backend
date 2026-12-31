-- Portal de pedidos para farms e revendedores (por loja).
-- Só o backend lê e grava: preço de atacado e senha não podem vazar pelo navegador.
-- Aditiva: nada do que existe muda.

CREATE TABLE IF NOT EXISTS public.b2b_settings (
  store_id        uuid PRIMARY KEY REFERENCES public.store_config(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT false,
  allow_signup    boolean NOT NULL DEFAULT true,
  box_units       int CHECK (box_units BETWEEN 2 AND 1000),
  payment_text    text,
  shipping_text   text,
  pipeline_id     uuid,   -- funil no Active: cada pedido vira um cartão
  stage_id        uuid,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.b2b_price_tables (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES public.store_config(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name            text NOT NULL,
  is_default      boolean NOT NULL DEFAULT false,
  discount_pct    numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct <= 90),
  tiers           jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{ min_kg, discount_pct }]
  special_prices  jsonb NOT NULL DEFAULT '{}'::jsonb,   -- { product_id: preço final }
  min_order_kg    numeric(10,2) CHECK (min_order_kg > 0),
  min_order_value numeric(12,2) CHECK (min_order_value > 0),
  policy_text     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_b2b_tabela_padrao ON public.b2b_price_tables (store_id) WHERE is_default;
CREATE INDEX IF NOT EXISTS idx_b2b_tabelas_loja ON public.b2b_price_tables (organization_id, store_id);

CREATE TABLE IF NOT EXISTS public.b2b_customers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id           uuid NOT NULL REFERENCES public.store_config(id) ON DELETE CASCADE,
  organization_id    uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('farm','revenda')),
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','blocked')),
  company_name       text NOT NULL,
  contact_name       text NOT NULL,
  email              text NOT NULL,
  phone              text NOT NULL,
  doc                text,
  city               text,
  state              text,
  price_table_id     uuid REFERENCES public.b2b_price_tables(id) ON DELETE SET NULL,  -- NULL = tabela padrão
  extra_discount_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (extra_discount_pct >= 0 AND extra_discount_pct <= 90),
  notes              text,      -- interno, nunca vai para o cliente
  password_hash      text,
  invite_hash        text,      -- sha256 do link de criar senha
  invite_expires_at  timestamptz,
  session_version    int NOT NULL DEFAULT 1,
  last_login_at      timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_b2b_cliente_email ON public.b2b_customers (store_id, lower(email));
CREATE INDEX IF NOT EXISTS idx_b2b_clientes_loja ON public.b2b_customers (organization_id, store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.b2b_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  store_id        uuid NOT NULL REFERENCES public.store_config(id),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  customer_id     uuid NOT NULL REFERENCES public.b2b_customers(id),
  number          int  NOT NULL,
  client_key      uuid NOT NULL,   -- clique duplo não vira dois pedidos
  status          text NOT NULL CHECK (status IN ('atendente','novo','confirmado','pago','enviado','entregue','cancelado')),
  items           jsonb NOT NULL,  -- foto do pedido: [{ product_id, sku, name, color, hex, qty, kg, unit_price }]
  units           int NOT NULL CHECK (units > 0),
  kg              numeric(10,2) NOT NULL,
  subtotal        numeric(12,2) NOT NULL,
  adjustment      numeric(12,2) NOT NULL DEFAULT 0,   -- desconto (negativo) ou acréscimo dado pela equipe
  shipping        numeric(12,2) NOT NULL DEFAULT 0 CHECK (shipping >= 0),
  total           numeric(12,2) GENERATED ALWAYS AS (subtotal + adjustment + shipping) STORED,
  has_unpriced    boolean NOT NULL DEFAULT false,     -- há item sem preço: total é parcial
  price_table     text NOT NULL,
  discount_pct    numeric(5,2) NOT NULL DEFAULT 0,
  delivery        text,
  customer_note   text,
  team_note       text,            -- recado da equipe, o cliente vê
  tracking_code   text,
  active_deal_id  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (store_id, number),
  UNIQUE (customer_id, client_key),
  CHECK (subtotal + adjustment + shipping >= 0)
);
CREATE INDEX IF NOT EXISTS idx_b2b_pedidos_loja    ON public.b2b_orders (organization_id, store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_b2b_pedidos_cliente ON public.b2b_orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_b2b_pedidos_reserva ON public.b2b_orders (organization_id) WHERE status IN ('novo','confirmado','pago');

ALTER TABLE public.store_products ADD COLUMN IF NOT EXISTS video_url text;
COMMENT ON COLUMN public.store_products.video_url IS 'Vídeo do filamento imprimindo (portal de revenda).';

-- Unidades já prometidas em pedidos fechados que ainda não saíram.
CREATE OR REPLACE FUNCTION public.b2b_reserved(p_org uuid)
RETURNS TABLE (product_id uuid, qty bigint) LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT (i->>'product_id')::uuid, sum((i->>'qty')::int)
  FROM b2b_orders o CROSS JOIN LATERAL jsonb_array_elements(o.items) i
  WHERE o.organization_id = p_org AND o.status IN ('novo','confirmado','pago')
  GROUP BY 1
$$;

-- Grava o pedido. A trava por empresa impede dois clientes levarem o mesmo rolo.
CREATE OR REPLACE FUNCTION public.b2b_create_order(p jsonb)
RETURNS public.b2b_orders LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  v_org uuid := (p->>'organization_id')::uuid;
  v_order b2b_orders;
  v_falta text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('b2b:' || v_org::text, 0));

  SELECT * INTO v_order FROM b2b_orders
   WHERE customer_id = (p->>'customer_id')::uuid AND client_key = (p->>'client_key')::uuid;
  IF FOUND THEN RETURN v_order; END IF;

  IF p->>'status' = 'novo' THEN
    SELECT string_agg(i->>'name', ', ') INTO v_falta
    FROM jsonb_array_elements(p->'items') i
    LEFT JOIN products pr ON pr.id = (i->>'product_id')::uuid AND pr.organization_id = v_org
    LEFT JOIN b2b_reserved(v_org) r ON r.product_id = (i->>'product_id')::uuid
    WHERE COALESCE(pr.stock, 0) - COALESCE(r.qty, 0) < (i->>'qty')::int;
    IF v_falta IS NOT NULL THEN RAISE EXCEPTION 'SEM_ESTOQUE:%', v_falta; END IF;
  END IF;

  INSERT INTO b2b_orders (store_id, organization_id, customer_id, number, client_key, status, items, units, kg,
                          subtotal, has_unpriced, price_table, discount_pct, delivery, customer_note)
  SELECT (p->>'store_id')::uuid, v_org, (p->>'customer_id')::uuid,
         1 + COALESCE((SELECT max(number) FROM b2b_orders WHERE store_id = (p->>'store_id')::uuid), 1000),
         (p->>'client_key')::uuid, p->>'status', p->'items', (p->>'units')::int, (p->>'kg')::numeric,
         (p->>'subtotal')::numeric, (p->>'has_unpriced')::boolean, p->>'price_table', (p->>'discount_pct')::numeric,
         p->>'delivery', p->>'customer_note'
  RETURNING * INTO v_order;
  RETURN v_order;
END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['b2b_settings','b2b_price_tables','b2b_customers','b2b_orders'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.b2b_reserved(uuid), public.b2b_create_order(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.b2b_reserved(uuid), public.b2b_create_order(jsonb) TO service_role;
