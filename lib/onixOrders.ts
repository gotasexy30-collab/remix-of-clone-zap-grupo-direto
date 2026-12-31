import { randomUUID } from 'node:crypto';
import { assertOnixConfigured, createOnixPix, getOnixMode, isOnixPaymentId, OnixError, verifyOnixPaidEvent, verifyOnixToken, queryOnixTransaction, ONIX_AMOUNTS } from './onixPayments.js';
import type { OnixOffer, OnixStored } from './onixPayments.js';

type Row = {
  identifier: string; payment_id: string | null; session_id: string; offer: OnixOffer;
  parent_payment_id: string; token_hash: string | null; status: string; amount: number;
  pix_code: string | null; expires_at: string | null; approved_at: string | null; next_reconcile_at: string; meta: Record<string,string>;
};
const SELECT = 'identifier,payment_id,session_id,offer,parent_payment_id,token_hash,status,amount,pix_code,expires_at,approved_at,next_reconcile_at,meta';
const config = () => ({
  url: process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '',
  key: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
});
function dbConfig() {
  const { url, key } = config();
  if (!url || !key) throw new OnixError('ONIX_DATABASE_NOT_CONFIGURED', 503);
  return { url, key, headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' } };
}
async function db(path: string, init: RequestInit = {}) {
  const { url, headers } = dbConfig();
  const response = await fetch(url + '/rest/v1/' + path, {
    ...init, headers: { ...headers, ...(init.headers || {}) }, cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  return response;
}
function validSession(session: unknown): session is string {
  return typeof session === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(session);
}
const eq = (value: string) => encodeURIComponent(value);
async function find(query: string, columns = SELECT): Promise<Row | null> {
  const r = await db('onix_orders?' + query + '&select=' + columns + '&limit=1');
  if (!r.ok) throw new OnixError('ONIX_DATABASE_READ_FAILED', 503);
  return (await r.json())?.[0] || null;
}
export function sanitizeOnixMeta(req: any, meta: any): Record<string, string> {
  const result: Record<string, string> = {};
  for (const k of ['fbp', 'fbc']) if (typeof meta?.[k] === 'string' && /^fb\.\d\.\d+\.[A-Za-z0-9_-]+$/.test(meta[k]) && meta[k].length <= 512) result[k] = meta[k];
  const ip = String(req.headers?.['x-forwarded-for'] || req.headers?.['x-real-ip'] || '').split(',')[0].trim();
  if (ip) result.client_ip_address = ip.slice(0,80);
  const ua = String(req.headers?.['user-agent'] || '');
  if (ua) result.user_agent = ua.slice(0,2048);
  const source = String(meta?.event_source_url || req.headers?.referer || '');
  try {
    const u = new URL(source);
    if (u.protocol === 'https:' || u.protocol === 'http:') result.event_source_url = (u.origin + u.pathname).slice(0,2048);
  } catch { /* no invented source */ }
  // Do not copy client email/name/document/phone from payload or generic Onix client fields.
  return result;
}
export async function authorizeOnixTest(req: any): Promise<boolean> {
  if (!['test','live'].includes(getOnixMode())) return false;
  const token = String(req.headers?.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return false;
  const { url, key } = dbConfig();
  const response = await fetch(url + '/auth/v1/user', { headers: { apikey: key, Authorization: 'Bearer ' + token }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
  if (!response.ok) return false;
  const user = await response.json().catch(() => null);
  return String(user?.email || '').toLowerCase() === 'admin@meusistema.com';
}
export async function getOnixOrder(paymentId: string): Promise<Row | null> {
  if (!isOnixPaymentId(paymentId)) return null;
  return find('payment_id=eq.' + eq(paymentId));
}
export async function approvedOnixMain(paymentId: string, session: string): Promise<boolean> {
  if (!isOnixPaymentId(paymentId) || !validSession(session)) return false;
  const row = await find('payment_id=eq.' + eq(paymentId),'offer,session_id,status,amount');
  return Boolean(row && row.offer === 'main' && row.session_id === session && row.status === 'approved' && Number(row.amount) === 19.9);
}
export async function getOnixStatus(paymentId: string, session: string, offer: OnixOffer, parent = '', manual = false) {
  if (!validSession(session) || !isOnixPaymentId(paymentId)) throw new OnixError('ONIX_INVALID_SESSION',400);
  const order = await find('payment_id=eq.' + eq(paymentId), 'identifier,payment_id,session_id,offer,parent_payment_id,status,amount,next_reconcile_at' + (manual ? ',token_hash' : ''));
  if (!order || order.session_id !== session || order.offer !== offer || order.parent_payment_id !== parent) throw new OnixError('ONIX_ORDER_NOT_FOUND',404);
  if (offer === 'group_protection' && order.status === 'approved' && !await approvedOnixMain(parent, session)) throw new OnixError('ONIX_PARENT_NOT_APPROVED',403);
  // A manual support check after five minutes may reconcile a missed webhook.
  // The private DB claim is atomic, so repeated clicks/concurrent requests cannot poll Onix.
  if (manual && order.status === 'pending' && Date.parse(order.next_reconcile_at) <= Date.now()) {
    const now = new Date().toISOString();
    const claimed = await db('onix_orders?identifier=eq.' + eq(order.identifier) + '&status=eq.pending&next_reconcile_at=lte.' + eq(now), {
      method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify({next_reconcile_at:new Date(Date.now()+5*60_000).toISOString()}),
    });
    if (!claimed.ok) throw new OnixError('ONIX_DATABASE_WRITE_FAILED',503);
    if ((await claimed.json()).length === 1) {
      try {
        const tx = await queryOnixTransaction(order.identifier);
        if ('onix_' + tx.id === order.payment_id && tx.status === 'COMPLETED' && tx.paymentMethod === 'PIX' && tx.currency === 'BRL' &&
            Math.round(Number(tx.amount)*100) === Math.round(Number(order.amount)*100) &&
            Math.round(Number(tx.chargeAmount)*100) === Math.round(Number(order.amount)*100) &&
            typeof tx.payedAt === 'string' && Number.isFinite(Date.parse(tx.payedAt))) {
          const approval = await db('rpc/onix_approve_order',{method:'POST',body:JSON.stringify({p_identifier:order.identifier,p_payment_id:order.payment_id,p_token_hash:order.token_hash,p_approved_at:tx.payedAt})});
          if (approval.ok && await approval.json() === true) return {status:'approved',reconciled:true};
        }
      } catch { console.warn('[Onix] Reconciliação pontual indisponível'); }
    }
  }
  return { status: order.status === 'approved' ? 'approved' : order.status === 'pending' ? 'pending' : order.status, reconciled:false };
}
async function publicPix(order: Row) {
  if (!order.payment_id || !order.pix_code) throw new OnixError('ONIX_CREATION_IN_PROGRESS',409);
  if (order.status === 'pending' && order.expires_at && Date.parse(order.expires_at) <= Date.now()) throw new OnixError('ONIX_PIX_EXPIRED',409);
  const {default: QRCode} = await import('qrcode');
  return {
    id: order.payment_id, qr_code: order.pix_code, qr_code_base64: await QRCode.toDataURL(order.pix_code, { width: 280, margin: 2 }),
    status: order.status === 'approved' ? 'approved' : 'pending', amount: Number(order.amount),
  };
}
/** New orders only. Caller verifies admin test or live mode. No automatic cross-gateway fallback. */
export async function createStoredOnixPix(offer: OnixOffer, session: string, parent: string, meta: Record<string,string>) {
  if (getOnixMode() === 'disabled') throw new OnixError('ONIX_DISABLED',503);
  if (!validSession(session) || !Object.prototype.hasOwnProperty.call(ONIX_AMOUNTS,offer) || (offer === 'main' && parent)) throw new OnixError('ONIX_INVALID_SESSION',400);
  if (offer === 'group_protection' && !await approvedOnixMain(parent,session)) throw new OnixError('ONIX_PARENT_NOT_APPROVED',403);
  assertOnixConfigured();
  // Unique partial index prevents duplicate in-flight orders even across concurrent serverless requests.
  const identifier = 'gz-' + randomUUID();
  const insert = await db('onix_orders', {
    method: 'POST', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ identifier, offer, session_id: session, parent_payment_id: parent, amount: ONIX_AMOUNTS[offer], meta, status: 'creating' }),
  });
  if (insert.status === 409) {
    const existing = await find('session_id=eq.' + eq(session) + '&offer=eq.' + offer + '&parent_payment_id=eq.' + eq(parent) + '&status=in.(creating,pending,approved,uncertain)');
    if (!existing) throw new OnixError('ONIX_CREATION_IN_PROGRESS',409);
    return publicPix(existing);
  }
  if (!insert.ok) throw new OnixError('ONIX_DATABASE_WRITE_FAILED',503);
  let pix;
  try {
    pix = await createOnixPix({ identifier, offer, sessionId:session, ...(parent ? { parentPaymentId: parent } : {}) });
  } catch (error) {
    // Known documented rejection/rate limit may be retried with a new intent; ambiguous outcome remains reserved.
    // A rejected response is never interpreted as an approved payment.
    const known = error instanceof OnixError && ['ONIX_REQUEST_REJECTED','ONIX_RATE_LIMITED'].includes(error.code);
    await db('onix_orders?identifier=eq.' + eq(identifier) + '&status=eq.creating', { method: 'PATCH', body: JSON.stringify({ status: known ? 'failed' : 'uncertain' }) }).catch(() => {});
    throw error;
  }
  const saved = await db('onix_orders?identifier=eq.' + eq(identifier) + '&status=eq.creating', {
    method: 'PATCH', headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ payment_id: pix.paymentId, pix_code: pix.code, token_hash: pix.tokenHash, expires_at: pix.expiresAt || null, status: 'pending' }),
  });
  const rows = saved.ok ? await saved.json() : [];
  if (rows.length !== 1) throw new OnixError('ONIX_CREATION_UNCERTAIN',503);
  return publicPix(rows[0]);
}
export async function processOnixWebhook(payload: any): Promise<{ paymentId: string; offer: OnixOffer; paid: boolean }> {
  const id = payload?.transaction?.identifier;
  if (typeof id !== 'string' || !/^gz-[A-Za-z0-9_-]{1,100}$/.test(id)) throw new OnixError('INVALID_ID',400);
  // A fast webhook may precede the creation response. Return 503 and let Onix redeliver.
  const row = await find('identifier=eq.' + eq(id));
  if (!row || !row.payment_id || !row.token_hash) throw new OnixError('ONIX_ORDER_NOT_READY',503);
  const stored: OnixStored = { identifier: row.identifier, offer: row.offer, sessionId: row.session_id, parentPaymentId: row.parent_payment_id || undefined, paymentId: row.payment_id, tokenHash: row.token_hash };
  const paid = verifyOnixPaidEvent(payload, stored);
  if (!paid) {
    // Authenticated reversals prevent later delivery. No new Purchase is emitted.
    verifyOnixToken(payload, stored);
    const tx = payload?.transaction;
    if ('onix_' + tx?.id !== row.payment_id || tx?.identifier !== row.identifier) throw new OnixError('WEBHOOK_ORDER_MISMATCH',409);
    const event = payload.event;
    if (['TRANSACTION_CANCELED','TRANSACTION_REFUNDED','TRANSACTION_CHARGED_BACK'].includes(event)) {
      const r = await db('rpc/onix_reverse_order', { method: 'POST', body: JSON.stringify({ p_identifier: row.identifier, p_payment_id: row.payment_id, p_token_hash: row.token_hash, p_event: event }) });
      if (!r.ok) throw new OnixError('ONIX_DATABASE_WRITE_FAILED',503);
    }
    return { paymentId: row.payment_id, offer: row.offer, paid: false };
  }
  const response = await db('rpc/onix_approve_order', {
    method:'POST', body: JSON.stringify({ p_identifier: row.identifier, p_payment_id: paid.paymentId, p_token_hash: row.token_hash, p_approved_at: paid.approvedAt }),
  });
  if (!response.ok) throw new OnixError('ONIX_DATABASE_WRITE_FAILED',503);
  // RPC returns true for already-approved replay too, without re-enqueuing.
  const accepted = await response.json();
  if (accepted !== true && row.status === 'pending') throw new OnixError('ONIX_APPROVAL_NOT_RECORDED',503);
  return { paymentId: row.payment_id, offer: row.offer, paid: accepted === true };
}
/** Trusted private row, never the public purchases table or provider placeholders. */
export async function onixVerifiedTransaction(paymentId: string) {
  const row = await getOnixOrder(paymentId);
  if (!row || row.status !== 'approved' || !row.approved_at) return null;
  return {
    id: row.payment_id, status:'approved', amount: Number(row.amount), paid_at:row.approved_at,
    metadata: { offer_type: row.offer, session_id:row.session_id, parent_payment_id:row.parent_payment_id, meta:row.meta || {} },
  };
}
export function onixErrorResponse(error: unknown, res: any, adminDiagnostic = false) {
  const code = error instanceof OnixError ? error.code : 'ONIX_INTERNAL_ERROR';
  const status = error instanceof OnixError ? error.status : 503;
  // No gateway response body, transaction token or customer information in logs.
  console.warn('[Onix]', code);
  const message = code === 'ONIX_PIX_EXPIRED' ? 'Este PIX expirou. Contate o suporte para gerar outro com segurança.'
    : code === 'ONIX_CREATION_IN_PROGRESS' || code === 'ONIX_CREATION_UNCERTAIN' || code === 'ONIX_REQUEST_UNCERTAIN' ? 'Pagamento em processamento. Aguarde a confirmação antes de tentar novamente.'
    : code === 'ONIX_DISABLED' ? 'Onix não está habilitada.'
    : code === 'ONIX_ORDER_NOT_FOUND' ? 'PIX não localizado nesta sessão.'
    : 'Não foi possível processar o PIX da Onix.';
  const diagnostic = error instanceof OnixError ? error.diagnostic : undefined;
  return res.status(status).json({ error: adminDiagnostic && diagnostic ? message + ' (' + diagnostic + ')' : message, code });
}
