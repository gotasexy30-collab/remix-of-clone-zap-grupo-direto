// Server-only Onix adapter. Never use the placeholders for advertising or identity.
// Official contract: https://app.onixpayments.com.br/docs/v1/llms-full.txt
import { createHash, timingSafeEqual } from 'node:crypto';

const API = 'https://app.onixpayments.com.br/api/v1/gateway';
export const ONIX_AMOUNTS = { main: 19.90, group_protection: 7.90 } as const;
export type OnixOffer = keyof typeof ONIX_AMOUNTS;
export type OnixOrder = { identifier: string; offer: OnixOffer; sessionId: string; parentPaymentId?: string };
export type OnixCreated = { paymentId: string; identifier: string; code: string; expiresAt?: string; tokenHash: string };
export type OnixStored = OnixOrder & { paymentId: string; tokenHash: string };
export type OnixPaid = { paymentId: string; identifier: string; offer: OnixOffer; amount: number; approvedAt: string };

export class OnixError extends Error {
  constructor(public readonly code: string, public readonly status = 400, public readonly diagnostic?: string) {
    super(code);
    this.name = 'OnixError';
  }
}
const idPattern = /^[A-Za-z0-9_-]{1,120}$/;
const money = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) : NaN;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function requireId(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new OnixError('INVALID_ID');
  return value;
}
function assertOrder(order: OnixOrder) {
  requireId(order.identifier);
  if (!Object.prototype.hasOwnProperty.call(ONIX_AMOUNTS, order.offer) || !/^[A-Za-z0-9_-]{1,200}$/.test(order.sessionId)) {
    throw new OnixError('INVALID_ORDER');
  }
  if (order.offer === 'group_protection') { if (!/^onix_[A-Za-z0-9_-]{1,120}$/.test(order.parentPaymentId || '')) throw new OnixError('INVALID_PARENT'); }
  else if (order.parentPaymentId) throw new OnixError('INVALID_PARENT');
}
// The merchant confirmed that Onix accepts generic client name/email.
// Reserved example domain (no genuine buyer identity or real contact).
// Onix support confirmed an example phone is acceptable. Use their documented example, not a generated third-party number.
// Onix support confirmed fictitious documents are acceptable. Use the example explicitly supplied and approved by their official document validator, not a generated number.
// https://app.onixpayments.com.br/docs/v1/document-validator
// Never accept customer fields from the frontend or forward these placeholders to analytics.
const ONIX_CLIENT = Object.freeze({ name: 'Comprador não identificado', email: 'nao-identificado@example.com', phone: '(11) 99999-9999', document: '123.456.789-09' });
export function isOnixPaymentId(id: unknown): id is string {
  return typeof id === 'string' && /^onix_[A-Za-z0-9_-]{1,120}$/.test(id);
}
export function getOnixMode(): 'disabled' | 'test' | 'live' {
  const mode = process.env.ONIX_MODE;
  return mode === 'live' || mode === 'test' ? mode : 'disabled';
}
function credentials() {
  const publicKey = process.env.ONIX_PUBLIC_KEY?.trim();
  const secretKey = process.env.ONIX_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) throw new OnixError('ONIX_NOT_CONFIGURED', 503);
  return { 'x-public-key': publicKey, 'x-secret-key': secretKey };
}
function callbackUrl(): string {
  // Fixed, operator-configured URI; never derived from an untrusted browser Host.
  let url: URL;
  try { url = new URL(process.env.ONIX_CALLBACK_URL || ''); }
  catch { throw new OnixError('ONIX_CALLBACK_NOT_CONFIGURED', 503); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/api/onix-webhook') {
    throw new OnixError('INVALID_CALLBACK', 503);
  }
  return url.href;
}
// Only fixed, allowlisted diagnostics are ever logged or returned; no upstream raw body.
const knownProviderCodes = new Set([
  'GATEWAY_UNAUTHORIZED', 'GATEWAY_INVALID_CREDENTIALS', 'GATEWAY_NO_CREDENTIALS',
  'GATEWAY_COMPANY_NOT_FOUND', 'GATEWAY_PERMISSION_DENIED', 'GATEWAY_FAILED_PRECONDITION',
  'GATEWAY_INVALID_ARGUMENT', 'GATEWAY_INVALID_DATA', 'GATEWAY_NO_BODY', 'GATEWAY_OUT_OF_RANGE',
  'GATEWAY_TRANSACTION_DENIED', 'GATEWAY_TRANSACTION_NOT_FOUND', 'GATEWAY_ROUTE_NOT_FOUND',
  'GATEWAY_INTERNAL_SERVER_ERROR', 'GATEWAY_UNAVAILABLE', 'GATEWAY_UNAUTHENTICATED',
  'GATEWAY_ABORTED', 'GATEWAY_INTERNAL', 'NOT_FOUND',
]);
function describeRejection(status: number, result: any, endpoint: string, businessStatus?: string) {
  const providerCode = knownProviderCodes.has(result?.errorCode) ? result.errorCode : 'UNSPECIFIED';
  // Inspect each structured field/error independently rather than short-circuiting.
  // Only emit fixed field names/reason codes, never upstream values, IDs or credentials.
  const normalize = (value: string) => value.slice(0, 12000).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const texts: string[] = [];
  const walk = (value: unknown, path = '', depth = 0) => {
    if (depth > 8 || texts.length >= 160) return;
    if (typeof value === 'string') { texts.push(normalize(path + ' ' + value)); return; }
    if (Array.isArray(value)) { for (const child of value.slice(0, 100)) walk(child, path, depth + 1); return; }
    if (value && typeof value === 'object') {
      // Validation errors often pair "field"/"path"/"property" with message/constraints.
      const obj=value as Record<string, unknown>;
      const field = [obj.field,obj.path,obj.property].filter(x=>typeof x==='string'||Array.isArray(x)).map(x=>String(x)).join(' ');
      const prefix=path+' '+field;
      for(const [key,child] of Object.entries(obj).slice(0,100)) walk(child,prefix+' '+key,depth+1);
    }
  };
  walk(result?.message);
  walk(result?.details);
  walk(result?.errorDescription);
  walk(result?.errors);
  const all = texts.join(' ').slice(0, 40000);
  const reasons = new Set<string>();
  if (/conta.{0,25}(desativad|inativ|nao esta ativ)|produtor.{0,25}(inativ|nao esta ativ|desativad)/.test(all)) reasons.add('ACCOUNT_INACTIVE');
  if (/expirad|expired/.test(all) && /credencial|chave|key/.test(all)) reasons.add('KEY_EXPIRED');
  if (providerCode === 'GATEWAY_PERMISSION_DENIED') reasons.add('PERMISSION_DENIED');
  if (/localiza|location|geogra|pais|country/.test(all)) reasons.add('LOCATION_RESTRICTED');
  const fields: Array<[string,RegExp]> = [
    ['PHONE', /telefone|phone|celular/],
    ['DOCUMENT', /document|\bcpf\b|\bcnpj\b/],
    ['EMAIL', /e-?mail/],
    ['NAME', /\bnome\b|client[. ]name|customer[. ]name/],
    ['AMOUNT', /\bamount\b|valor.{0,15}(total|transac|pagamento)|valor invalido/],
    ['PRODUCTS', /\bproducts?\b|\bprodutos?\b|quantity|quantidade/],
    ['IDENTIFIER', /\bidentifier\b|\bidentificador\b/],
    ['CALLBACK', /callback|webhook/],
    ['DUE_DATE', /due.?date|vencimento/],
  ];
  for (const [field,pattern] of fields) {
    const matches=texts.filter(t=>pattern.test(t));
    if (!matches.length) continue;
    // Infer a specific rule only from text tied to this one field. If a single
    // sentence lists several fields, keep their reasons generic rather than misattribute.
    const specific=matches.filter(t=>fields.filter(([,p])=>p.test(t)).length===1);
    let refined=false;
    for(const part of specific) {
      if (/digito.{0,15}verificador|checksum|check digit/.test(part)) { reasons.add(field+'_CHECKSUM_INVALID'); refined=true; }
      else if (/obrigat|required|missing|ausent|nao informad|not provided|isdefined|must be provided/.test(part)) { reasons.add(field+'_REQUIRED'); refined=true; }
      else if (/formato|format|length|comprimento|tamanho|numeros? de digitos/.test(part)) { reasons.add(field+'_FORMAT_INVALID'); refined=true; }
      else if (/invalid|incorret|incorrect|not valid|isvalid/.test(part)) { reasons.add(field+'_INVALID'); refined=true; }
    }
    if (!refined) reasons.add(field==='CALLBACK'?'CALLBACK_REJECTED':field+'_REQUIRED_OR_INVALID');
  }
  if(!reasons.size) reasons.add([401,403].includes(status)?'AUTH_OR_PERMISSION':'UNSPECIFIED');
  const diagnostic = 'HTTP ' + status + ' / ' + providerCode + ' / ' + [...reasons].join(', ') + (businessStatus ? ' / STATUS_' + businessStatus : '');
  console.warn('[Onix] upstream', endpoint, diagnostic);
  return diagnostic;
}
async function call(path: string, body?: object) {
  const headers = { ...credentials(), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) };
  let response: Response;
  try {
    response = await fetch(API + path, {
      method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12_000), redirect: 'error', cache: 'no-store',
    });
  } catch {
    // Unknown outcome on a creation: caller must reconcile the SAME identifier.
    // Do not retry blindly or switch provider and create a duplicate charge.
    throw new OnixError('ONIX_REQUEST_UNCERTAIN', 502);
  }
  if (!response.ok) {
    const diagnostic = describeRejection(response.status, await response.json().catch(() => null), path.split('?')[0]);
    throw new OnixError(response.status === 429 ? 'ONIX_RATE_LIMITED' : [400,401,403,422].includes(response.status) ? 'ONIX_REQUEST_REJECTED' : 'ONIX_REQUEST_UNCERTAIN', response.status === 429 ? 429 : 502, diagnostic);
  }
  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new OnixError('ONIX_INVALID_RESPONSE', 502);
  return data as Record<string, any>;
}
// A provider-approved test identifier can be configured server-side later without
// putting it in Git. Never generate a mathematically valid arbitrary CPF/CNPJ.
function onixClient() {
  const configured = process.env.ONIX_EXAMPLE_DOCUMENT?.trim();
  if (!configured) {
    if (getOnixMode() === 'live') throw new OnixError('ONIX_EXAMPLE_DOCUMENT_NOT_CONFIGURED',503,'DOCUMENT_CONFIG_REQUIRED_FOR_LIVE');
    return ONIX_CLIENT;
  }
  const digits = configured.replace(/[.\/\-\s]/g, '');
  if (!/^\d{11}$|^\d{14}$/.test(digits)) throw new OnixError('ONIX_EXAMPLE_DOCUMENT_INVALID', 503, 'DOCUMENT_CONFIG_FORMAT_INVALID');
  return { ...ONIX_CLIENT, document: configured };
}
export function assertOnixConfigured() { credentials(); callbackUrl(); onixClient(); }
// Admin test only: no transaction or balance access, and no call on public checkout.
export async function assertOnixTransactionPermission() {
  const data = await call('/producer/credentials');
  if (data.grantAllPermissions !== true && (!Array.isArray(data.permissions) || !data.permissions.includes('PRODUCER_TRANSACTIONS'))) {
    throw new OnixError('ONIX_PERMISSION_MISSING', 403, 'PERMISSION_TRANSACTIONS_REQUIRED');
  }
  if (data.expiresAt && Number.isFinite(Date.parse(data.expiresAt)) && Date.parse(data.expiresAt) <= Date.now()) {
    throw new OnixError('ONIX_KEY_EXPIRED', 403, 'KEY_EXPIRED');
  }
}

