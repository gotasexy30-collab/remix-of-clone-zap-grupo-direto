import { getOnixMode, isOnixPaymentId, OnixError, assertOnixTransactionPermission } from '../lib/onixPayments.js';
import { authorizeOnixTest, createStoredOnixPix, getOnixStatus, sanitizeOnixMeta, onixErrorResponse } from '../lib/onixOrders.js';
import { deliverMetaPurchase } from '../lib/metaPurchase.js';
// v25.0 permanece suportada até julho de 2028; usar versão fixada evita mudanças inesperadas.
const META_GRAPH_VERSION = 'v25.0';
const APPROVED_STATUSES = new Set(['paid', 'approved', 'completed', 'confirmed', 'success', 'pago', 'confirmado', 'concluido']);

function normalizeStatus(value: unknown): string {
  return String(value || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
}

function getTransactionEventTime(transaction: any): number {
  const now = Math.floor(Date.now() / 1000);
  const candidates = [
    transaction?.approved_at,
    transaction?.approvedAt,
    transaction?.paid_at,
    transaction?.paidAt,
    transaction?.date_approved,
    transaction?.dateApproved,
    transaction?.confirmed_at,
    transaction?.confirmedAt,
    transaction?.payment_date,
    transaction?.paymentDate,
    transaction?.updated_at,
    transaction?.updatedAt,
  ];

  for (const value of candidates) {
    if (value === null || value === undefined || value === '') continue;
    let seconds = 0;

    if (typeof value === 'number' && Number.isFinite(value)) {
      seconds = value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
    } else {
      const raw = String(value).trim();
      const numeric = Number(raw);
      if (raw && Number.isFinite(numeric) && numeric > 0) {
        seconds = numeric > 1e12 ? Math.floor(numeric / 1000) : Math.floor(numeric);
      } else {
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed)) seconds = Math.floor(parsed / 1000);
      }
    }

    // Meta aceita eventos recentes; rejeitamos timestamps futuros ou claramente inválidos.
    if (seconds > 0 && seconds <= now + 300 && seconds >= now - (7 * 24 * 60 * 60)) {
      return seconds;
    }
  }

  return now;
}

function getClientIp(req: any): string {
  const candidates = [
    req.headers?.['x-forwarded-for'],
    req.headers?.['x-real-ip'],
    req.headers?.['cf-connecting-ip'],
    req.headers?.['true-client-ip'],
  ];

  for (const value of candidates) {
    if (!value) continue;
    let ip = String(value).split(',')[0].trim();
    ip = ip.replace(/^for=/i, '').replace(/^"|"$/g, '');
    if (/^\[.*\]:\d+$/.test(ip)) ip = ip.replace(/^\[(.*)\]:\d+$/, '$1');
    else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, '');
    if (ip) return ip;
  }

  return '';
}

function getSupabaseConfig() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const publicKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { url, publicKey, serviceKey };
}

function databaseHeaders(key: string): Record<string, string> {
  return key.startsWith('sb_publishable_') ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}

async function getMetaPixelId(): Promise<string> {
  const { url, publicKey, serviceKey } = getSupabaseConfig();
  const key = serviceKey || publicKey;
  if (!url || !key) return '';
  const response = await fetch(`${url}/rest/v1/app_settings?key=eq.meta_pixel_id&select=value&limit=1`, { headers: databaseHeaders(key) });
  if (!response.ok) return '';
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) ? String(rows[0]?.value || '') : '';
}

async function getMetaCapiToken(): Promise<string> {
  const environmentToken = process.env.META_CAPI_TOKEN || '';
  if (environmentToken) return environmentToken;
  const { url, serviceKey } = getSupabaseConfig();
  if (!url || !serviceKey) return '';
  const response = await fetch(`${url}/rest/v1/app_settings?key=eq.meta_capi_token&select=value&limit=1`, { headers: databaseHeaders(serviceKey) });
  if (!response.ok) return '';
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) ? String(rows[0]?.value || '') : '';
}

