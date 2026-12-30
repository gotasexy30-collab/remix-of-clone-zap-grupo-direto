import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader2, LockKeyhole, ShieldCheck } from 'lucide-react';
import { appendUTMsToUrl, logTrackedEvent, trackEventDual, getMetaTrackingContext } from '../services/pixel';
import { getPixPollingDelay } from '../services/pixPolling';


const PROTECTION_PRICE = 7.90;
const PROTECTION_META = { value: PROTECTION_PRICE, currency: 'BRL', content_name: 'Proteção do Grupo', content_ids: ['group_protection'] };

type PixData = {
  id: string;
  qr_code: string;
  qr_code_base64: string;
};

const isApprovedStatus = (status?: string | null) => {
  const normalized = String(status || '').toLowerCase().trim();
  return ['approved','paid','completed','confirmed','success','pago','confirmado','concluido'].includes(normalized);
};

export default function ProtectionCheckout() {
  const [pix, setPix] = useState<PixData | null>(null);
  const [creating, setCreating] = useState(false);
  const [approved, setApproved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [isRedirecting, setIsRedirecting] = useState(false);
  const pollRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);
  const pollConfirmedRef = useRef(false);

  const sessionId = sessionStorage.getItem('wa_session_id') || '';
  const parentPaymentId = sessionStorage.getItem('protection_parent_payment_id') || '';

  useEffect(() => {
    logTrackedEvent('ProtectionOfferViewed');
    if (parentPaymentId && sessionId) trackEventDual('ViewContent', PROTECTION_META, 'protection_view_' + parentPaymentId, false);
    if (!parentPaymentId || !sessionId) {
      setError('Não foi possível localizar o pagamento anterior nesta sessão.');
    }
  }, [parentPaymentId, sessionId]);

  const goToDelivery = async () => {
    if (isRedirecting) return;
    setIsRedirecting(true);
    setError('');
    try {
      const response = await fetch('/api/delivery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ parent_payment_id: parentPaymentId, session_id: sessionId }),
      });
      const data = await response.json();
      if (!response.ok || !data?.url) {
        setError(data?.error || 'Não foi possível confirmar seu acesso. Contate o suporte.');
        setIsRedirecting(false);
        return;
      }
      window.location.href = appendUTMsToUrl(String(data.url));
    } catch {
      setError('Não foi possível abrir a entrega agora. Tente novamente.');
      setIsRedirecting(false);
    }
  };

  const checkStatus = async (id: string, manual = false) => {
    if (pollInFlightRef.current || pollConfirmedRef.current) return;
    pollInFlightRef.current = true;
    try {
      const response = await fetch('/api/protection-pix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'check_status',
          id,
          parent_payment_id: parentPaymentId,
          session_id: sessionId,
          ...(manual && id.startsWith('onix_') ? { manual:true } : {}),
        }),
      });
      const data = await response.json();
      if (response.ok && isApprovedStatus(data?.status) && !pollConfirmedRef.current) {
        pollConfirmedRef.current = true;
        if (pollRef.current !== null) {
          window.clearTimeout(pollRef.current);
          pollRef.current = null;
        }
        setApproved(true);
        setError('');
        logTrackedEvent('ProtectionPurchaseApproved');
        trackEventDual('Purchase', PROTECTION_META, 'np_' + id, false);
        await goToDelivery();
      }
    } catch {
      // O polling continua tentando; não bloqueia a tela por falha transitória.
    } finally {
      pollInFlightRef.current = false;
    }
  };

  useEffect(() => {
    if (!pix?.id || approved) return;

    const startedAt = Date.now();
    let active = true;
    let checkingStatus = false;

    const clearScheduledPoll = () => {
      if (pollRef.current !== null) {
        window.clearTimeout(pollRef.current);
        pollRef.current = null;
      }
    };

    const checkWhenVisible = async (force = false) => {
      if (!force && pix.id.startsWith('onix_') && Date.now() - startedAt >= 12 * 60_000) return;
      if (!active || document.hidden || checkingStatus || pollConfirmedRef.current) return;
      checkingStatus = true;
      clearScheduledPoll();
      try {
        await checkStatus(pix.id);
      } finally {
        checkingStatus = false;
        // Nexus conserva a consulta anterior; Onix limita o ciclo e oferece verificação manual.
        if (active && !document.hidden && !pollConfirmedRef.current && (!pix.id.startsWith('onix_') || Date.now() - startedAt < 12 * 60_000)) {
          const delay = getPixPollingDelay(Date.now() - startedAt, pix.id);
          pollRef.current = window.setTimeout(() => {
            pollRef.current = null;
            void checkWhenVisible();
          }, delay);
        }
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        clearScheduledPoll();
      } else {
        // Retornou do aplicativo do banco: confirma imediatamente.
        clearScheduledPoll();
        void checkWhenVisible(true);
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    void checkWhenVisible();
    return () => {
      active = false;
      clearScheduledPoll();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [pix?.id, approved]);

  const createPix = async () => {
    if (creating || pix || !parentPaymentId || !sessionId) return;
    setCreating(true);
    setError('');
    logTrackedEvent('ProtectionPayClicked');
    trackEventDual('InitiateCheckout', PROTECTION_META, 'protection_checkout_' + parentPaymentId, false);
    try {
      const response = await fetch('/api/protection-pix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create',
          meta: getMetaTrackingContext(),
          parent_payment_id: parentPaymentId,
          session_id: sessionId,
        }),
      });
      const data = await response.json();
      if (!response.ok || !data?.id || !data?.qr_code) {
        setError(data?.error || 'Não foi possível gerar o PIX da proteção.');
        return;
      }
      setPix({
        id: String(data.id),
        qr_code: String(data.qr_code || ''),
        qr_code_base64: String(data.qr_code_base64 || ''),
      });
      logTrackedEvent('ProtectionPixGenerated');
      trackEventDual('Lead', PROTECTION_META, 'protection_lead_' + String(data.id), false);
    } catch {
      setError('Erro de conexão ao gerar o PIX. Tente novamente.');
    } finally {
      setCreating(false);
    }
  };

  const copyPix = async () => {
    if (!pix?.qr_code) return;
    try {
      await navigator.clipboard.writeText(pix.qr_code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Não foi possível copiar automaticamente. Selecione o código abaixo.');
    }
  };

  return (
    <div className="h-[100dvh] overflow-y-auto bg-black/80 flex items-start sm:items-center justify-center p-3 overscroll-contain">
      <div className="w-full max-w-[470px] bg-white rounded-2xl shadow-2xl p-5 sm:p-6 text-gray-900 my-3 sm:my-0">
        <div className="text-center">
          <div className="inline-flex items-center gap-2 font-black text-xl uppercase">
            <LockKeyhole className="text-amber-500" size={28} />
            Proteção do Grupo
          </div>
          <div className="mt-4 text-center text-sm sm:text-[15px] leading-relaxed text-gray-500 font-bold">
            <p>Seu acesso já foi reservado.</p>
            <p className="mt-1">É só essa taxa de proteção, amor. Paga uma vez e já entra no grupo, <span className="underline underline-offset-2">sem mais nenhuma cobrança</span>. 💚</p>
          </div>
        </div>

        <div className="mt-5 rounded-2xl border border-green-200 bg-green-50 p-4 flex items-center gap-3">
          <div className="w-11 h-11 rounded-full bg-[#16A349] text-white grid place-items-center shrink-0">
            <Check size={25} />
          </div>
          <div className="min-w-0">
            <div className="font-bold text-[#15803d]">Pagamento confirmado</div>
            <div className="text-3xl font-black text-[#16A349]">R$ 19,90</div>
            <span className="inline-block mt-1 px-3 py-1 rounded-md bg-green-100 text-[#15803d] text-xs font-black">CONCLUÍDO</span>
          </div>
        </div>

        <div className="mt-4 rounded-2xl border border-gray-200 bg-gray-50 p-4 flex items-center gap-3">
          <ShieldCheck size={42} className="text-gray-500 shrink-0" />
          <div>
            <div className="font-black text-lg">Proteção do Grupo</div>
            <div className="text-4xl font-black mt-1">R$ 7,90</div>
          </div>
        </div>

        {!pix && !approved && (
          <button
            type="button"
            onClick={() => void createPix()}
            disabled={creating || !parentPaymentId || !sessionId}
            className="w-full mt-5 bg-[#16A349] text-white py-4 rounded-xl font-black text-base flex items-center justify-center gap-2 disabled:opacity-50 active:scale-[0.99]"
          >
            {creating ? <><Loader2 className="animate-spin" size={20}/> GERANDO PIX...</> : 'ADICIONAR PROTEÇÃO · R$ 7,90'}
          </button>
        )}

        {pix && !approved && (
          <div className="mt-4">
            <p className="text-center font-bold text-sm mb-2">PIX da Proteção do Grupo</p>
            {pix.qr_code_base64 && (
              <img src={pix.qr_code_base64} alt="QR Code PIX" className="w-36 h-36 sm:w-44 sm:h-44 mx-auto object-contain" />
            )}
            <p className="mt-2 mb-1 text-center text-[11px] font-semibold text-gray-500">PIX Copia e Cola</p>
            <div className="bg-gray-100 border rounded-lg p-2 text-[10px] leading-snug text-gray-700 break-all max-h-16 overflow-y-auto">
              {pix.qr_code}
            </div>
            <button
              type="button"
              onClick={() => void copyPix()}
              className="w-full mt-2 bg-[#16A349] text-white py-3 rounded-xl font-bold text-sm flex items-center justify-center gap-2"
            >
              {copied ? <><Check size={18}/> CÓDIGO COPIADO</> : <><Copy size={18}/> COPIAR CÓDIGO PIX</>}
            </button>
            <div className="mt-2 flex items-center justify-center gap-2 text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-2 text-xs font-medium">
              <Loader2 size={14} className="animate-spin" /> Aguardando confirmação...
            </div>
            {pix.id.startsWith('onix_') && <button type="button" className="w-full mt-2 text-sm font-bold text-green-700" onClick={() => void checkStatus(pix.id,true)}>Já paguei · verificar</button>}
          </div>
        )}

        {approved && (
          <div className="mt-5 text-center bg-green-50 border border-green-200 rounded-xl p-4">
            <Check className="mx-auto text-[#16A349]" size={30} />
            <div className="font-black text-[#15803d] mt-2">Pagamento confirmado</div>
            <div className="text-sm text-gray-500 mt-1">{isRedirecting ? 'Abrindo sua entrega...' : 'Sua proteção foi adicionada.'}</div>
          </div>
        )}

        {!approved && (
          <button
            type="button"
            onClick={() => { logTrackedEvent('ProtectionSkipped'); void goToDelivery(); }}
            disabled={isRedirecting || !parentPaymentId || !sessionId}
            className="block mx-auto mt-4 text-xs text-gray-500 underline underline-offset-4 disabled:opacity-50"
          >
            
          </button>
        )}

        {error && <p className="mt-4 text-center text-sm text-red-600">{error}</p>}
      </div>
    </div>
  );
}
