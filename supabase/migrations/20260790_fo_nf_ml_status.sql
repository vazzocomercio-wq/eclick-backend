-- Situação da NF-e do ML por pedido de separação. Preenchida quando a bipagem
-- pede a nota e pela rotina que confere as notas "em processamento" (instabilidade
-- ML/SEFAZ): autorizada sem etiqueta = aviso "etiqueta pronta para imprimir".
ALTER TABLE public.fulfillment_orders
  ADD COLUMN IF NOT EXISTS nf_ml_status     text,
  ADD COLUMN IF NOT EXISTS nf_ml_numero     text,
  ADD COLUMN IF NOT EXISTS nf_ml_erro       text,
  ADD COLUMN IF NOT EXISTS nf_ml_checked_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_fo_nf_ml_pendente
  ON public.fulfillment_orders (organization_id, status)
  WHERE nf_ml_status IS NOT NULL;

NOTIFY pgrst, 'reload schema';
