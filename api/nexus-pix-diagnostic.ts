// Temporary preview-only diagnostic. Never merge into production.
export default async function handler(req: any,res: any) {
  res.setHeader('Cache-Control','no-store');
  if (process.env.VERCEL_ENV !== 'preview' || req.method !== 'GET') return res.status(404).end();
  const key = process.env.NEXUSPAG_API_KEY;
  if (!key) return res.status(503).json({ configured: false });
  const payload = {
    amount: 1,
    description: 'PREVIEW Dashboard',
    external_id: 'diagnostico-grupo-zap-20261223-1421',
    metadata: { meta: {
      user_agent: String(req.headers?.['user-agent'] || '').slice(0,2048),
      ...(req.headers?.['x-forwarded-for'] ? {client_ip_address:String(req.headers['x-forwarded-for']).split(',')[0].trim()} : {}),
      event_source_url: 'https://zap-pessoal.life/painel'
    }},
    webhook_url: 'https://zap-pessoal.life/api/nexuspag-webhook'
  };
  try {
    const r = await fetch('https://nexuspag.com/api/pix/create',{
      method:'POST',headers:{'x-api-key':key,'Content-Type':'application/json'},
      body:JSON.stringify(payload),redirect:'manual'
    });
    const t=await r.text();
    let json:any=null; try{json=JSON.parse(t)}catch{}
    const result = {
      upstream_status:r.status, content_type:r.headers.get('content-type'),
      server:r.headers.get('server'), cf_mitigated:r.headers.get('cf-mitigated'),
      redirect: r.status>=300&&r.status<400, json:json!==null,
      success: json?.success===true, has_pix: Boolean(json?.transaction?.pix_copia_cola),
      has_qr: Boolean(json?.transaction?.qr_code_base64),
      upstream_error: json?.success===false ? String(json?.message||json?.error||'').replace(/nxp_[A-Za-z0-9_-]+/g,'[redacted]').slice(0,200) : undefined,
      html_class: json===null ? (/cloudflare|attention required|just a moment|cf-chl/i.test(t)?'cloudflare_or_challenge':/bad gateway|502|503|504|unavailable/i.test(t)?'gateway_error':/404|not found/i.test(t)?'not_found':/403|forbidden/i.test(t)?'forbidden': 'other_non_json') : undefined
    };
    return res.status(200).json(result);
  }catch(e){return res.status(200).json({network_error:true, name:e instanceof Error?e.name:'Unknown'});}
}
