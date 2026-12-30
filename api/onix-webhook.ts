import { processOnixWebhook, onixErrorResponse } from '../lib/onixOrders.js';
import { deliverMetaPurchase } from '../lib/metaPurchase.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control','no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const event = await processOnixWebhook(body);
    if (event.paid) {
      // Atomic database approval already happened. The existing CAPI queue retries failures.
      try { await deliverMetaPurchase(event.paymentId, event.offer === 'main' ? 'purchases' : 'protection_purchases'); }
      catch { console.warn('[Onix] CAPI pendente'); }
    }
    return res.status(200).json({ ok:true });
  } catch (error) { return onixErrorResponse(error,res); }
}
