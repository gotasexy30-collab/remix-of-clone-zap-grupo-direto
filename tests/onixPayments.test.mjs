import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createOnixPix, verifyOnixPaidEvent, queryOnixTransaction, assertOnixTransactionPermission, getOnixMode, ONIX_AMOUNTS } from '../lib/onixPayments.ts';

const env = { ...process.env };
const originalFetch = globalThis.fetch;
const order = { identifier: 'order-123', offer: 'main', sessionId: 'session-123' };
const customer = { name: 'Comprador não identificado', email: 'nao-identificado@example.com', phone: '(11) 99999-9999', document:'123.456.789-09' };
const token = 'mock-token';
const hash = createHash('sha256').update(token).digest('hex');
const stored = { ...order, paymentId: 'onix_tx-123', tokenHash: hash };
function paid() {
  return { token, event: 'TRANSACTION_PAID', transaction: {
    id: 'tx-123', identifier: order.identifier, status: 'COMPLETED',
    paymentMethod: 'PIX', currency: 'BRL', originalCurrency: 'BRL',
    amount: 19.9, originalAmount: 19.9, payedAt: new Date().toISOString(),
  }};
}
const ok = () => Response.json({
  status: 'OK', transactionStatus: 'PENDING', transactionId: 'tx-123', webhookToken: token,
  pix: { code: 'fake-pix-code-for-test-only', base64: '', expiresAt: '2027-01-01T00:00:00Z' },
});
beforeEach(() => {
  process.env.ONIX_PUBLIC_KEY = 'mock-public';
  process.env.ONIX_SECRET_KEY = 'mock-secret';
  process.env.ONIX_CALLBACK_URL = 'https://shop.test/api/onix-webhook';
  globalThis.fetch = async () => { throw new Error('Unexpected external request'); };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ['ONIX_PUBLIC_KEY', 'ONIX_SECRET_KEY', 'ONIX_CALLBACK_URL']) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
});
test('official creation contract uses BRL, authorized example identity fields and fixed callback', async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://app.onixpayments.com.br/api/v1/gateway/pix/receive');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['x-public-key'], 'mock-public');
    assert.equal(init.headers['x-secret-key'], 'mock-secret');
    const body = JSON.parse(init.body);
    assert.equal(body.identifier, order.identifier);
    assert.equal(body.amount, 19.9);
    assert.deepEqual(body.client, customer);
    assert.equal(body.client.document, '123.456.789-09');
    assert.equal('cpf' in body.client, false);
    assert.equal(body.client.phone, '(11) 99999-9999');
    assert.equal(body.callbackUrl, process.env.ONIX_CALLBACK_URL);
    assert.equal(body.isStrictWebhookToken, true);
    assert.equal(body.products[0].price, 19.9);
    return ok();
  };
  const data = await createOnixPix(order, customer);
  assert.equal(data.paymentId, 'onix_tx-123');
  assert.equal(data.tokenHash, hash);
  assert.ok(!JSON.stringify(data).includes(token));
  assert.ok(data.code);
});
test('second offer fixed at 7.90 and requires parent', async () => {
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.amount, 7.9);
    assert.equal(body.products[0].price, 7.9);
    return ok();
  };
  await assert.rejects(createOnixPix({ ...order, offer: 'group_protection' }, customer), { code: 'INVALID_PARENT' });
  await createOnixPix({ ...order, offer: 'group_protection', parentPaymentId: 'onix_parent' }, customer);
  assert.deepEqual(ONIX_AMOUNTS, { main: 19.90, group_protection: 7.90 });
});
test('untrusted buyer data is never forwarded; only the documented example identity fields are sent', async () => {
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body.client, customer);
    return ok();
  };
  await createOnixPix(order, { name: 'Fake', email: 'wrong@example.com', document: '00000000000', phone: '99999999999' });
});
test('by default Onix is not the active gateway', () => {
  const saved = process.env.ONIX_MODE;
  try { delete process.env.ONIX_MODE; assert.equal(getOnixMode(),'disabled'); process.env.ONIX_MODE='test'; assert.equal(getOnixMode(),'test'); process.env.ONIX_MODE='typo'; assert.equal(getOnixMode(),'disabled'); }
  finally { if (saved === undefined) delete process.env.ONIX_MODE; else process.env.ONIX_MODE=saved; }
});
test('no missing key or callback requests', async () => {
  delete process.env.ONIX_SECRET_KEY;
  await assert.rejects(createOnixPix(order, customer), { code: 'ONIX_NOT_CONFIGURED' });
  process.env.ONIX_SECRET_KEY = 'mock-secret';
  process.env.ONIX_CALLBACK_URL = 'https://shop.test/api/onix-webhook?order=123';
  await assert.rejects(createOnixPix(order, customer), { code: 'INVALID_CALLBACK' });
});
test('rejects HTML without exposing response or credentials', async () => {
  globalThis.fetch = async () => new Response('<html>private details</html>', { status: 200 });
  await assert.rejects(createOnixPix(order, customer), { code: 'ONIX_INVALID_RESPONSE' });
});
test('incomplete responses and missing strict token rejected', async () => {
  globalThis.fetch = async () => Response.json({ status: 'OK', transactionId: 'tx-123', pix: { code: 'test' } });
  await assert.rejects(createOnixPix(order, customer), { code: 'ONIX_INCOMPLETE_PIX' });
});
test('rate limit is reported, not retried', async () => {
  let requests = 0;
  globalThis.fetch = async () => { requests++; return new Response('', { status: 429 }); };
  await assert.rejects(createOnixPix(order, customer), { code: 'ONIX_RATE_LIMITED' });
  assert.equal(requests, 1);
});
test('ambiguous timeout never retries or creates on another gateway', async () => {
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw new Error('Timeout'); };
  await assert.rejects(createOnixPix(order, customer), { code: 'ONIX_REQUEST_UNCERTAIN' });
  assert.equal(requests, 1);
});
test('valid webhook token, exact amount, identity and paid status', () => {
  assert.equal(verifyOnixPaidEvent(paid(), stored).amount, 19.9);
  const second = { ...stored, offer: 'group_protection', parentPaymentId: 'onix_parent' };
  const event = paid();
  event.transaction.amount = event.transaction.originalAmount = 7.9;
  assert.equal(verifyOnixPaidEvent(event, second).amount, 7.9);
});
test('invalid webhook tokens and unrelated events cannot approve an order', () => {
  assert.throws(() => verifyOnixPaidEvent({ ...paid(), token: 'forged' }, stored), { code: 'INVALID_WEBHOOK_TOKEN' });
  assert.equal(verifyOnixPaidEvent({ ...paid(), event: 'TRANSACTION_CREATED' }, stored), null);
});
for (const [key, value] of Object.entries({ id: 'other', identifier: 'other', amount: 7.9, originalAmount: 1, status: 'PENDING', currency: 'USD', originalCurrency: 'USD', paymentMethod: 'CREDIT_CARD' })) {
  test('rejects paid webhook mismatch: ' + key, () => {
    const event = paid();
    event.transaction[key] = value;
    assert.throws(() => verifyOnixPaidEvent(event, stored), { code: 'WEBHOOK_ORDER_MISMATCH' });
  });
}
test('missing paid timestamp rejected', () => {
  const event = paid();
  delete event.transaction.payedAt;
  assert.throws(() => verifyOnixPaidEvent(event, stored), { code: 'INVALID_PAYMENT_TIME' });
});
test('manual reconciliation uses the same identifier and rejects unrelated result', async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://app.onixpayments.com.br/api/v1/gateway/transactions?clientIdentifier=order-123');
    assert.equal(init.method, 'GET');
    return Response.json({ id: 'tx-123', clientIdentifier: 'different' });
  };
  await assert.rejects(queryOnixTransaction(order.identifier), { code: 'ONIX_ORDER_MISMATCH' });
});

