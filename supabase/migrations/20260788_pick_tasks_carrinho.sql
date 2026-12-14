-- Separação em 2 passos (dono, 14/12): lista impressa → separa no carrinho →
-- CONFIRMA na tela quais itens já estão no carrinho → só então o pedido vai pra
-- bipagem/nota/etiqueta. Aditivo: só colunas novas, nada existente muda.
ALTER TABLE public.pick_tasks
  ADD COLUMN IF NOT EXISTS staged_at timestamptz,
  ADD COLUMN IF NOT EXISTS staged_by uuid;

CREATE INDEX IF NOT EXISTS idx_pick_tasks_org_staged
  ON public.pick_tasks (organization_id, staged_at)
  WHERE status IN ('pending', 'in_progress');
