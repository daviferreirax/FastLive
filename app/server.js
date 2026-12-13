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
const PUBLIC_DIR = path.join(__dirname, 'public');
const LK_CLIENT = require.resolve('livekit-client'); // dist/livekit-client.umd.js
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "connect-src 'self' ws: wss: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy': CSP,
};
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const HOST_ID = 'host';
const SHARE_SOURCES = [TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO, TrackSource.MICROPHONE];

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function newCode() {
  return Array.from(crypto.randomBytes(8), b => ALPHABET[b % ALPHABET.length]).join('');
}

function sanitizeName(name, fallback) {
  return String(name || '').trim().slice(0, 24) || fallback;
}

function parseRoomOwner(metadata) {
  if (!metadata) return null;
  try {
    const parsed = JSON.parse(metadata);
    return typeof parsed?.owner === 'string' ? parsed.owner : null;
  } catch {
    return null;
  }
}

function formatRawHeaders(rawHeaders) {
  const lines = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  }
  return lines.join('\r\n');
}

function weakEtag(stat) {
  return `W/"${stat.size}-${Math.floor(stat.mtimeMs).toString(36)}"`;
}

function createApp(options = {}) {
  const port = Number(options.port ?? process.env.PORT ?? 3077);
  const apiKey = options.apiKey ?? process.env.LIVEKIT_API_KEY;
  const apiSecret = options.apiSecret ?? process.env.LIVEKIT_API_SECRET;
  const livekitHttp = options.livekitHttp ?? process.env.LIVEKIT_HTTP_URL ?? 'http://127.0.0.1:7880';
  const livekitPublicUrl = options.livekitPublicUrl ?? process.env.LIVEKIT_PUBLIC_URL ?? '';
  const maxViewers = Math.max(1, Number(options.maxViewers ?? process.env.MAX_VIEWERS ?? 5));
  const maxScreens = Math.max(1, Number(options.maxScreens ?? process.env.MAX_SCREENS ?? 3));
  const cfTurnKeyId = options.cfTurnKeyId ?? process.env.CF_TURN_KEY_ID;
  const cfTurnApiToken = options.cfTurnApiToken ?? process.env.CF_TURN_API_TOKEN;
  const turnTimeoutMs = options.turnTimeoutMs ?? 5_000;
  const hostStartGraceMs = options.hostStartGraceMs ?? 15_000;
  const pendingViewerTtlMs = options.pendingViewerTtlMs ?? 10_000;
  const roomOwner = options.roomOwner ?? process.env.ROOM_OWNER ?? `fastlive:${port}`;
  const now = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl ?? global.fetch;
  const rooms = options.rooms ?? new RoomServiceClient(livekitHttp, apiKey, apiSecret);
  const rateLimits = {
    status: 120,
    enter: 60,
    action: 30,
    windowMs: 60_000,
    ...(options.rateLimits || {}),
  };

  // Uma única sala ativa por vez neste app. Todas as mutações de estado da sala
  // passam por sessionQueue para evitar condições de corrida entre stop/share/unshare.
  let current = null; // { room, hostSecret, startedAt, hostLeft, hostReshared }
  let sessionQueue = Promise.resolve();
  let turnCache = null; // { iceServers, expires }
  let turnPromise = null;
  const rateBuckets = new Map();
  // Reservas curtas de vaga entre a emissão do token e a conexão WebSocket no LiveKit.
  const pendingViewers = new Map(); // identity -> { room, expiresAt }

  function clearCurrent() {
    current = null;
    pendingViewers.clear();
  }

  function isStarting(session) {
    return Boolean(session && !session.hostLeft && now() - session.startedAt < hostStartGraceMs);
  }

  function serializeSession(operation) {
    const result = sessionQueue.then(operation);
    sessionQueue = result.catch(() => {});
    return result;
  }

  function viewerKey(room, identity) {
    return crypto.createHmac('sha256', apiSecret).update(`${room}:${identity}`).digest('hex');
  }

  function checkViewerKey(room, identity, key) {
    return safeEqual(viewerKey(room, String(identity || '')), key);
  }

  function isBroadcaster(p, session) {
    if (p.identity === HOST_ID && session?.hostLeft && !session?.hostReshared) return false;
    return Boolean(
      p.permission?.canPublish ||
      p.tracks?.some(t => t.source === TrackSource.SCREEN_SHARE)
    );
  }

  function prunePendingViewers(room, participants = []) {
    const ts = now();
    const connected = new Set(participants.map(p => p.identity));
    let pendingCount = 0;
    for (const [identity, entry] of pendingViewers) {
      if (entry.room !== room || ts >= entry.expiresAt || connected.has(identity)) {
        pendingViewers.delete(identity);
      } else {
        pendingCount += 1;
      }
    }
    return pendingCount;
  }

  function clientIp(req) {
    const remote = req.socket?.remoteAddress || 'unknown';
    // Só confia em X-Forwarded-For vindo de proxy local (Caddy/cloudflared na própria máquina)
    // e usa o último endereço da cadeia, adicionado pelo proxy confiável.
    if (isLoopback(remote)) {
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        const parts = xff.split(',').map(s => s.trim()).filter(Boolean);
        if (parts.length) return parts[parts.length - 1];
      }
    }
    return remote;
  }

  function checkRateLimit(req, bucketName) {
    const limit = rateLimits[bucketName];
    if (!limit || limit <= 0) return { allowed: true };
    const ts = now();
    const key = `${clientIp(req)}:${bucketName}`;
    let entry = rateBuckets.get(key);
    if (!entry || ts >= entry.resetAt) {
      entry = { count: 0, resetAt: ts + rateLimits.windowMs };
      rateBuckets.set(key, entry);
    }
    entry.count += 1;
    if (rateBuckets.size > 1000) {
      for (const [k, v] of rateBuckets) {
        if (ts >= v.resetAt) rateBuckets.delete(k);
      }
    }
    if (entry.count > limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - ts) / 1000)) };
    }
    return { allowed: true };
  }

  async function inspectSession(session) {
    if (!session) return { active: false };
    const starting = isStarting(session);
    let list;
    try {
      list = await rooms.listParticipants(session.room);
    } catch {
      if (starting) return { active: true, hostLive: false, starting: true, participants: [] };
      if (current === session) clearCurrent();
      return { active: false };
    }
    const hostPresent = !session.hostLeft && list.some(p => p.identity === HOST_ID);
    const anyBroadcaster = list.some(p => isBroadcaster(p, session));
    const hostLive = hostPresent || anyBroadcaster;
    if (!hostLive && !starting) {
      await rooms.deleteRoom(session.room).catch(() => {});
      if (current === session) clearCurrent();
      return { active: false };
    }
    return { active: true, hostLive, starting, participants: list };
  }

  async function maybeCloseAbandonedRoom(room) {
    if (!current || current.room !== room) return false;
    const state = await inspectSession(current);
    return !state.active;
  }

  // TURN do Cloudflare (opcional): executado fora da fila de sessão e com timeout.
  async function iceServers() {
    if (!cfTurnKeyId || !cfTurnApiToken) return undefined;
    if (turnCache && now() < turnCache.expires) return turnCache.iceServers;
    if (turnPromise) return turnPromise;
    turnPromise = (async () => {
      try {
        const res = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${cfTurnKeyId}/credentials/generate-ice-servers`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfTurnApiToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: 86400 }),
          signal: AbortSignal.timeout(turnTimeoutMs),
        });
        if (!res.ok) throw new Error(`Cloudflare respondeu ${res.status}`);
        const data = await res.json();
        // O Cloudflare recomenda tirar a porta 53 nos navegadores (costuma ser bloqueada).
        const servers = [].concat(data.iceServers || []).map(srv => ({
          ...srv,
          urls: [].concat(srv.urls).filter(u => !/:53(\?|$)/.test(u)),
        })).filter(srv => srv.urls.length);
        // As credenciais valem 24 h; renova a cada 12 h.
        turnCache = { iceServers: servers, expires: now() + 12 * 3600_000 };
        return servers;
      } catch (err) {
        console.error('Não foi possível obter o TURN do Cloudflare:', err.message);
        return undefined;
      } finally {
        turnPromise = null;
      }
    })();
    return turnPromise;
  }

  async function token(room, identity, name, grant) {
    const at = new AccessToken(apiKey, apiSecret, { identity, name, ttl: '12h' });
    at.addGrant({ room, roomJoin: true, ...grant });
    return at.toJwt();
  }

  function json(res, status, body, extraHeaders = {}, headOnly = false) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(headOnly ? undefined : payload);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        if (err) reject(err);
        else resolve(val);
      };
      req.on('data', chunk => {
        size += chunk.length;
        if (size > 10_000) {
          req.destroy();
          const err = new Error('Corpo da requisição grande demais.');
          err.status = 413;
          finish(err);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (done) return;
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          finish(null, raw ? JSON.parse(raw) : {});
        } catch {
          const err = new Error('JSON inválido.');
          err.status = 400;
          finish(err);
        }
      });
      req.on('error', err => finish(err));
    });
  }

  async function createHostSession(name) {
    const room = newCode();
    const displayName = sanitizeName(name, 'Anfitrião');
    await rooms.createRoom({
      name: room,
      maxParticipants: maxViewers + 1,
      emptyTimeout: 60,
      departureTimeout: 20,
      metadata: JSON.stringify({ owner: roomOwner }),
    });
    pendingViewers.clear();
    current = {
      room,
      hostSecret: crypto.randomBytes(16).toString('hex'),
      startedAt: now(),
      hostLeft: false,
      hostReshared: false,
    };
    const jwt = await token(room, HOST_ID, displayName, { canPublish: true, canSubscribe: true, canPublishData: false });
    return {
      role: 'host',
      room,
      token: jwt,
      url: livekitPublicUrl,
      hostSecret: current.hostSecret,
      maxViewers,
      maxScreens,
    };
  }

  async function createViewerSession(room, name, hostLive, participants) {
    const list = participants ?? await rooms.listParticipants(room);
    const connectedViewers = list.filter(p => p.identity !== HOST_ID).length;
    const pendingCount = prunePendingViewers(room, list);
    if (connectedViewers + pendingCount >= maxViewers) {
      const err = new Error(`A sala está cheia (máximo de ${maxViewers} pessoas assistindo).`);
      err.status = 403;
      throw err;
    }
    const displayName = sanitizeName(name, 'Alguém');
    const identity = `v-${crypto.randomBytes(6).toString('hex')}`;
    const jwt = await token(room, identity, displayName, { canPublish: false, canSubscribe: true, canPublishData: false });
    pendingViewers.set(identity, { room, expiresAt: now() + pendingViewerTtlMs });
    return {
      role: 'viewer',
      room,
      hostLive,
      token: jwt,
      url: livekitPublicUrl,
      identity,
      key: viewerKey(room, identity),
      maxViewers,
      maxScreens,
    };
  }

  async function activeRoomSession(name) {
    if (!current) return null;
    const state = await inspectSession(current);
    if (!state.active) return null;
    return createViewerSession(current.room, name, state.hostLive, state.participants);
  }

  function setCanPublish(room, identity, canPublish) {
    return rooms.updateParticipant(room, identity, undefined, {
      canPublish,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: canPublish ? SHARE_SOURCES : [],
    });
  }

  // Reconcilia sala já existente deste mesmo ambiente no LiveKit após restart do container app.
  async function reconcileExistingRoom() {
    if (typeof rooms.listRooms !== 'function') return null;
    try {
      const list = await rooms.listRooms();
      for (const r of list || []) {
        if (parseRoomOwner(r.metadata) !== roomOwner) continue;
        const participants = await rooms.listParticipants(r.name).catch(() => []);
        const hasHost = participants.some(p => p.identity === HOST_ID);
        const hasBroadcaster = participants.some(p =>
          Boolean(p.permission?.canPublish || p.tracks?.some(t => t.source === TrackSource.SCREEN_SHARE))
        );
        if (!hasHost && !hasBroadcaster) continue;
        pendingViewers.clear();
        current = {
          room: r.name,
          hostSecret: null,
          startedAt: 0,
          hostLeft: !hasHost,
          hostReshared: false,
        };
        console.log(`FastLive reconciliou sala ativa no LiveKit: ${r.name} (${participants.length} participante(s)).`);
        return current;
      }
    } catch (err) {
      console.error('Não foi possível verificar salas existentes no LiveKit:', err.message);
    }
    return null;
  }

  // GET /api/status -> consulta leve para o lobby (sem gerar JWT nem consultar TURN).
  async function status(req, res) {
    const info = await serializeSession(async () => {
      if (!current) return { live: false, maxViewers, maxScreens };
      const state = await inspectSession(current);
      if (!state.active) return { live: false, maxViewers, maxScreens };
      const connectedViewers = state.participants.filter(p => p.identity !== HOST_ID).length;
      const pendingCount = prunePendingViewers(current.room, state.participants);
      const broadcasters = state.participants
        .filter(p => isBroadcaster(p, current))
        .map(p => p.name || (p.identity === HOST_ID ? 'Anfitrião' : 'Alguém'));
      const screens = state.participants.filter(p => p.tracks?.some(t => t.source === TrackSource.SCREEN_SHARE)).length;
      return {
        live: true,
        hostLive: state.hostLive,
        starting: state.starting,
        viewers: connectedViewers,
        maxViewers,
        screens,
        maxScreens,
        broadcasters,
        full: connectedViewers + pendingCount >= maxViewers,
      };
    });
    json(res, 200, info);
  }

  // POST /api/enter { name } -> entra como convidado se houver sala ativa, ou devolve idle.
  async function enter(req, res) {
    const body = await readBody(req);
    const session = await serializeSession(async () => (
      (await activeRoomSession(body.name)) || { role: 'idle', maxViewers, maxScreens }
    ));
    if (session.role === 'viewer') {
      session.iceServers = await iceServers();
    }
    json(res, 200, session);
  }

  // POST /api/start { name } -> cria a sala atomicamente ao iniciar transmissão (ou entra como convidado).
  async function start(req, res) {
    const body = await readBody(req);
    const session = await serializeSession(async () => (
      (await activeRoomSession(body.name)) || createHostSession(body.name)
    ));
    if (session.role === 'host' || session.role === 'viewer') {
      session.iceServers = await iceServers();
    }
    json(res, 200, session);
  }

  // Mantido para encerrar com segurança abas antigas ainda rodando o cliente anterior.
  async function heartbeat(req, res) {
    await readBody(req).catch(() => {});
    json(res, 403, { error: 'Sessão desatualizada. Atualize a página.' });
  }

  // POST /api/stop { room, hostSecret, stayWatching? }
  async function stop(req, res) {
    const body = await readBody(req);
    const result = await serializeSession(async () => {
      if (!current || current.hostLeft || !current.hostSecret || body.room !== current.room || !safeEqual(body.hostSecret, current.hostSecret)) {
        return { status: 403, body: { error: 'Não autorizado.' } };
      }
      const list = await rooms.listParticipants(current.room).catch(() => []);
      const otherBroadcaster = list.some(p => p.identity !== HOST_ID && isBroadcaster(p, current));
      if (otherBroadcaster) {
        const room = current.room;
        await setCanPublish(room, HOST_ID, false).catch(() => {});
        current.hostLeft = true;
        current.hostSecret = null;
        current.hostReshared = false;
        if (body.stayWatching) {
          return {
            status: 200,
            body: { ok: true, keptAlive: true, identity: HOST_ID, key: viewerKey(room, HOST_ID) },
          };
        }
        return { status: 200, body: { ok: true, keptAlive: true } };
      }
      await rooms.deleteRoom(current.room).catch(() => {});
      clearCurrent();
      return { status: 200, body: { ok: true, keptAlive: false } };
    });
    json(res, result.status, result.body);
  }

  // POST /api/share { room, identity, key } -> libera quem assiste para transmitir a tela.
  async function share(req, res) {
    const body = await readBody(req);
    const room = String(body.room || '');
    if (maxScreens <= 1) return json(res, 403, { error: 'Nesta sala só quem criou a transmissão pode compartilhar a tela.' });
    const [statusCode, result] = await serializeSession(async () => {
      if (!current || room !== current.room || !checkViewerKey(room, body.identity, body.key)) {
        return [403, { error: 'Não autorizado.' }];
      }
      const list = await rooms.listParticipants(room);
      const me = list.find(p => p.identity === body.identity);
      if (!me) return [404, { error: 'Você não está mais na sala.' }];
      if (me.permission?.canPublish) {
        if (me.identity === HOST_ID) current.hostReshared = true;
        return [200, { ok: true }];
      }
      if (list.filter(p => p.permission?.canPublish).length >= maxScreens) {
        return [409, { error: `Já tem ${maxScreens} telas no ar. Espere alguém parar de transmitir.` }];
      }
      await setCanPublish(room, me.identity, true);
      if (me.identity === HOST_ID) current.hostReshared = true;
      return [200, { ok: true }];
    });
    json(res, statusCode, result);
  }

  // POST /api/unshare { room, identity, key } -> devolve a vaga de tela.
  async function unshare(req, res) {
    const body = await readBody(req);
    const room = String(body.room || '');
    const identity = String(body.identity || '');
    const [statusCode, result] = await serializeSession(async () => {
      if (!current || room !== current.room || !checkViewerKey(room, identity, body.key)) {
        return [403, { error: 'Não autorizado.' }];
      }
      await setCanPublish(room, identity, false).catch(() => {});
      if (identity === HOST_ID && current?.room === room) current.hostReshared = false;
      await maybeCloseAbandonedRoom(room);
      return [200, { ok: true }];
    });
    json(res, statusCode, result);
  }

  async function serveFile(req, res, file, preStat = null) {
    try {
      const stat = preStat || await fs.promises.stat(file);
      const etag = weakEtag(stat);
      const commonHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        ETag: etag,
      };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, commonHeaders);
        res.end();
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...commonHeaders, 'Content-Length': String(stat.size) });
        res.end();
        return;
      }
      const data = await fs.promises.readFile(file);
      res.writeHead(200, { ...commonHeaders, 'Content-Length': String(data.length) });
      res.end(data);
    } catch {
      res.writeHead(404, SECURITY_HEADERS).end('Não encontrado');
    }
  }

  const postRoutes = {
    '/api/enter': { handler: enter, bucket: 'enter' },
    '/api/start': { handler: start, bucket: 'action' },
    '/api/heartbeat': { handler: heartbeat, bucket: 'enter' },
    '/api/stop': { handler: stop, bucket: 'action' },
    '/api/share': { handler: share, bucket: 'action' },
    '/api/unshare': { handler: unshare, bucket: 'action' },
  };

  // /rtc é a sinalização do LiveKit. O site repassa essas conexões para ele, assim
  // tudo funciona por uma porta só (útil atrás de Cloudflare Tunnel ou outro proxy).
  const lkUrl = new URL(livekitHttp);
  const isRtc = pathname => pathname === '/rtc' || pathname.startsWith('/rtc/');

  function proxyRtc(req, res) {
    const upstream = http.request({ host: lkUrl.hostname, port: lkUrl.port, method: req.method, path: req.url, headers: req.headers }, up => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) json(res, 502, { error: 'Servidor de vídeo indisponível.' });
      else res.destroy();
    });
    req.pipe(upstream);
  }

  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (isRtc(pathname)) return proxyRtc(req, res);
    try {
      if (pathname === '/api/status') {
        if (req.method !== 'GET') return json(res, 405, { error: 'Use GET.' });
        const rl = checkRateLimit(req, 'status');
        if (!rl.allowed) return json(res, 429, { error: 'Muitas tentativas. Aguarde alguns segundos e tente novamente.' }, { 'Retry-After': String(rl.retryAfter) });
        return await status(req, res);
      }
      if (postRoutes[pathname]) {
        if (req.method !== 'POST') return json(res, 405, { error: 'Use POST.' });
        const rl = checkRateLimit(req, postRoutes[pathname].bucket);
        if (!rl.allowed) return json(res, 429, { error: 'Muitas tentativas. Aguarde alguns segundos e tente novamente.' }, { 'Retry-After': String(rl.retryAfter) });
        return await postRoutes[pathname].handler(req, res);
      }
      if (pathname === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Use GET.' });
        return json(res, 200, { ok: true, version: VERSION }, {}, req.method === 'HEAD');
      }
      if (pathname === '/vendor/livekit-client.js') return await serveFile(req, res, LK_CLIENT);
      // A raiz (/), links antigos /assistir/<codigo> e qualquer outra rota abrem o app.
      const file = path.normalize(path.join(PUBLIC_DIR, pathname));
      if (file.startsWith(PUBLIC_DIR + path.sep)) {
        const stat = await fs.promises.stat(file).catch(() => null);
        if (stat?.isFile()) return await serveFile(req, res, file, stat);
      }
      await serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
    } catch (err) {
      if (err.status) json(res, err.status, { error: err.message });
      else {
        console.error(err);
        json(res, 500, { error: 'Erro no servidor. Tente de novo.' });
      }
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 65_000;

  server.on('upgrade', (req, socket, head) => {
    if (!isRtc(new URL(req.url, 'http://x').pathname)) {
      socket.destroy();
      return;
    }
    const upstream = net.connect(Number(lkUrl.port), lkUrl.hostname, () => {
      const headers = formatRawHeaders(req.rawHeaders || []);
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    const cleanup = () => {
      if (!upstream.destroyed) upstream.destroy();
      if (!socket.destroyed) socket.destroy();
    };
    upstream.on('error', cleanup);
    upstream.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('close', cleanup);
  });

  async function sweepAbandonedRoom() {
    if (!current || isStarting(current)) return false;
    const room = current.room;
    return serializeSession(() => maybeCloseAbandonedRoom(room));
  }

  return {
    server,
    port,
    reconcileExistingRoom,
    sweepAbandonedRoom,
    getState: () => (current ? { ...current } : null),
  };
}

if (require.main === module) {
  for (const name of ['LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET']) {
    if (!process.env[name]) {
      console.error(`Falta a variável ${name} (veja o arquivo .env)`);
      process.exit(1);
    }
  }
  const app = createApp();
  app.reconcileExistingRoom();

  const sweepTimer = setInterval(() => {
    app.sweepAbandonedRoom().catch(err => console.error('Erro ao verificar sala ativa:', err));
  }, 5_000);
  sweepTimer.unref();

  app.server.listen(app.port, () => console.log(`FastLive ${VERSION} rodando na porta ${app.port}`));

  const shutdown = signal => {
    console.log(`Recebido ${signal}, encerrando FastLive…`);
    clearInterval(sweepTimer);
    app.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { createApp };
