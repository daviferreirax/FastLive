// FastLive: site + emissor de tokens do LiveKit.
// O vídeo não passa por aqui: vai do navegador de quem transmite para o LiveKit,
// e do LiveKit para quem assiste.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AccessToken, RoomServiceClient, TrackSource } = require('livekit-server-sdk');

const VERSION = require('./package.json').version;
const PORT = Number(process.env.PORT || 3077);
const API_KEY = process.env.LIVEKIT_API_KEY;
const API_SECRET = process.env.LIVEKIT_API_SECRET;
// Endereço interno do LiveKit (para criar/encerrar salas).
const LIVEKIT_HTTP = process.env.LIVEKIT_HTTP_URL || 'http://127.0.0.1:7880';
// Endereço que o navegador usa. Vazio = mesmo domínio do site (o Caddy encaminha /rtc).
const LIVEKIT_PUBLIC_URL = process.env.LIVEKIT_PUBLIC_URL || '';
const MAX_VIEWERS = Number(process.env.MAX_VIEWERS || 5);
// Quantas telas podem estar no ar ao mesmo tempo, contando a de quem criou a sala.
// 1 = somente o anfitrião transmite; valores maiores liberam convidados também.
const MAX_SCREENS = Math.max(1, Number(process.env.MAX_SCREENS || 3));
// Apelido opcional do link público; a sala LiveKit continua usando um código aleatório.
const STATIC_WATCH_SLUG = String(process.env.STATIC_WATCH_SLUG || '').trim().toLowerCase();
if (STATIC_WATCH_SLUG && !/^[a-z0-9]{1,32}$/.test(STATIC_WATCH_SLUG)) {
  console.error('STATIC_WATCH_SLUG deve ter de 1 a 32 letras ou números.');
  process.exit(1);
}

for (const [name, value] of Object.entries({ LIVEKIT_API_KEY: API_KEY, LIVEKIT_API_SECRET: API_SECRET })) {
  if (!value) { console.error(`Falta a variável ${name} (veja o arquivo .env)`); process.exit(1); }
}

const rooms = new RoomServiceClient(LIVEKIT_HTTP, API_KEY, API_SECRET);
const PUBLIC_DIR = path.join(__dirname, 'public');
const LK_CLIENT = require.resolve('livekit-client'); // dist/livekit-client.umd.js
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const HOST_ID = 'host';

// Uma única sala ativa por vez. A sala só é criada quando alguém inicia a transmissão.
let current = null; // { room, hostSecret, startedAt, hostLeft }
const HOST_START_GRACE_MS = 15_000;
let sessionQueue = Promise.resolve();

function isStarting(session) {
  return Boolean(session && !session.hostLeft && Date.now() - session.startedAt < HOST_START_GRACE_MS);
}

function serializeSession(operation) {
  const result = sessionQueue.then(operation);
  sessionQueue = result.catch(() => {});
  return result;
}

