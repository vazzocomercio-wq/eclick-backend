-- SAÍDA / EXPEDIÇÃO (dono, 14/12): último passo — bipa a etiqueta de cada pacote,
-- confere a quantidade e confirma a saída do lote. Cada confirmação vira um
-- ROMANEIO (quem, quando, destino, quantos pacotes, quais pedidos). Aditivo.
CREATE TABLE IF NOT EXISTS public.fulfillment_dispatches (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  warehouse_id     uuid,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  destino          text,
  notes            text,
  packages         integer NOT NULL DEFAULT 0,
  expected         integer NOT NULL DEFAULT 0,
  fo_ids           uuid[] NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_fulfillment_dispatches_org_created
  ON public.fulfillment_dispatches (organization_id, created_at DESC);

ALTER TABLE public.fulfillment_dispatches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fulfillment_dispatches_org_all ON public.fulfillment_dispatches;
CREATE POLICY fulfillment_dispatches_org_all ON public.fulfillment_dispatches
  FOR ALL TO authenticated
  USING (organization_id IN (SELECT get_user_org_ids()))
  WITH CHECK (organization_id IN (SELECT get_user_org_ids()));

GRANT ALL ON TABLE public.fulfillment_dispatches TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fulfillment_dispatches TO authenticated;
