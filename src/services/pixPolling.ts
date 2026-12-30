/**
 * Intervalos graduais para consultar o status de um PIX.
 * O primeiro minuto prioriza a confirmação rápida; depois reduz chamadas.
 */
export function getPixPollingDelay(elapsedMs: number, paymentId?: string): number {
  if (paymentId?.startsWith('onix_')) {
    if (elapsedMs < 60_000) return 6_000;
    if (elapsedMs < 180_000) return 12_000;
    return 20_000;
  }
  if (elapsedMs < 60_000) return 3_000;
  if (elapsedMs < 180_000) return 6_000;
  return 10_000;
}