// Chave que prova que quem pede para transmitir é mesmo aquele espectador.
function viewerKey(room, identity) {
  return crypto.createHmac('sha256', API_SECRET).update(`${room}:${identity}`).digest('hex');
}
function checkViewerKey(room, identity, key) {
  const a = Buffer.from(viewerKey(room, String(identity || '')));
  const b = Buffer.from(String(key || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function newCode() {
  return Array.from(crypto.randomBytes(8), b => ALPHABET[b % ALPHABET.length]).join('');
}

function isBroadcaster(p, ignoreHost = false) {
  if (ignoreHost && p.identity === HOST_ID) return false;
  return Boolean(
    p.permission?.canPublish ||
    p.tracks?.some(t => t.source === TrackSource.SCREEN_SHARE)
  );
}

// A transmissão atual ainda está no ar? (anfitrião presente ou algum convidado transmitindo)
async function isLive(room, ignoreHost = false) {
  try {
    const list = await rooms.listParticipants(room);
    return list.some(p => (!ignoreHost && p.identity === HOST_ID) || isBroadcaster(p, ignoreHost));
  } catch {
    return false;
  }
}

// Encerra a sala se não houver mais anfitrião ativo/inicializando nem ninguém transmitindo.
async function maybeCloseAbandonedRoom(room) {
  if (!current || current.room !== room) return false;
  const starting = isStarting(current);
  let list;
  try {
    list = await rooms.listParticipants(room);
  } catch {
    if (starting) return false;
    current = null;
    return true;
  }
  const hostPresent = !current.hostLeft && list.some(p => p.identity === HOST_ID);
  const anyBroadcaster = list.some(p => isBroadcaster(p, current.hostLeft));
  if (hostPresent || starting || anyBroadcaster) return false;
  await rooms.deleteRoom(room).catch(() => {});
  current = null;
  return true;
}

// TURN do Cloudflare (opcional): necessário quando a internet da casa usa CGNAT
// no IPv4 (ex.: Starlink). Quem consegue conexão direta continua direto.
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID;
const CF_TURN_API_TOKEN = process.env.CF_TURN_API_TOKEN;
let turnCache = null; // { iceServers, expires }

async function iceServers() {
  if (!CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) return undefined;
  if (turnCache && Date.now() < turnCache.expires) return turnCache.iceServers;
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${CF_TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CF_TURN_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 86400 }),
    });
    if (!res.ok) throw new Error(`Cloudflare respondeu ${res.status}`);
    const data = await res.json();
    // O Cloudflare recomenda tirar a porta 53 nos navegadores (costuma ser bloqueada).
    const servers = [].concat(data.iceServers || []).map(srv => ({
      ...srv,
      urls: [].concat(srv.urls).filter(u => !/:53(\?|$)/.test(u)),
    })).filter(srv => srv.urls.length);
    // As credenciais valem 24 h; renova a cada 12 h.
    turnCache = { iceServers: servers, expires: Date.now() + 12 * 3600_000 };
    return servers;
  } catch (err) {
    console.error('Não foi possível obter o TURN do Cloudflare:', err.message);
    return undefined;
  }
}

