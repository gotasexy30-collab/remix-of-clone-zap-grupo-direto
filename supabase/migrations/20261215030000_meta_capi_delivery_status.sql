-- Campos adicionais, sem alterar pagamentos existentes nem o valor das vendas.
-- Somente novas compras serão colocadas na fila da CAPI.
ALTER TABLE public.purchases
  ADD COLUMN IF NOT EXISTS meta_capi_enqueued_at timestamptz,
  ADD COLUMN IF NOT EXISTS meta_capi_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS meta_capi_next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS meta_capi_attempts integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS purchases_meta_capi_pending_idx
  ON public.purchases (meta_capi_next_attempt_at, created_at)
  WHERE meta_capi_enqueued_at IS NOT NULL AND meta_capi_sent_at IS NULL;

COMMENT ON COLUMN public.purchases.meta_capi_enqueued_at IS 'Compra confirmada pendente de transmissão CAPI; compras antigas permanecem NULL.';
COMMENT ON COLUMN public.purchases.meta_capi_sent_at IS 'Meta confirmou o recebimento do evento Purchase.';
COMMENT ON COLUMN public.purchases.meta_capi_next_attempt_at IS 'Próxima tentativa elegível, com intervalo para evitar duplicações.';
