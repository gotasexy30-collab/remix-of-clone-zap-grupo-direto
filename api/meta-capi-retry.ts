import { retryPendingMetaPurchases } from '../lib/metaPurchase.js';

/** Executado pela Vercel Cron. Sem CRON_SECRET configurado, o endpoint não opera. */
export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Método não permitido' });
  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'Rotina não configurada' });
  if (req.headers?.authorization !== 'Bearer ' + secret) {
    return res.status(401).json({ error: 'Não autorizado' });
  }
  try {
    const result = await retryPendingMetaPurchases(20);
    return res.status(200).json({ ok: true, ...result });
  } catch (error) {
    console.error('[Meta CAPI Retry] Não foi possível executar a fila:', error instanceof Error ? error.message : 'erro');
    return res.status(500).json({ error: 'Falha ao processar fila de eventos' });
  }
}