async function token(room, identity, name, grant) {
  const at = new AccessToken(API_KEY, API_SECRET, { identity, name, ttl: '12h' });
  at.addGrant({ room, roomJoin: true, ...grant });
  return at.toJwt();
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 10_000) { reject(new Error('corpo grande demais')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

async function createHostSession() {
  const room = newCode();
  await rooms.createRoom({ name: room, maxParticipants: MAX_VIEWERS + 1, emptyTimeout: 60, departureTimeout: 20 });
  current = { room, hostSecret: crypto.randomBytes(16).toString('hex'), startedAt: Date.now(), hostLeft: false };
  const jwt = await token(room, HOST_ID, 'Anfitrião', { canPublish: true, canSubscribe: true, canPublishData: false });
  return { role: 'host', room, watchCode: STATIC_WATCH_SLUG || room, token: jwt, url: LIVEKIT_PUBLIC_URL, iceServers: await iceServers(), hostSecret: current.hostSecret, maxViewers: MAX_VIEWERS, maxScreens: MAX_SCREENS };
}

async function createViewerSession(room, name, hostLive = true) {
  const list = await rooms.listParticipants(room);
  if (list.filter(p => p.identity !== HOST_ID).length >= MAX_VIEWERS) {
    const err = new Error(`A sala está cheia (máximo de ${MAX_VIEWERS} pessoas assistindo).`);
    err.status = 403;
    throw err;
  }
  const displayName = String(name || '').trim().slice(0, 24) || 'Alguém';
  const identity = `v-${crypto.randomBytes(6).toString('hex')}`;
  const jwt = await token(room, identity, displayName, { canPublish: false, canSubscribe: true, canPublishData: false });
  return { role: 'viewer', room, hostLive, token: jwt, url: LIVEKIT_PUBLIC_URL, iceServers: await iceServers(), identity, key: viewerKey(room, identity), maxViewers: MAX_VIEWERS, maxScreens: MAX_SCREENS };
}

async function activeRoomSession(name) {
  if (!current) return null;
  const hostLive = await isLive(current.room, current.hostLeft);
  const starting = isStarting(current);
  if (hostLive || starting) return createViewerSession(current.room, name, hostLive);
  await rooms.deleteRoom(current.room).catch(() => {});
  current = null;
  return null;
}

// Consulta se já existe transmissão no ar sem criar sala nem reservar vaga antecipadamente.
async function enter(req, res) {
  const body = await readBody(req);
  const session = await serializeSession(async () => (
    (await activeRoomSession(body.name)) || { role: 'idle', maxViewers: MAX_VIEWERS, maxScreens: MAX_SCREENS }
  ));
  json(res, 200, session);
}

// Cria a sala atomicamente quando alguém realmente inicia a transmissão (ou entra como convidado se outra pessoa acabou de iniciar).
async function start(req, res) {
  const body = await readBody(req);
  const session = await serializeSession(async () => (
    (await activeRoomSession(body.name)) || createHostSession()
  ));
  json(res, 200, session);
}

// Mantido para encerrar com segurança abas antigas ainda rodando o cliente anterior.
async function heartbeat(req, res) {
  await readBody(req).catch(() => {});
  json(res, 403, { error: 'Sessão desatualizada. Atualize a página.' });
}

// POST /api/stop { room, hostSecret }
async function stop(req, res) {
  const body = await readBody(req);
  const result = await serializeSession(async () => {
    if (!current || current.hostLeft || !current.hostSecret || body.room !== current.room || body.hostSecret !== current.hostSecret) {
      return { status: 403, body: { error: 'Não autorizado.' } };
    }
    const list = await rooms.listParticipants(current.room).catch(() => []);
    const otherBroadcaster = list.some(p => isBroadcaster(p, true));
    if (otherBroadcaster) {
      current.hostLeft = true;
      current.hostSecret = null;
      return { status: 200, body: { ok: true, keptAlive: true } };
    }
    await rooms.deleteRoom(current.room).catch(() => {});
    current = null;
    return { status: 200, body: { ok: true, keptAlive: false } };
  });
  json(res, result.status, result.body);
}

// POST /api/watch { room, name } -> { token, url }
async function watch(req, res) {
  const body = await readBody(req);
  const requested = String(body.room || '').toLowerCase();
  const room = STATIC_WATCH_SLUG && requested === STATIC_WATCH_SLUG ? current?.room : requested;
  if (!current || room !== current.room || !await isLive(room, current.hostLeft)) {
    return json(res, 404, { error: 'Essa transmissão não está no ar.' });
  }
  // Quem assiste entra sem poder publicar; /api/share libera a publicação por tela.
  json(res, 200, await createViewerSession(room, body.name, true));
}

const SHARE_SOURCES = [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO, TrackSource.MICROPHONE];
function setCanPublish(room, identity, canPublish) {
  return rooms.updateParticipant(room, identity, undefined, {
    canPublish, canSubscribe: true, canPublishData: false, canPublishSources: canPublish ? SHARE_SOURCES : [],
  });
}

// Pedidos de transmitir são atendidos um de cada vez, para dois não passarem do limite juntos.
let shareQueue = Promise.resolve();

// POST /api/share { room, identity, key } -> { ok }  libera quem assiste para transmitir a tela
async function share(req, res) {
  const body = await readBody(req);
  const room = String(body.room || '');
  if (MAX_SCREENS <= 1) return json(res, 403, { error: 'Nesta sala só quem criou a transmissão pode compartilhar a tela.' });
  if (!current || room !== current.room || !checkViewerKey(room, body.identity, body.key)) return json(res, 403, { error: 'Não autorizado.' });
  const run = shareQueue.then(async () => {
    const list = await rooms.listParticipants(room);
    const me = list.find(p => p.identity === body.identity);
    if (!me) return [404, { error: 'Você não está mais na sala.' }];
    if (me.permission?.canPublish) return [200, { ok: true }];
    if (list.filter(p => p.permission?.canPublish).length >= MAX_SCREENS) {
      return [409, { error: `Já tem ${MAX_SCREENS} telas no ar. Espere alguém parar de transmitir.` }];
    }
    await setCanPublish(room, me.identity, true);
    return [200, { ok: true }];
  });
  shareQueue = run.catch(() => {});
  const [status, result] = await run;
  json(res, status, result);
}

// POST /api/unshare { room, identity, key }  devolve a vaga de tela
async function unshare(req, res) {
  const body = await readBody(req);
  const room = String(body.room || '');
  if (!current || room !== current.room || !checkViewerKey(room, body.identity, body.key)) return json(res, 403, { error: 'Não autorizado.' });
  await setCanPublish(room, String(body.identity), false).catch(() => {});
  await serializeSession(() => maybeCloseAbandonedRoom(room));
  json(res, 200, { ok: true });
}

function serveFile(res, file) {
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end('Não encontrado'); return; }
    // no-cache: o navegador (e o Cloudflare) sempre confere se há versão nova.
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const routes = { '/api/enter': enter, '/api/start': start, '/api/heartbeat': heartbeat, '/api/stop': stop, '/api/watch': watch, '/api/share': share, '/api/unshare': unshare };

// /rtc é a sinalização do LiveKit. O site repassa essas conexões para ele, assim
// tudo funciona por uma porta só (útil atrás de Cloudflare Tunnel ou outro proxy).
const LK = new URL(LIVEKIT_HTTP);
const isRtc = pathname => pathname === '/rtc' || pathname.startsWith('/rtc/');

function proxyRtc(req, res) {
  const upstream = http.request({ host: LK.hostname, port: LK.port, method: req.method, path: req.url, headers: req.headers }, up => {
    res.writeHead(up.statusCode, up.headers);
    up.pipe(res);
  });
  upstream.on('error', () => json(res, 502, { error: 'Servidor de vídeo indisponível.' }));
  req.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (isRtc(pathname)) return proxyRtc(req, res);
  try {
    if (routes[pathname]) {
      if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' });
      return await routes[pathname](req, res);
    }
    if (pathname === '/healthz') return json(res, 200, { ok: true, version: VERSION });
    if (pathname === '/vendor/livekit-client.js') return serveFile(res, LK_CLIENT);
    // A raiz (/), links antigos /assistir/<codigo> e qualquer outra rota abrem o app
    const file = path.normalize(path.join(PUBLIC_DIR, pathname));
    if (file.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return serveFile(res, file);
    serveFile(res, path.join(PUBLIC_DIR, 'index.html'));
  } catch (err) {
    if (err.status) json(res, err.status, { error: err.message });
    else { console.error(err); json(res, 500, { error: 'Erro no servidor. Tente de novo.' }); }
  }
});

server.on('upgrade', (req, socket, head) => {
  if (!isRtc(new URL(req.url, 'http://x').pathname)) { socket.destroy(); return; }
  const upstream = net.connect(Number(LK.port), LK.hostname, () => {
    const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

// Quando a janela inicial de criação já passou (ou o anfitrião já saiu), verifica
// periodicamente se ainda há alguém transmitindo; se o último transmissor cair sem
// chamar /api/stop ou /api/unshare, encerra a sala assim que o LiveKit o remover.
setInterval(() => {
  if (!current) return;
  const room = current.room;
  if (isStarting(current)) return;
  serializeSession(() => maybeCloseAbandonedRoom(room)).catch(err => console.error('Erro ao verificar sala ativa:', err));
}, 5_000).unref();

server.listen(PORT, () => console.log(`FastLive ${VERSION} rodando na porta ${PORT}`));
