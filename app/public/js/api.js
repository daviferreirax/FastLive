import { QUALITIES } from './utils.js';

export const STORAGE_NAME = 'fastlive-name';
export const STORAGE_VOLUME = 'fastlive-volume';
export const STORAGE_QUALITY = 'fastlive-quality';

export function readStorage(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writeStorage(key, value) {
  try { localStorage.setItem(key, String(value)); } catch {}
}

export function preferredQuality() {
  const saved = readStorage(STORAGE_QUALITY);
  return QUALITIES[saved] ? saved : '1080';
}

export function savePreferredQuality(quality) {
  if (QUALITIES[quality]) writeStorage(STORAGE_QUALITY, quality);
}

// Por padrão o LiveKit fica no mesmo domínio do site (o Caddy encaminha /rtc).
export function livekitUrl(url) {
  if (url) return url;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
}

// Servidores TURN extras (Cloudflare), quando o servidor fornece.
export function connectOptions(session) {
  return session.iceServers?.length ? { rtcConfig: { iceServers: session.iceServers } } : {};
}

export async function api(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Algo deu errado.'), { status: res.status });
  return data;
}

export async function fetchStatus() {
  const res = await fetch('/api/status', { cache: 'no-store' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Algo deu errado.'), { status: res.status });
  return data;
}
