import { isOnixPaymentId } from './onixPayments.js';
import { onixVerifiedTransaction } from './onixOrders.js';
/** Envio seguro e recuperável de Purchase à Meta.
 * A única fonte de verdade da venda é public.purchases.
 * Nenhuma resposta deste módulo decide se o cliente pode receber o produto.
 */
const META_GRAPH_VERSION = 'v25.0';
const APPROVED = new Set(['paid', 'approved', 'completed', 'confirmed', 'success', 'pago', 'confirmado', 'concluido']);

type PurchaseTable = 'purchases' | 'protection_purchases';
type Purchase = {
  id: string; mp_payment_id: string; amount: number; status: string;
  approved_at: string | null; session_id: string | null; meta_capi_enqueued_at: string | null;
  meta_capi_sent_at: string | null; meta_capi_next_attempt_at: string | null;
  meta_capi_attempts: number;
  parent_payment_id?: string;
};
const config = () => ({
  url: process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '',
  key: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  gateway: process.env.NEXUSPAG_API_KEY || '',
});
const dbHeaders = (key: string) => ({
  apikey: key, Authorization: 'Bearer ' + key,
  'Content-Type': 'application/json',
});
const endpoint = (url: string, table: string, query = '') =>
  url + '/rest/v1/' + table + (query ? '?' + query : '');