test('credentials preflight verifies transaction permission without generating Pix', async () => {
  let requests = 0;
  globalThis.fetch = async (url, init) => {
    requests++;
    assert.equal(url, 'https://app.onixpayments.com.br/api/v1/gateway/producer/credentials');
    assert.equal(init.method, 'GET');
    return Response.json({permissions:['PRODUCER_TRANSACTIONS'],grantAllPermissions:false,expiresAt:null});
  };
  await assertOnixTransactionPermission();
  assert.equal(requests,1);
  globalThis.fetch=async()=>Response.json({permissions:['PRODUCER_DATA'],grantAllPermissions:false});
  await assert.rejects(assertOnixTransactionPermission(),{code:'ONIX_PERMISSION_MISSING'});
});
test('upstream diagnostic reveals only allowlisted information', async () => {
  globalThis.fetch=async()=>Response.json({errorCode:'GATEWAY_NO_CREDENTIALS',message:'Sua conta está desativada. secret-example'}, {status:401});
  await assert.rejects(assertOnixTransactionPermission(),error=>error.diagnostic==='HTTP 401 / GATEWAY_NO_CREDENTIALS / ACCOUNT_INACTIVE' && !String(error.diagnostic).includes('secret-example'));
  globalThis.fetch=async()=>Response.json({errorCode:'unknown-secret',details:{document:'private-identity'}},{status:400});
  await assert.rejects(createOnixPix(order),error=>error.diagnostic==='HTTP 400 / UNSPECIFIED / DOCUMENT_REQUIRED_OR_INVALID');
});

