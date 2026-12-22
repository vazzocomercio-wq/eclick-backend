-- CÓDIGO DO OPERADOR (dono, 22/12): identifica na etiqueta de envio quem fez a
-- operação (impresso na vertical, na margem lateral). Opcional: sem código, a
-- etiqueta sai sem ele. Único por CD, sem diferenciar maiúsculas.
ALTER TABLE public.warehouse_operators ADD COLUMN IF NOT EXISTS operator_code text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_warehouse_operators_code
  ON public.warehouse_operators (warehouse_id, upper(operator_code)) WHERE operator_code IS NOT NULL;
NOTIFY pgrst, 'reload schema';