async function dbRead<T>(url: string, key: string, path: string): Promise<T> {
  const r = await fetch(url + '/rest/v1/' + path, { headers: dbHeaders(key), cache: 'no-store' });
  if (!r.ok) throw new Error('Falha de leitura do banco na CAPI: ' + r.status);
  return r.json() as Promise<T>;
}
async function patchPurchase(id: string, fields: Record<string, unknown>, key: string, url: string, extra = '', table: PurchaseTable = 'purchases'): Promise<Purchase[]> {
  const query = 'id=eq.' + encodeURIComponent(id) + extra;
  const r = await fetch(endpoint(url, table, query), {
    method: 'PATCH',
    headers: { ...dbHeaders(key), Prefer: 'return=representation' },
    body: JSON.stringify(fields),
    cache: 'no-store',
  });
  if (!r.ok) throw new Error('Falha de gravação do estado CAPI: ' + r.status);
  return r.json() as Promise<Purchase[]>;
}
function transactionTime(value: string | null): number {
  const parsed = value ? Math.floor(Date.parse(value) / 1000) : NaN;
  return Number.isFinite(parsed) ? parsed : Math.floor(Date.now() / 1000);
}
function getSafeMeta(transaction: any): Record<string, any> {
  const asObject = (value: unknown): Record<string, any> => {
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  };
  const wrapper = asObject(transaction?.metadata);
  // Alguns retornos possuem chaves diretamente em metadata e outros em meta.
  return { ...wrapper, ...asObject(wrapper.meta) };
}
/** Somente uma requisição pode reivindicar cada Purchase a cada intervalo. */
async function claimPurchase(purchase: Purchase, key: string, url: string, table: PurchaseTable): Promise<boolean> {
  const now = Date.now();
  if (!purchase.meta_capi_enqueued_at || purchase.meta_capi_sent_at ||
      (purchase.meta_capi_next_attempt_at && Date.parse(purchase.meta_capi_next_attempt_at) > now)) return false;
  const attempts = Number(purchase.meta_capi_attempts || 0);
  const delaySeconds = Math.min(60 * 60, 90 * Math.pow(2, Math.min(attempts, 6)));
  const updated = await patchPurchase(purchase.id, {
    meta_capi_attempts: attempts + 1,
    meta_capi_next_attempt_at: new Date(now + delaySeconds * 1000).toISOString(),
  }, key, url,
    '&meta_capi_sent_at=is.null&meta_capi_enqueued_at=not.is.null' +
    '&meta_capi_attempts=eq.' + attempts +
    (purchase.meta_capi_next_attempt_at
      ? '&meta_capi_next_attempt_at=lte.' + encodeURIComponent(new Date(now).toISOString())
      : '&meta_capi_next_attempt_at=is.null'), table);
  return updated.length === 1;
}
async function readSetting(url: string, key: string, name: string): Promise<string> {
  const rows = await dbRead<{ value: string }[]>(url, key,
    'app_settings?key=eq.' + encodeURIComponent(name) + '&select=value&limit=1');
  return String(rows[0]?.value || '').trim();
}
/** Best effort: Meta pode estar indisponível, mas não interfere no pagamento. */
export async function deliverMetaPurchase(paymentId: string, table: PurchaseTable = 'purchases'): Promise<boolean> {
  const { url, key, gateway } = config();
  if (!url || !key || (!isOnixPaymentId(paymentId) && !gateway)) {
    console.error('[Meta Purchase] Credenciais do servidor ausentes');
    return false;
  }
  try {
    const rows = await dbRead<Purchase[]>(url, key,
      table + '?mp_payment_id=eq.' + encodeURIComponent(paymentId) +
      '&select=id,mp_payment_id,amount,status,approved_at,session_id,meta_capi_enqueued_at,meta_capi_sent_at,meta_capi_next_attempt_at,meta_capi_attempts' + (table === 'protection_purchases' ? ',parent_payment_id' : '') + '&limit=1');
    const purchase = rows[0];
    if (!purchase || purchase.status !== 'approved' || !purchase.meta_capi_enqueued_at || purchase.meta_capi_sent_at) return false;
    const eventTime = transactionTime(purchase.approved_at);
    const ageSeconds = Math.floor(Date.now() / 1000) - eventTime;
    // Meta não aceita eventos com idade superior a sete dias.
    if (ageSeconds > 6 * 24 * 3600 || ageSeconds < -300) return false;
    if (!await claimPurchase(purchase, key, url, table)) return false;

    let transaction: any;
    if (isOnixPaymentId(paymentId)) {
      // Strict webhook + private DB row; never poll Onix or reuse its generic client fields.
      transaction = await onixVerifiedTransaction(paymentId);
      if (!transaction || transaction.metadata?.session_id !== purchase.session_id ||
          Date.parse(transaction.paid_at) !== Date.parse(purchase.approved_at || '')) {
        throw new Error('PIX Onix não corresponde ao registro confirmado');
      }
    } else {
      const verified = await fetch('https://nexuspag.com/api/pix/' + encodeURIComponent(paymentId), {
        headers: { 'x-api-key': gateway },
      });
      if (!verified.ok) throw new Error('Falha ao reconfirmar PIX: ' + verified.status);
      const json = await verified.json();
      transaction = json?.transaction ?? json?.data?.transaction ?? json?.data ?? json;
    }
    const status = String(transaction?.status || '').toLowerCase().trim();
    const actualId = String(transaction?.id ?? transaction?.uuid ?? transaction?.transaction_id ?? transaction?.txid ?? '');
    const paidAmount = Number(transaction?.amount ?? transaction?.transaction_amount ?? transaction?.value);
    const meta = getSafeMeta(transaction);
    const externalId = String(transaction?.external_id ?? transaction?.externalId ?? '');
    if (!APPROVED.has(status) || actualId !== paymentId ||
        Math.round(paidAmount * 100) !== Math.round(Number(purchase.amount) * 100) ||
        (table === 'purchases'
          ? (Math.round(paidAmount * 100) !== 1990 ||
             meta?.offer_type === 'group_protection' || meta?.offer_type === 'sorteio_cota' ||
             externalId.startsWith('protecao-') || externalId.startsWith('sorteio-'))
          : (Math.round(paidAmount * 100) !== 790 ||
             transaction?.metadata?.offer_type !== 'group_protection' ||
             String(transaction?.metadata?.parent_payment_id || '') !== purchase.parent_payment_id ||
             String(transaction?.metadata?.session_id || '') !== purchase.session_id))) {
      throw new Error('PIX não corresponde à compra confirmada');
    }

    const pixelId = await readSetting(url, key, 'meta_pixel_id');
    const token = process.env.META_CAPI_TOKEN || await readSetting(url, key, 'meta_capi_token');
    if (!/^\d{10,25}$/.test(pixelId) || !token) throw new Error('Pixel ou token ausente no servidor');
    const userData: Record<string, string> = {};
    for (const k of ['fbp', 'fbc'] as const) {
      if (typeof meta?.[k] === 'string' && meta[k]) userData[k] = meta[k].slice(0, 512);
    }
    if (meta?.client_ip_address || meta?.ip_address)
      userData.client_ip_address = String(meta.client_ip_address || meta.ip_address).slice(0, 80);
    if (meta?.user_agent || meta?.client_user_agent)
      userData.client_user_agent = String(meta.user_agent || meta.client_user_agent).slice(0, 2048);
    // Se o gateway não devolver os metadados do navegador, recuperar somente
    // dados já registrados para a mesma sessão, sem inventar IP ou identidade.
    if (purchase.session_id && /^[A-Za-z0-9_-]{1,200}$/.test(purchase.session_id)) {
      const session = encodeURIComponent(purchase.session_id);
      const before = encodeURIComponent(new Date(eventTime * 1000 + 999).toISOString());
      if (!userData.client_user_agent) {
        try {
          const visits = await dbRead<Array<{ user_agent: string }>>(url, key,
            'page_visits?select=user_agent&session_id=eq.' + session + '&visited_at=lte.' + before + '&order=visited_at.desc&limit=1');
          if (visits[0]?.user_agent) userData.client_user_agent = visits[0].user_agent.slice(0, 2048);
        } catch { /* não interfere na venda */ }
      }
      if (!userData.fbc) {
        try {
          const rows = await dbRead<Array<{ fbclid: string; captured_at: string }>>(url, key,
            'landing_attributions?select=fbclid,captured_at&session_id=eq.' + session + '&fbclid=not.is.null&captured_at=lte.' + before + '&order=captured_at.desc&limit=1');
          const row = rows[0];
          const captured = Date.parse(row?.captured_at || '');
          if (row && /^[A-Za-z0-9_-]{1,400}$/.test(row.fbclid) && Number.isFinite(captured) &&
              captured <= eventTime * 1000 + 999 && eventTime * 1000 - captured < 90 * 24 * 3600 * 1000)
            userData.fbc = 'fb.1.' + captured + '.' + row.fbclid;
        } catch { /* não interfere na venda */ }
      }
    }
    const response = await fetch('https://graph.facebook.com/' + META_GRAPH_VERSION + '/' + encodeURIComponent(pixelId) + '/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: [{
          event_name: 'Purchase', event_id: 'np_' + paymentId,
          event_time: eventTime, action_source: 'website',
          event_source_url: String(meta?.event_source_url || ''),
          user_data: userData,
          custom_data: { value: Number(purchase.amount), currency: 'BRL', ...(table === 'protection_purchases' ? { content_name: 'Proteção do Grupo', content_ids: ['group_protection'] } : {}) },
        }],
        access_token: token,
      }),
    });
    const responseBody = await response.json().catch(() => ({}));
    if (!response.ok || responseBody?.error || !(Number(responseBody?.events_received) >= 1))
      throw new Error('Meta não aceitou o evento: HTTP ' + response.status);
    await patchPurchase(purchase.id, { meta_capi_sent_at: new Date().toISOString() }, key, url, '&meta_capi_sent_at=is.null', table);
    console.info('[Meta Purchase] Evento confirmado', { payment_tail: paymentId.slice(-5), has_event_id: true, user_data_keys: Object.keys(userData) });
    return true;
  } catch (error) {
    // Nunca loga token, cookies, IP ou payload do cliente.
    console.error('[Meta Purchase] Envio pendente para nova tentativa', {
      payment_tail: paymentId.slice(-5),
      reason: error instanceof Error ? error.message.slice(0, 130) : 'erro desconhecido',
    });
    return false;
  }
}
export async function retryPendingMetaPurchases(limit = 15, table: PurchaseTable = 'purchases'): Promise<{ inspected: number; sent: number }> {
  const { url, key } = config();
  if (!url || !key) throw new Error('Banco não configurado');
  const now = new Date().toISOString();
  const rows = await dbRead<Array<{mp_payment_id: string}>>(url, key,
    table + '?select=mp_payment_id&status=eq.approved&meta_capi_sent_at=is.null' +
    '&meta_capi_enqueued_at=not.is.null&meta_capi_next_attempt_at=lte.' + encodeURIComponent(now) +
    '&order=meta_capi_next_attempt_at.asc&limit=' + Math.min(30, Math.max(1, limit)));
  let sent = 0;
  // Baixa concorrência, sem alongar demais a execução do Cron gratuito.
  for (const row of rows) if (await deliverMetaPurchase(row.mp_payment_id, table)) sent++;
  return { inspected: rows.length, sent };
}