test('all independent upstream validation errors are reported together without raw values', async () => {
  globalThis.fetch=async()=>Response.json({errorCode:'GATEWAY_INVALID_ARGUMENT',details:[
    {field:'client.document',message:'CPF com dígito verificador inválido',value:'private-identity'},
    {field:'client.phone',message:'Campo obrigatório',value:'private-phone'},
    {field:'client.email',message:'Formato inválido'},
    {field:'callbackUrl',message:'URL inválida'},
    {field:'amount',message:'Valor inválido'},
  ]},{status:422});
  await assert.rejects(createOnixPix(order),error=>{
    for(const code of ['DOCUMENT_CHECKSUM_INVALID','PHONE_REQUIRED','EMAIL_FORMAT_INVALID','CALLBACK_INVALID','AMOUNT_INVALID']) assert.ok(error.diagnostic.includes(code),error.diagnostic);
    assert.ok(!error.diagnostic.includes('private-'));
    return true;
  });
});
test('combined upstream message reports all fields without assuming distinct rules', async () => {
  globalThis.fetch=async()=>Response.json({errorCode:'GATEWAY_INVALID_DATA',message:'phone, CPF e email inválidos'},{status:400});
  await assert.rejects(createOnixPix(order),error=>['PHONE_REQUIRED_OR_INVALID','DOCUMENT_REQUIRED_OR_INVALID','EMAIL_REQUIRED_OR_INVALID'].every(x=>error.diagnostic.includes(x)));
});
test('operator document override is server only and rejects malformed input before gateway request', async () => {
  const previous=process.env.ONIX_EXAMPLE_DOCUMENT;
  try {
    process.env.ONIX_EXAMPLE_DOCUMENT='not-a-document';
    await assert.rejects(createOnixPix(order),{code:'ONIX_EXAMPLE_DOCUMENT_INVALID'});
    process.env.ONIX_EXAMPLE_DOCUMENT='000.000.000-00';
    globalThis.fetch=async(_url,init)=>{assert.equal(JSON.parse(init.body).client.document,'000.000.000-00');return ok();};
    await createOnixPix(order);
  } finally {
    if(previous===undefined) delete process.env.ONIX_EXAMPLE_DOCUMENT; else process.env.ONIX_EXAMPLE_DOCUMENT=previous;
  }
});

test('HTTP 200 with documented failed status surfaces sanitized reason and does not retry', async()=>{
  let requests=0;
  globalThis.fetch=async()=>{requests++;return Response.json({status:'FAILED',transactionStatus:'FAILED',errorDescription:'CPF inválido; private-info'});};
  await assert.rejects(createOnixPix(order),error=>error.code==='ONIX_INCOMPLETE_PIX'&&error.diagnostic.includes('DOCUMENT_INVALID')&&error.diagnostic.includes('STATUS_FAILED')&&!error.diagnostic.includes('private-info'));
  assert.equal(requests,1);
});
test('live mode does not silently use the validator example when operator document is missing', async()=>{
  const previous=process.env.ONIX_MODE;const document=process.env.ONIX_EXAMPLE_DOCUMENT;
  try{
    process.env.ONIX_MODE='live';delete process.env.ONIX_EXAMPLE_DOCUMENT;
    await assert.rejects(createOnixPix(order),{code:'ONIX_EXAMPLE_DOCUMENT_NOT_CONFIGURED'});
  }finally{
    if(previous===undefined)delete process.env.ONIX_MODE;else process.env.ONIX_MODE=previous;
    if(document===undefined)delete process.env.ONIX_EXAMPLE_DOCUMENT;else process.env.ONIX_EXAMPLE_DOCUMENT=document;
  }
});
