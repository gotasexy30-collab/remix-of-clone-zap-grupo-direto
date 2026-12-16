// Meta Pixel + UTM forwarding service
import { getSetting } from './settings';

declare global {
  interface Window {
    fbq?: (...args: any[]) => void;
    _fbq?: any;
  }
}

let pixelLoaded = false;
let currentPixelId = '';
let pixelInitPromise: Promise<void> | null = null;
const eventQueue: Array<{ method: string, args: any[] }> = [];
const sentBrowserEvents = new Set<string>();

export function initMetaPixel(): Promise<void> {
  if (pixelLoaded) return Promise.resolve();
  if (pixelInitPromise) return pixelInitPromise;

  pixelInitPromise = (async () => {
  if (!window.fbq) {
    window.fbq = function() {
      if ((window.fbq as any)?.callMethod) (window.fbq as any).callMethod.apply(window.fbq, arguments);
      else (window.fbq as any)?.queue?.push(arguments);
    } as any;
    (window.fbq as any).queue = [];
  }

  // O Supabase é a fonte de verdade; o localStorage pode guardar IDs antigos
  // de versões anteriores e nunca deve decidir para qual Pixel enviar eventos.
  const pixelId = ((await getSetting('meta_pixel_id')) || '').trim();
  if (!/^\d{10,25}$/.test(pixelId)) {
    localStorage.removeItem('meta_pixel_id');
    console.warn('[Meta Pixel] ID não disponível nas configurações atuais.');
    return;
  }
  localStorage.setItem('meta_pixel_id', pixelId); // atualiza cache legado sem usá-lo como fonte
  currentPixelId = pixelId;

  (function (f: any, b, e, v, n?: any, t?: any, s?: any) {
    if (f.fbq && f.fbq.version) return;
    n = f.fbq = function () {
      n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
    };
    if (!f._fbq) f._fbq = n;
    n.push = n;
    n.loaded = !0;
    n.version = '2.0';
    n.queue = [];
    t = b.createElement(e);
    t.async = !0;
    t.src = v;
    s = b.getElementsByTagName(e)[0];
    if (s && s.parentNode) s.parentNode.insertBefore(t, s);
    else b.head.appendChild(t);
  })(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');

  window.fbq?.('init', pixelId);
  window.fbq?.('trackSingle', pixelId, 'PageView');
  pixelLoaded = true;

  while (eventQueue.length > 0) {
    const ev = eventQueue.shift();
    if (ev && window.fbq) window.fbq(ev.method, currentPixelId, ...ev.args);
  }
  })().finally(() => {
    // Uma leitura temporariamente malsucedida do banco pode ser repetida
    // pelo próximo evento, sem confiar num cache antigo.
    if (!pixelLoaded) pixelInitPromise = null;
  });

  return pixelInitPromise;
}

// Envia o mesmo evento para Browser Pixel + CAPI usando o mesmo event_id.
export function fbqTrack(event: string, params?: Record<string, any>, options?: Record<string, any>) {
  const eventId = options?.eventID || genEventId();
  trackEventDual(event, params, eventId);
}

function getCookie(name: string): string {
  try {
    const m = document.cookie.match(new RegExp('(^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[2]) : '';
  } catch { return ''; }
}

export function getMetaTrackingContext() {
  return {
    fbp: getCookie('_fbp'),
    fbc: getCookie('_fbc') || getClickIdFallback(),
    event_source_url: window.location.href,
    user_agent: navigator.userAgent,
  };
}

// Só usar um click ID observado na URL, nunca gerar um fbclid fictício.
let observedClick: { id: string; time: number } | undefined;
function getClickIdFallback(): string {
  try {
    const click = new URLSearchParams(window.location.search).get('fbclid');
    if (click && /^[A-Za-z0-9_-]{1,400}$/.test(click)) {
      if (observedClick?.id !== click) observedClick = { id: click, time: Date.now() };
      sessionStorage.setItem('meta_observed_click', JSON.stringify(observedClick));
    }
    const saved = observedClick || JSON.parse(sessionStorage.getItem('meta_observed_click') || 'null');
    if (saved && typeof saved.id === 'string' && /^[A-Za-z0-9_-]{1,400}$/.test(saved.id) &&
        Number.isFinite(saved.time) && saved.time > 0 && saved.time <= Date.now() &&
        Date.now() - saved.time < 90 * 24 * 3600 * 1000) return `fb.1.${saved.time}.${saved.id}`;
  } catch { /* sem atribuição inventada */ }
  return '';
}
function genEventId(): string {
  return (crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

export function logTrackedEvent(event: string) {
  try {
    const sessionId = sessionStorage.getItem('wa_session_id') || '';
    const slug = (() => {
      try {
        const parts = window.location.pathname.split('/').filter(Boolean);
        return parts[0] || 'main';
      } catch { return 'main'; }
    })();
    import('@/integrations/supabase/client').then(({ supabase }) => {
      supabase.from('tracked_events').insert({ event_name: event, session_id: sessionId, slug }).then(() => {});
    });
  } catch { /* noop */ }
}

export function trackEventDual(event: string, params?: Record<string, any>, eventId?: string) {
  const finalEventId = eventId || genEventId();

  // Mesmo evento e mesmo ID em ambos os canais; nunca enviar duas vezes ao Pixel.
  const eventKey = event + ':' + finalEventId;
  if (sentBrowserEvents.has(eventKey)) return;
  sentBrowserEvents.add(eventKey);
  if (pixelLoaded && window.fbq) {
    window.fbq('trackSingle', currentPixelId, event, params || {}, { eventID: finalEventId });
  } else {
    eventQueue.push({ method: 'trackSingle', args: [event, params || {}, { eventID: finalEventId }] });
  }

  // Registro interno para métricas
  logTrackedEvent(event);

  // Purchase já tem uma única fila CAPI no servidor, após confirmação da NexusPag.
  // O navegador só envia sua cópia para deduplicação, inclusive após retorno do banco.
  if (event === 'Purchase') { void initMetaPixel(); return; }

  // 2. Server-side CAPI
  // Aguarda a inicialização para evitar perder eventos enquanto o Pixel ID
  // ainda está sendo carregado do banco.
  void (async () => {
    try {
      await initMetaPixel();

      const pixelId = currentPixelId;
      if (!pixelId) {
        console.warn('[Meta CAPI] Pixel ID não configurado; evento não enviado.');
        return;
      }

      const userData: Record<string, string> = {};
      const userAgent = navigator.userAgent;
      const fbp = getCookie('_fbp');
      const fbc = getCookie('_fbc') || getClickIdFallback();
      if (userAgent) userData.client_user_agent = userAgent;
      if (fbp) userData.fbp = fbp;
      if (fbc) userData.fbc = fbc;

      const payload = {
        pixelId,
        event_name: event,
        event_id: finalEventId,
        event_time: Math.floor(Date.now() / 1000),
        action_source: 'website',
        event_source_url: window.location.href,
        user_data: userData,
        custom_data: params || {},
      };

      const response = await fetch('/api/meta-capi', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        console.error('[Meta CAPI] HTTP error:', response.status, text);
      }
    } catch (error) {
      console.error('[Meta CAPI] Client error:', error);
    }
  })();
}

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid', 'gclid'];

export function captureUTMs() {
  getClickIdFallback();
  try {
    const params = new URLSearchParams(window.location.search);
    const stored: Record<string, string> = {};
    let found = false;
    UTM_KEYS.forEach((k) => {
      const v = params.get(k);
      if (v) {
        stored[k] = v;
        found = true;
      }
    });
    if (found) {
      sessionStorage.setItem('utm_data', JSON.stringify(stored));
      localStorage.setItem('utm_data', JSON.stringify(stored));
    }
  } catch { /* noop */ }
}

export function getStoredUTMs(): Record<string, string> {
  try {
    const raw = sessionStorage.getItem('utm_data') || localStorage.getItem('utm_data');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function appendUTMsToUrl(url: string): string {
  if (!url) return url;
  const utms = getStoredUTMs();
  if (Object.keys(utms).length === 0) return url;
  try {
    const u = new URL(url);
    Object.entries(utms).forEach(([k, v]) => {
      if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    });
    return u.toString();
  } catch {
    const sep = url.includes('?') ? '&' : '?';
    const qs = Object.entries(utms).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    return `${url}${sep}${qs}`;
  }
}
