// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createStoredOnixPix, getOnixStatus, processOnixWebhook, sanitizeOnixMeta, approvedOnixMain, onixVerifiedTransaction } from '../../lib/onixOrders';
import generatePix from '../../api/generate-pix';
import protectionPix from '../../api/protection-pix';
import delivery from '../../api/delivery';
import { deliverMetaPurchase } from '../../lib/metaPurchase';

const token = 'unit-test-token';
const hash = createHash('sha256').update(token).digest('hex');
const now = new Date().toISOString();
const primary = {
  identifier:'gz-primary',payment_id:'onix_tx1',session_id:'session1',offer:'main',parent_payment_id:'',
  token_hash:hash,status:'pending',amount:19.9,pix_code:'unit-test-pix-code',expires_at:null,
  approved_at:null,next_reconcile_at:new Date(Date.now()+300000).toISOString(),meta:{fbp:'fb.1.100.123',user_agent:'TestBrowser'},
};
const second = { ...primary,identifier:'gz-second',payment_id:'onix_tx2',offer:'group_protection',parent_payment_id:'onix_tx1',amount:7.9 };
const event = (row = primary) => ({event:'TRANSACTION_PAID',token,client:{name:'Comprador não identificado',email:'nao-identificado@example.com',phone:'(11) 99999-9999',document:'123.456.789-00'},transaction:{
  id:row.payment_id.slice(5),identifier:row.identifier,status:'COMPLETED',paymentMethod:'PIX',currency:'BRL',originalCurrency:'BRL',amount:row.amount,originalAmount:row.amount,payedAt:now,
}});
function res() {
  const r:any={ statusCode:200,body:null,setHeader:vi.fn(),end:vi.fn() };
  r.status=vi.fn((status)=>{r.statusCode=status;return r;});
  r.json=vi.fn((body)=>{r.body=body;return r;});
  return r;
}
let f: ReturnType<typeof vi.fn>;
const json = (body:any,status=200)=>Response.json(body,{status});
beforeEach(()=>{
  vi.stubEnv('SUPABASE_URL','https://db.test');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY','service-test');
  vi.stubEnv('NEXUSPAG_API_KEY','nexus-test');
  vi.stubEnv('ONIX_MODE','test');
  vi.stubEnv('ONIX_PUBLIC_KEY','public-test');
  vi.stubEnv('ONIX_SECRET_KEY','secret-test');
  vi.stubEnv('ONIX_CALLBACK_URL','https://shop.test/api/onix-webhook');
  f=vi.fn(async()=>{throw Error('Unexpected external request');});
  vi.stubGlobal('fetch',f);
});
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
describe('parallel payment routes',()=>{
  it('ordinary main checkout in test mode still calls NexusPag exactly as before',async()=>{
    f.mockResolvedValueOnce(json({success:true,transaction:{id:'legacy1',pix_copia_cola:'legacy-pix',status:'pending'}}));
    const r=res();
    await generatePix({method:'POST',headers:{host:'shop.test'},body:{amount:19.9,metadata:{session_id:'session1'}}},r);
    expect(r.body.id).toBe('legacy1');
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe('https://nexuspag.com/api/pix/create');
    expect(JSON.parse(f.mock.calls[0][1].body).amount).toBe(19.9);
  });
  it('admin test cannot be triggered without authenticated administrator',async()=>{
    const r=res();
    await generatePix({method:'POST',headers:{},body:{gateway_test:'onix',amount:19.9,metadata:{session_id:'session1'}}},r);
    expect(r.statusCode).toBe(403);expect(f).not.toHaveBeenCalled();
  });
  it('non-admin test bearer refused',async()=>{
    f.mockResolvedValueOnce(json({email:'visitor@example.com'}));
    const r=res();
    await generatePix({method:'POST',headers:{authorization:'Bearer fake'},body:{gateway_test:'onix',amount:19.9,metadata:{session_id:'session1'}}},r);
    expect(r.statusCode).toBe(403);expect(f).toHaveBeenCalledTimes(1);
  });
  it('admin preflight refuses absent transaction permission without reserving or creating a PIX',async()=>{
    f.mockResolvedValueOnce(json({email:'admin@meusistema.com'})).mockResolvedValueOnce(json({permissions:['PRODUCER_DATA'],grantAllPermissions:false}));
    const r=res();
    await generatePix({method:'POST',headers:{authorization:'Bearer fake'},body:{gateway_test:'onix',amount:19.9,metadata:{session_id:'session1'}}},r);
    expect(r.statusCode).toBe(403);expect(r.body.code).toBe('ONIX_PERMISSION_MISSING');
    expect(r.body.error).toContain('PERMISSION_TRANSACTIONS_REQUIRED');expect(f).toHaveBeenCalledTimes(2);
  });
  it('live mode rejects a tampered value without creating Nexus or Onix charge',async()=>{
    vi.stubEnv('ONIX_MODE','live');
    const r=res();
    await generatePix({method:'POST',headers:{},body:{amount:1,metadata:{session_id:'session1'}}},r);
    expect(r.statusCode).toBe(400);expect(f).not.toHaveBeenCalled();
  });
  it('admin authorized creation sends only authorized example identity fields and QR rendered locally',async()=>{
    let reserved:any;
    f.mockImplementation(async(url,init)=>{
      if(String(url).endsWith('/auth/v1/user')) return json({email:'admin@meusistema.com'});
      if(String(url).endsWith('/producer/credentials')) return json({permissions:['PRODUCER_TRANSACTIONS'],grantAllPermissions:false,expiresAt:null});
      if(String(url).endsWith('/onix_orders') && init.method==='POST') {reserved=JSON.parse(init.body);return json([reserved],201);}
      if(String(url).includes('onixpayments.com.br')) {
        const body=JSON.parse(init.body);
        expect(body.client).toEqual({name:'Comprador não identificado',email:'nao-identificado@example.com',phone:'(11) 99999-9999',document:'123.456.789-00'});
        expect(body.amount).toBe(19.9);
        expect(body.identifier).toBe(reserved.identifier);
        expect(JSON.stringify(body)).not.toContain('00000000000');
        return json({status:'OK',transactionId:'tx1',webhookToken:token,pix:{code:'fake-pix-for-mock'}});
      }
      if(String(url).includes('onix_orders?') && init.method==='PATCH') return json([{...reserved,...JSON.parse(init.body)}]);
      throw Error('Unexpected URL');
    });
    const r=res();
    await generatePix({method:'POST',headers:{authorization:'Bearer admin-test'},body:{gateway_test:'onix',amount:19.9,cpf:'00000000000',metadata:{session_id:'session1'}}},r);
    expect(r.statusCode).toBe(200);expect(r.body.id).toBe('onix_tx1');
    expect(r.body.qr_code_base64).toMatch(/^data:image\/png;base64,/);
    expect(r.body).not.toHaveProperty('token_hash');
    expect(f).toHaveBeenCalledTimes(5);
  });
  it('reuses reserved PIX, never creates a second charge on duplicate click',async()=>{
    f.mockResolvedValueOnce(json({},409)).mockResolvedValueOnce(json([primary]));
    const result=await createStoredOnixPix('main','session1','',{});
    expect(result.id).toBe('onix_tx1');
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls.every(([url])=>String(url).startsWith('https://db.test'))).toBe(true);
  });
  it('status works even if Onix is disabled and only queries the private database',async()=>{
    vi.stubEnv('ONIX_MODE','disabled');
    f.mockResolvedValueOnce(json([primary]));
    const r=res(); await generatePix({method:'POST',headers:{},body:{action:'check_status',id:'onix_tx1',session_id:'session1'}},r);
    expect(r.body).toEqual({status:'pending'});expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toContain('/onix_orders?');
  });
  it('second offer follows Onix parent even in test mode',async()=>{
    f.mockResolvedValueOnce(json([second]));
    const r=res();await protectionPix({method:'POST',headers:{},body:{action:'check_status',id:'onix_tx2',session_id:'session1',parent_payment_id:'onix_tx1'}},r);
    expect(r.body).toEqual({status:'pending'});expect(f).toHaveBeenCalledTimes(1);
  });
  it('cannot buy second offer using pending parent',async()=>{
    f.mockResolvedValueOnce(json([primary]));
    await expect(createStoredOnixPix('group_protection','session1','onix_tx1',{})).rejects.toMatchObject({code:'ONIX_PARENT_NOT_APPROVED'});
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('only verified matching sessions can receive product',async()=>{
    f.mockResolvedValueOnce(json([{...primary,status:'approved',approved_at:now}]))
      .mockResolvedValueOnce(json([{value:'https://delivery.test/access'}]));
    const r=res();await delivery({method:'POST',headers:{host:'shop.test'},body:{parent_payment_id:'onix_tx1',session_id:'session1'}},r);
    expect(r.body.url).toBe('https://delivery.test/access');expect(f).toHaveBeenCalledTimes(2);
    f.mockResolvedValueOnce(json([{...primary,status:'approved'}]));
    expect(await approvedOnixMain('onix_tx1','other-session')).toBe(false);
  });
});
describe('Onix confirmation',()=>{
  it('invalid webhook token cannot write to DB',async()=>{
    f.mockResolvedValueOnce(json([primary]));
    await expect(processOnixWebhook({...event(),token:'not-valid'})).rejects.toMatchObject({code:'INVALID_WEBHOOK_TOKEN'});
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('valid webhook calls atomic RPC only after verifying amount/token',async()=>{
    f.mockResolvedValueOnce(json([primary])).mockResolvedValueOnce(json(true));
    const result=await processOnixWebhook(event());
    expect(result).toEqual({paymentId:'onix_tx1',offer:'main',paid:true});
    expect(f.mock.calls[1][0]).toContain('/rpc/onix_approve_order');
    expect(JSON.parse(f.mock.calls[1][1].body).p_token_hash).toBe(hash);
  });
  it('second offer uses its own id and CAPI queue',async()=>{
    f.mockResolvedValueOnce(json([second])).mockResolvedValueOnce(json(true));
    expect(await processOnixWebhook(event(second))).toEqual({paymentId:'onix_tx2',offer:'group_protection',paid:true});
  });
  it('created event cannot approve',async()=>{
    f.mockResolvedValueOnce(json([primary]));
    expect((await processOnixWebhook({...event(),event:'TRANSACTION_CREATED'})).paid).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('missed webhook reconciliation is only manual, after 5 minutes, and has an atomic claim',async()=>{
    const overdue={...primary,next_reconcile_at:new Date(Date.now()-1).toISOString()};
    f.mockResolvedValueOnce(json([overdue]));
    expect((await getOnixStatus('onix_tx1','session1','main')).status).toBe('pending');expect(f).toHaveBeenCalledTimes(1);
    f.mockResolvedValueOnce(json([overdue])).mockResolvedValueOnce(json([overdue]))
      .mockResolvedValueOnce(json({id:'tx1',clientIdentifier:'gz-primary',status:'COMPLETED',paymentMethod:'PIX',currency:'BRL',amount:19.9,chargeAmount:19.9,payedAt:now}))
      .mockResolvedValueOnce(json(true));
    expect(await getOnixStatus('onix_tx1','session1','main','',true)).toEqual({status:'approved',reconciled:true});
    expect(f.mock.calls.filter(([url])=>String(url).includes('onixpayments.com.br'))).toHaveLength(1);
  });
  it('only the private approved row can be used to construct CAPI data',async()=>{
    const meta=sanitizeOnixMeta({headers:{'user-agent':'TestBrowser'}},{email:'fake@example.com',name:'Fake',cpf:'000',fbp:'fb.1.100.123'});
    expect(meta).toEqual({fbp:'fb.1.100.123',user_agent:'TestBrowser'});
    f.mockResolvedValueOnce(json([{...primary,status:'approved',approved_at:now,meta}]));
    const transaction=await onixVerifiedTransaction('onix_tx1');
    expect(transaction?.metadata.meta).toEqual(meta);
  });
  it('CAPI sends one stable purchase event without fictitious name/email/phone/document, and does not call Nexus',async()=>{
    vi.stubEnv('META_CAPI_TOKEN','server-meta-token');
    const purchase={id:'purchase1',mp_payment_id:'onix_tx1',amount:19.9,status:'approved',approved_at:now,session_id:'session1',meta_capi_enqueued_at:now,meta_capi_sent_at:null,meta_capi_next_attempt_at:null,meta_capi_attempts:0};
    f.mockImplementation(async(url,init)=>{
      const u=String(url);
      if(u.includes('/purchases?') && init.method==='PATCH') return json([purchase]);
      if(u.includes('/purchases?')) return json([purchase]);
      if(u.includes('/onix_orders?')) return json([{...primary,status:'approved',approved_at:now}]);
      if(u.includes('app_settings')) return json([{value:'1234567890123'}]);
      if(u.includes('landing_attributions')) return json([]);
      if(u.includes('graph.facebook.com')) {
        const payload=JSON.parse(init.body).data[0];
        expect(payload.event_id).toBe('np_onix_tx1');
        expect(payload.custom_data.value).toBe(19.9);
        expect(payload.user_data).toEqual({fbp:'fb.1.100.123',client_user_agent:'TestBrowser'});
        return json({events_received:1});
      }
      throw Error('Unexpected external request');
    });
    expect(await deliverMetaPurchase('onix_tx1')).toBe(true);
    expect(f.mock.calls.filter(([u])=>String(u).includes('graph.facebook.com'))).toHaveLength(1);
    expect(f.mock.calls.some(([u])=>String(u).includes('nexuspag.com'))).toBe(false);
  });
});
