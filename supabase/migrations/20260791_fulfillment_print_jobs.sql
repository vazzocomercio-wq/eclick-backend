-- FILA DE IMPRESSÃO REMOTA (dono, 15/12): a bipagem é feita no CELULAR, mas a
-- etiquetadora está ligada no COMPUTADOR (QZ Tray). O celular enfileira a
-- etiqueta; o computador marcado como "estação de impressão" pega e imprime.
CREATE TABLE IF NOT EXISTS public.fulfillment_print_jobs (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id       uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  fulfillment_order_id  uuid,
  reference             text,
  storage_path          text NOT NULL,
  tracking_code         text,
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','printing','done','error')),
  error                 text,
  printer               text,
  created_by            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  claimed_at            timestamptz,
  printed_at            timestamptz
);
CREATE INDEX IF NOT EXISTS idx_fulfillment_print_jobs_org_status
  ON public.fulfillment_print_jobs (organization_id, status, created_at);

ALTER TABLE public.fulfillment_print_jobs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS fulfillment_print_jobs_org_all ON public.fulfillment_print_jobs;
CREATE POLICY fulfillment_print_jobs_org_all ON public.fulfillment_print_jobs
  FOR ALL TO authenticated
  USING (organization_id IN (SELECT get_user_org_ids()))
  WITH CHECK (organization_id IN (SELECT get_user_org_ids()));

GRANT ALL ON TABLE public.fulfillment_print_jobs TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fulfillment_print_jobs TO authenticated;

NOTIFY pgrst, 'reload schema';