async function recordApprovedPurchase({ paymentId, amount, sessionId, approvedAt }: { paymentId: string; amount: number; sessionId: string; approvedAt?: number }): Promise<boolean> {
  const { url, publicKey, serviceKey } = getSupabaseConfig();
  const databaseKey = serviceKey || publicKey;
  if (!url || !databaseKey) return false;
  const lookup = await fetch(`${url}/rest/v1/purchases?mp_payment_id=eq.${encodeURIComponent(paymentId)}&select=id&limit=1`, { headers: databaseHeaders(databaseKey) });
  if (!lookup.ok) return false;
  const existing = await lookup.json().catch(() => []);
  if (Array.isArray(existing) && existing.length > 0) return false;
  const response = await fetch(`${url}/rest/v1/purchases`, {
    method: 'POST',
    headers: { ...databaseHeaders(databaseKey), 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ mp_payment_id: paymentId, amount: Math.max(0, Math.min(Number(amount) || 0, 10000)), session_id: sessionId.slice(0, 200), status: 'approved', approved_at: new Date((approvedAt || Math.floor(Date.now() / 1000)) * 1000).toISOString(), meta_capi_enqueued_at: new Date().toISOString(), meta_capi_next_attempt_at: new Date().toISOString() }),
  });
  if (!response.ok) return false;
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, x-api-key');
  if (req.method === 'OPTIONS') return res.status(200).end();
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    const amount = body?.amount || 19.90;
    const onixStatus = body?.action === 'check_status' && isOnixPaymentId(body?.id);
    // Explicit, authenticated admin test; regular visitors continue on Nexus unless mode=live.
    const onixTest = body?.gateway_test === 'onix' && body?.action !== 'check_status';
    const onixLive = getOnixMode() === 'live' && body?.action !== 'check_status' && (Boolean(body?.metadata?.session_id) || Number(amount) === 19.90);
    if (onixStatus || onixTest || onixLive) {
      res.setHeader('Cache-Control','no-store');
      let authorizedTest = false;
      try {
        if (onixStatus) {
          const result = await getOnixStatus(String(body.id), String(body.session_id || ''), 'main','',body.manual === true);
          if (result.reconciled) await deliverMetaPurchase(String(body.id));
          return res.status(200).json({status:result.status});
        }
        if (onixTest) {
          authorizedTest = await authorizeOnixTest(req);
          if (!authorizedTest) throw new OnixError('ONIX_TEST_NOT_AUTHORIZED',403);
        }
        if (Number(amount) !== 19.90) throw new OnixError('ONIX_INVALID_AMOUNT',400);
        if (authorizedTest) await assertOnixTransactionPermission();
        return res.status(200).json(await createStoredOnixPix('main',String(body?.metadata?.session_id || ''),'',sanitizeOnixMeta(req,body?.metadata?.meta)));
      } catch (error) { return onixErrorResponse(error,res,authorizedTest); }
    }
    const NEXUSPAG_API_KEY = process.env.NEXUSPAG_API_KEY;
    if (!NEXUSPAG_API_KEY) return res.status(500).json({ error: 'Erro no Servidor: NEXUSPAG_API_KEY não encontrada.' });

    if (body?.action === 'check_status') {
      const id = String(body?.id || '');
      if (!id) return res.status(400).json({ error: 'id obrigatório' });

      const url = `https://nexuspag.com/api/pix/${encodeURIComponent(id)}`;
      const r = await fetch(url, { headers: { 'x-api-key': NEXUSPAG_API_KEY } });
      const t = await r.text();
      let d;
      try {
        d = JSON.parse(t);
      } catch {
        return res.status(502).json({ status: 'pending', error: 'Resposta inválida da NexusPag' });
      }
      if (!r.ok) return res.status(200).json({ status: 'pending' });

      const raw = normalizeStatus(d?.transaction?.status ?? d?.data?.status ?? d?.status ?? '');
      const approved = APPROVED_STATUSES.has(raw);
      if (approved) {
        const transaction = d?.transaction ?? d?.data ?? d;
        const paymentId = String(transaction?.id ?? transaction?.uuid ?? transaction?.transaction_id ?? transaction?.txid ?? id);
        const paidAmount = Number(transaction?.amount ?? transaction?.transaction_amount ?? transaction?.value ?? NaN);
        const transactionMetadata =
          transaction?.metadata && typeof transaction.metadata === 'object'
            ? transaction.metadata
            : {};
        const externalId = String(transaction?.external_id ?? transaction?.externalId ?? '');
        const txSession = String(transactionMetadata?.session_id || '');
        const requestSession = String(body?.session_id || '');
        const transactionEventTime = getTransactionEventTime(transaction);

        // Jamais marcar um upsell/cota ou PIX de teste como compra do acesso principal.
        if (
          transactionMetadata?.offer_type === 'sorteio_cota' ||
          transactionMetadata?.offer_type === 'group_protection' ||
          externalId.startsWith('sorteio-') ||
          externalId.startsWith('protecao-')
        ) return res.status(200).json({ status: 'pending' });
        if (paymentId !== id || !Number.isFinite(paidAmount)) {
          return res.status(200).json({ status: 'pending' });
        }
        // O checkout administrativo de R$1,00 ainda pode verificar o status,
        // mas não pode registrar uma venda do acesso principal.
        if (Math.round(paidAmount * 100) !== 1990) {
          return res.status(200).json({ status: 'approved' });
        }
        if (!requestSession || (txSession && txSession !== requestSession)) {
          return res.status(200).json({ status: 'pending' });
        }
        const inserted = await recordApprovedPurchase({
          paymentId,
          amount: paidAmount,
          sessionId: txSession || requestSession,
          approvedAt: transactionEventTime,
        });
        // A Meta não deve atrasar a aprovação: falhas ficam na fila de novas tentativas.
        await deliverMetaPurchase(paymentId);
      }
      return res.status(200).json({ status: approved ? 'approved' : (raw || 'pending') });
    }

    const forwardedHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').split(',')[0].trim();
    const forwardedProto = String(req.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim();
    const webhookUrl = forwardedHost ? `${forwardedProto}://${forwardedHost}/api/nexuspag-webhook` : undefined;
    const clientMetadata = body?.metadata && typeof body.metadata === 'object' ? body.metadata : {};
    const clientMeta = clientMetadata?.meta && typeof clientMetadata.meta === 'object' ? clientMetadata.meta : {};
    const serverClientIp = getClientIp(req);
    const mergedMeta = {
      ...clientMeta,
      ...(serverClientIp ? { client_ip_address: serverClientIp } : {}),
      ...(req.headers?.['user-agent'] ? { user_agent: String(req.headers['user-agent']).slice(0, 2048) } : {}),
      ...(!clientMeta.event_source_url && req.headers?.referer ? { event_source_url: String(req.headers.referer).slice(0, 2048) } : {}),
    };
    const payload = {
      amount: Number(amount),
      description: body?.description || 'Acesso Clube Secreto',
      external_id: 'pedido-' + Date.now(),
      metadata: {
        ...clientMetadata,
        meta: mergedMeta,
      },
      ...(webhookUrl ? { webhook_url: webhookUrl } : {}),
    };
    // A NexusPag garante idempotência por external_id. Reutilizar exatamente
    // o mesmo payload evita gerar outra cobrança se a resposta original se perder.
    const requestBody = JSON.stringify(payload);
    const createPix = () => fetch('https://nexuspag.com/api/pix/create', {
      method: 'POST',
      headers: { 'x-api-key': NEXUSPAG_API_KEY, 'Content-Type': 'application/json' },
      body: requestBody,
    });
    let response = await createPix();
    let responseText = await response.text();
    const temporarilyUnavailable = (status: number, headers: Headers, body: string) =>
      [502, 503, 504].includes(status) &&
      headers.get('cf-mitigated') !== 'challenge' &&
      !(/cf-chl-|challenge-platform|just a moment|attention required/i.test(body));
    if (temporarilyUnavailable(response.status, response.headers, responseText)) {
      console.warn('[NexusPag PIX] Falha transitória ao gerar cobrança; uma nova tentativa', {
        upstream_status: response.status,
        content_type: response.headers.get('content-type'),
      });
      await new Promise(resolve => setTimeout(resolve, 700));
      response = await createPix();
      responseText = await response.text();
    }
    let data;
    try { data = JSON.parse(responseText); } catch {
      const upstreamStatus = response.status;
      console.error('[NexusPag PIX] Resposta não JSON ao gerar cobrança', {
        upstream_status: upstreamStatus,
        content_type: response.headers.get('content-type'),
        provider: response.headers.get('server'),
      });
      // Não retornar HTML externo, credenciais ou dados de clientes ao navegador.
      const unavailable = [502, 503, 504].includes(upstreamStatus);
      return res.status(502).json({
        error: unavailable
          ? 'NexusPag temporariamente indisponível. Tente novamente em instantes.'
          : 'A NexusPag retornou uma resposta inesperada. Tente novamente ou contate o suporte.',
        code: 'NEXUSPAG_INVALID_RESPONSE',
        upstream_status: upstreamStatus,
      });
    }
    if (!response.ok || !data?.success) return res.status(response.status || 400).json({ error: data?.message || 'Erro recusado pela NexusPag', details: data });
    if (!data.transaction?.id || (!data.transaction?.pix_copia_cola && !data.transaction?.qr_code_base64)) {
      console.error('[NexusPag PIX] Resposta de sucesso sem identificador ou código PIX');
      return res.status(502).json({ error: 'NexusPag não retornou os dados completos do PIX. Tente novamente.', code: 'NEXUSPAG_INCOMPLETE_RESPONSE' });
    }
    const tx = data.transaction;
    return res.status(200).json({ id: tx.id, qr_code: tx.pix_copia_cola || '', qr_code_base64: tx.qr_code_base64 || '', status: tx.status });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Erro interno.' });
  }
}