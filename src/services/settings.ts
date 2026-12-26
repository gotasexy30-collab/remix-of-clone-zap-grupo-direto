import { supabase } from '@/integrations/supabase/client';

// ---------- Public (whitelisted keys only) ----------
// Espelha a lista pública da política RLS; nenhuma credencial entra no cache.
const PUBLIC_KEYS = ['redirect_mobile_url', 'redirect_desktop_url', 'chat_profile_name',
  'chat_profile_photo', 'chat_location_image', 'meta_pixel_id', 'pix_tutorial_video_url'];
const PUBLIC_TTL = 30_000;
let publicCache: { values: Record<string, string>; expiresAt: number } | null = null;
let publicRequest: Promise<Record<string, string> | null> | null = null;
let generation = 0;

async function loadPublicSettings(): Promise<Record<string, string> | null> {
  if (publicCache && publicCache.expiresAt > Date.now()) return publicCache.values;
  if (publicRequest) return publicRequest;
  const currentGeneration = generation;
  const request = (async () => {
    const { data, error } = await supabase.from('app_settings').select('key,value').in('key', PUBLIC_KEYS);
    if (error) return null; // falha não é armazenada
    const values: Record<string, string> = {};
    for (const row of data || []) if (PUBLIC_KEYS.includes(row.key)) values[row.key] = row.value;
    if (generation !== currentGeneration) return null;
    publicCache = { values, expiresAt: Date.now() + PUBLIC_TTL };
    return values;
  })();
  publicRequest = request;
  try { return await request; }
  finally { if (publicRequest === request) publicRequest = null; }
}
export async function getSetting(key: string): Promise<string | null> {
  if (PUBLIC_KEYS.includes(key)) {
    const values = await loadPublicSettings();
    if (values) return values[key] ?? null;
  }
  // Chaves fora da lista ou falha do lote continuam no caminho original.
  const { data } = await supabase
    .from('app_settings')
    .select('value')
    .eq('key', key)
    .maybeSingle();
  return data?.value ?? null;
}

export async function getAllSettings(): Promise<Record<string, string>> {
  const { data } = await supabase.from('app_settings').select('key, value');
  const settings: Record<string, string> = {};
  if (data) {
    data.forEach(row => { settings[row.key] = row.value; });
  }
  return settings;
}

// ---------- Admin (Direct Database Access) ----------
export async function adminGetAllSettings(): Promise<Record<string, string>> {
  const { data } = await supabase.from('app_settings').select('key, value');
  const settings: Record<string, string> = {};
  if (data) {
    data.forEach(row => { settings[row.key] = row.value; });
  }
  return settings;
}

export async function setSetting(key: string, value: string): Promise<void> {
  const { error } = await supabase
    .from('app_settings')
    .upsert({ key, value }, { onConflict: 'key' });

  if (error) {
    console.error(`Error saving setting ${key}:`, error);
    throw error;
  }
  generation++;
  publicCache = null;
  publicRequest = null;
}

// Função legada intencionalmente desativada: senhas só devem ser validadas
// pelo signInWithPassword do Supabase Auth, nunca no cliente.
export async function verifyAdminPassword(_password: string): Promise<boolean> {
  return false;
}