export async function createOnixPix(order: OnixOrder): Promise<OnixCreated> {
  assertOrder(order);
  const data = await call('/pix/receive', {
    identifier: order.identifier, amount: ONIX_AMOUNTS[order.offer], client: onixClient(),
    products: [{ id: order.offer, name: order.offer === 'main' ? 'Acesso ao grupo' : 'Proteção do Grupo', quantity: 1, price: ONIX_AMOUNTS[order.offer], physical: false }],
    callbackUrl: callbackUrl(), isStrictWebhookToken: true,
  });
  // Documented business failure can arrive with HTTP 200; preserve uncertain reservation
  // and expose only sanitized diagnostics, rather than assuming a new charge is safe.
  const failureStatuses = ['FAILED','REJECTED','CANCELED','REFUNDED','CHARGED_BACK','EXPIRED'];
  const failureStatus = [data.status,data.transactionStatus].find(value=>failureStatuses.includes(value));
  if(failureStatus) throw new OnixError('ONIX_INCOMPLETE_PIX',502,describeRejection(200,data,'/pix/receive',failureStatus));
  // OK means PIX created, not paid. Only the verified paid event releases access.
  if (!['OK', 'PENDING'].includes(data.status) ||
      (data.transactionStatus != null && data.transactionStatus !== 'PENDING') ||
      typeof data.transactionId !== 'string' || !idPattern.test(data.transactionId) ||
      typeof data.pix?.code !== 'string' || !data.pix.code.trim() || data.pix.code.length > 4096 ||
      typeof data.webhookToken !== 'string' || !data.webhookToken || data.webhookToken.length > 1024) {
    throw new OnixError('ONIX_INCOMPLETE_PIX', 502);
  }
  // base64 was deprecated. The future checkout must render QR locally from code.
  return {
    paymentId: 'onix_' + data.transactionId, identifier: order.identifier,
    code: data.pix.code, tokenHash: digest(data.webhookToken),
    ...(typeof data.pix.expiresAt === 'string' && Number.isFinite(Date.parse(data.pix.expiresAt)) ? { expiresAt: data.pix.expiresAt } : {}),
  };
}
// Validate a notification before any write. Event creation is never payment approval.
export function verifyOnixToken(payload: any, stored: OnixStored) {
  assertOrder(stored);
  if (!/^onix_[A-Za-z0-9_-]{1,120}$/.test(stored.paymentId) || !/^[a-f0-9]{64}$/.test(stored.tokenHash) ||
      typeof payload?.token !== 'string' || !payload.token || payload.token.length > 1024 ||
      !timingSafeEqual(Buffer.from(digest(payload.token), 'hex'), Buffer.from(stored.tokenHash, 'hex'))) {
    throw new OnixError('INVALID_WEBHOOK_TOKEN', 401);
  }
}
export function verifyOnixPaidEvent(payload: any, stored: OnixStored): OnixPaid | null {
  verifyOnixToken(payload, stored);
  if (payload.event !== 'TRANSACTION_PAID') return null;
  const tx = payload.transaction;
  if (!tx || 'onix_' + tx.id !== stored.paymentId || tx.identifier !== stored.identifier ||
      tx.status !== 'COMPLETED' || tx.paymentMethod !== 'PIX' || tx.currency !== 'BRL' ||
      tx.originalCurrency !== 'BRL' || money(tx.amount) !== money(ONIX_AMOUNTS[stored.offer]) ||
      money(tx.originalAmount) !== money(ONIX_AMOUNTS[stored.offer])) {
    throw new OnixError('WEBHOOK_ORDER_MISMATCH', 409);
  }
  const when = Date.parse(tx.payedAt);
  if (!Number.isFinite(when) || when <= 0 || when > Date.now() + 300_000) throw new OnixError('INVALID_PAYMENT_TIME', 409);
  return { paymentId: stored.paymentId, identifier: stored.identifier, offer: stored.offer, amount: ONIX_AMOUNTS[stored.offer], approvedAt: new Date(when).toISOString() };
}
// Only for manual reconciliation (after >5 min); never invoke from status polling.
export async function queryOnixTransaction(identifier: string) {
  requireId(identifier);
  const result = await call('/transactions?clientIdentifier=' + encodeURIComponent(identifier));
  if (result.clientIdentifier !== identifier || !idPattern.test(String(result.id || ''))) throw new OnixError('ONIX_ORDER_MISMATCH', 409);
  return result;
}
