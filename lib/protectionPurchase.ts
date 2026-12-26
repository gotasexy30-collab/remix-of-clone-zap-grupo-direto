import { deliverMetaPurchase } from './metaPurchase.js';

const APPROVED = new Set(['approved','paid','completed','confirmed','success','pago','confirmado','concluido']);
const normalize = (status: unknown) => String(status || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
const config = () => ({
  url: process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '',
  key: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
});
function headers(key: string) { return { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }; }
function paymentTime(transaction: any) {
  const now = Date.now();
  for (const value of [transaction?.approved_at, transaction?.approvedAt, transaction?.paid_at, transaction?.paidAt, transaction?.confirmed_at, transaction?.confirmedAt, transaction?.date_approved, transaction?.payment_date, transaction?.updated_at]) {
    if (value == null || value === '') continue;
    const number = Number(value);
    const time = Number.isFinite(number) && number > 0 ? (number > 1e12 ? number : number * 1000) : Date.parse(String(value));
    if (Number.isFinite(time) && time > 0 && time <= now + 300_000) return new Date(time).toISOString();
  }
  return new Date(now).toISOString();
}

// Exclusivamente uma transação obtida da API autenticada da NexusPag.
// Nunca recebe o valor/status do navegador nem o corpo não verificado do webhook.
export async function enqueueProtectionPurchase(transaction: any): Promise<boolean> {
  const { url, key } = config();
  if (!url || !key) throw new Error('Banco da proteção indisponível');
  const meta = transaction?.metadata;
  const paymentId = String(transaction?.id ?? transaction?.uuid ?? transaction?.transaction_id ?? transaction?.txid ?? '');
  const parentId = String(meta?.parent_payment_id || '');
  const sessionId = String(meta?.session_id || '');
  const amount = Number(transaction?.amount ?? transaction?.transaction_amount ?? transaction?.value);
  if (!APPROVED.has(normalize(transaction?.status)) || Math.round(amount * 100) !== 790 ||
      meta?.offer_type !== 'group_protection' || !paymentId || !parentId || !sessionId ||
      paymentId === parentId || [paymentId, parentId, sessionId].some(value => value.length > 200)) return false;
  const parent = await fetch(url + '/rest/v1/purchases?mp_payment_id=eq.' + encodeURIComponent(parentId) +
    '&select=status,amount,session_id&limit=1', { headers: headers(key), cache: 'no-store' });
  if (!parent.ok) throw new Error('Falha ao consultar compra principal');
  const original = (await parent.json())?.[0];
  if (!original || original.status !== 'approved' || Math.round(Number(original.amount) * 100) !== 1990 ||
      (original.session_id && original.session_id !== sessionId)) return false;
  const now = new Date().toISOString();
  const response = await fetch(url + '/rest/v1/protection_purchases?on_conflict=mp_payment_id', {
    method: 'POST', headers: { ...headers(key), Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify({ mp_payment_id: paymentId, parent_payment_id: parentId, amount: 7.9, session_id: sessionId,
      status: 'approved', approved_at: paymentTime(transaction), meta_capi_enqueued_at: now, meta_capi_next_attempt_at: now }),
  });
  if (!response.ok) throw new Error('Falha ao registrar fila da proteção: ' + response.status);
  return true;
}
export async function sendProtectionPurchase(transaction: any): Promise<boolean> {
  if (!await enqueueProtectionPurchase(transaction)) return false;
  const paymentId = String(transaction?.id ?? transaction?.uuid ?? transaction?.transaction_id ?? transaction?.txid ?? '');
  await deliverMetaPurchase(paymentId, 'protection_purchases');
  return true;
}
