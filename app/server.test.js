const test = require('node:test');
const assert = require('node:assert/strict');
const { TrackSource } = require('livekit-server-sdk');
const { createApp } = require('./server');

function createMockRooms() {
  const store = new Map(); // roomName -> { name, metadata, participants: Map<identity, participant> }
  return {
    store,
    async createRoom({ name, metadata = '' }) {
      store.set(name, { name, metadata, participants: new Map() });
      return { name, metadata };
    },
    async deleteRoom(name) {
      store.delete(name);
    },
    async listRooms() {
      return [...store.values()].map(r => ({ name: r.name, metadata: r.metadata }));
    },
    async listParticipants(name) {
      const r = store.get(name);
      if (!r) throw new Error('room not found');
      return [...r.participants.values()];
    },
    async updateParticipant(name, identity, _metadata, permission) {
      const r = store.get(name);
      if (!r) throw new Error('room not found');
      const p = r.participants.get(identity);
      if (!p) throw new Error('participant not found');
      p.permission = { ...p.permission, ...permission };
      return p;
    },
    addParticipant(name, { identity, name: displayName = 'Alguém', canPublish = false, sharing = false }) {
      const r = store.get(name);
      if (!r) throw new Error(`room ${name} does not exist`);
      r.participants.set(identity, {
        identity,
        name: displayName,
        permission: { canPublish, canSubscribe: true },
        tracks: sharing ? [{ source: TrackSource.SCREEN_SHARE }] : [],
      });
    },
    removeParticipant(name, identity) {
      store.get(name)?.participants.delete(identity);
    },
  };
}

async function startTestServer(opts = {}) {
  const rooms = opts.rooms || createMockRooms();
  let currentTime = opts.startTime ?? 1_000_000;
  const app = createApp({
    port: 0,
    apiKey: 'test-key',
    apiSecret: 'test-secret-0123456789abcdef0123456789',
    maxViewers: opts.maxViewers ?? 2,
    maxScreens: opts.maxScreens ?? 2,
    roomOwner: opts.roomOwner ?? 'fastlive:test',
    rooms,
    now: () => currentTime,
    ...opts,
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    app,
    rooms,
    baseUrl,
    advanceTime: ms => { currentTime += ms; },
    async request(method, pathname, body, headers = {}) {
      const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: res.status, headers: res.headers, json, text };
    },
    close: () => new Promise(resolve => app.server.close(resolve)),
  };
}

test('healthz e headers de segurança completos (incluindo CSP e Permissions-Policy)', async () => {
  const ctx = await startTestServer();
  try {
    const res = await ctx.request('GET', '/healthz');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.match(res.headers.get('permissions-policy') || '', /camera=\(\)/);
    assert.match(res.headers.get('content-security-policy') || '', /script-src 'self'/);
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

    const head = await ctx.request('HEAD', '/healthz');
    assert.equal(head.status, 200);
    assert.equal(head.text, '');
  } finally {
    await ctx.close();
  }
});

test('ETag e 304 Not Modified em arquivos estáticos e livekit-client', async () => {
  const ctx = await startTestServer();
  try {
    const first = await ctx.request('GET', '/vendor/livekit-client.js');
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.ok(etag && etag.startsWith('W/"'));
    assert.ok(first.text.length > 100_000);

    const cached = await ctx.request('GET', '/vendor/livekit-client.js', undefined, { 'If-None-Match': etag });
    assert.equal(cached.status, 304);
    assert.equal(cached.text, '');
  } finally {
    await ctx.close();
  }
});

test('lobby idle usa /api/status sem criar sala nem consultar TURN', async () => {
  let turnCalls = 0;
  const ctx = await startTestServer({
    cfTurnKeyId: 'k',
    cfTurnApiToken: 't',
    fetchImpl: async () => {
      turnCalls++;
      return { ok: true, json: async () => ({ iceServers: [{ urls: ['turns:example.com:443'] }] }) };
    },
  });
  try {
    const status = await ctx.request('GET', '/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.live, false);
    assert.equal(ctx.rooms.store.size, 0);
    assert.equal(turnCalls, 0);

    const enter = await ctx.request('POST', '/api/enter', { name: 'Ana' });
    assert.equal(enter.status, 200);
    assert.equal(enter.json.role, 'idle');
    assert.equal(turnCalls, 0);
  } finally {
    await ctx.close();
  }
});

test('start cria sala com nome do anfitrião, respeita janela inicial de 15s e limpa após expirar', async () => {
  const ctx = await startTestServer({ hostStartGraceMs: 15_000 });
  try {
    const started = await ctx.request('POST', '/api/start', { name: 'Davi' });
    assert.equal(started.status, 200);
    assert.equal(started.json.role, 'host');
    assert.ok(started.json.room);
    assert.ok(started.json.hostSecret);

    const statusStarting = await ctx.request('GET', '/api/status');
    assert.equal(statusStarting.json.live, true);
    assert.equal(statusStarting.json.starting, true);
    assert.equal(statusStarting.json.hostLive, false);

    const viewer = await ctx.request('POST', '/api/enter', { name: 'Bia' });
    assert.equal(viewer.status, 200);
    assert.equal(viewer.json.role, 'viewer');
    assert.equal(viewer.json.hostLive, false);

    ctx.advanceTime(16_000);
    const statusAfter = await ctx.request('GET', '/api/status');
    assert.equal(statusAfter.json.live, false);
    assert.equal(ctx.app.getState(), null);
  } finally {
    await ctx.close();
  }
});

test('reservas curtas impedem explosão simultânea de entradas acima de MAX_VIEWERS', async () => {
  const ctx = await startTestServer({ maxViewers: 2, pendingViewerTtlMs: 10_000 });
  try {
    const started = await ctx.request('POST', '/api/start', { name: 'Host' });
    const room = started.json.room;
    ctx.rooms.addParticipant(room, { identity: 'host', name: 'Host', canPublish: true, sharing: true });

    // Três entradas simultâneas antes de qualquer um conectar no LiveKit:
    const [r1, r2, r3] = await Promise.all([
      ctx.request('POST', '/api/enter', { name: 'A' }),
      ctx.request('POST', '/api/enter', { name: 'B' }),
      ctx.request('POST', '/api/enter', { name: 'C' }),
    ]);
    const statuses = [r1.status, r2.status, r3.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 200, 403]);

    // Status já reporta sala cheia pelas reservas ativas.
    const stFull = await ctx.request('GET', '/api/status');
    assert.equal(stFull.json.full, true);

    // Após expirar a reserva de quem não conectou, vaga volta a ficar disponível.
    ctx.advanceTime(11_000);
    const stOpen = await ctx.request('GET', '/api/status');
    assert.equal(stOpen.json.full, false);
    const r4 = await ctx.request('POST', '/api/enter', { name: 'D' });
    assert.equal(r4.status, 200);
  } finally {
    await ctx.close();
  }
});

test('MAX_VIEWERS e MAX_SCREENS são respeitados e fila unificada evita corrida share/stop', async () => {
  const ctx = await startTestServer({ maxViewers: 2, maxScreens: 2 });
  try {
    const started = await ctx.request('POST', '/api/start', { name: 'Host' });
    const { room, hostSecret } = started.json;
    ctx.rooms.addParticipant(room, { identity: 'host', name: 'Host', canPublish: true, sharing: true });

    const v1 = await ctx.request('POST', '/api/enter', { name: 'V1' });
    ctx.rooms.addParticipant(room, { identity: v1.json.identity, name: 'V1', canPublish: false });

    const v2 = await ctx.request('POST', '/api/enter', { name: 'V2' });
    ctx.rooms.addParticipant(room, { identity: v2.json.identity, name: 'V2', canPublish: false });

    const badShare = await ctx.request('POST', '/api/share', { room, identity: v1.json.identity, key: 'wrong' });
    assert.equal(badShare.status, 403);

    // V1 ocupa a 2ª vaga de tela (maxScreens = 2); V2 recebe 409.
    const okShare = await ctx.request('POST', '/api/share', { room, identity: v1.json.identity, key: v1.json.key });
    assert.equal(okShare.status, 200);
    const fullShare = await ctx.request('POST', '/api/share', { room, identity: v2.json.identity, key: v2.json.key });
    assert.equal(fullShare.status, 409);

    // Stop do host serializado após share de V1 vê V1 como broadcaster e mantém a sala viva.
    const stopRes = await ctx.request('POST', '/api/stop', { room, hostSecret });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.keptAlive, true);
  } finally {
    await ctx.close();
  }
});

test('host pode parar própria tela e continuar assistindo (stayWatching), e voltar a transmitir', async () => {
  const ctx = await startTestServer({ maxViewers: 5, maxScreens: 3 });
  try {
    const started = await ctx.request('POST', '/api/start', { name: 'Davi' });
    const { room, hostSecret } = started.json;
    ctx.rooms.addParticipant(room, { identity: 'host', name: 'Davi', canPublish: true, sharing: true });

    const v1 = await ctx.request('POST', '/api/enter', { name: 'Lucas' });
    ctx.rooms.addParticipant(room, { identity: v1.json.identity, name: 'Lucas', canPublish: false });
    await ctx.request('POST', '/api/share', { room, identity: v1.json.identity, key: v1.json.key });
    ctx.rooms.store.get(room).participants.get(v1.json.identity).tracks = [{ source: TrackSource.SCREEN_SHARE }];

    const stopRes = await ctx.request('POST', '/api/stop', { room, hostSecret, stayWatching: true });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.keptAlive, true);
    assert.equal(stopRes.json.identity, 'host');
    assert.ok(stopRes.json.key);

    const hostP = ctx.rooms.store.get(room).participants.get('host');
    assert.equal(hostP.permission.canPublish, false);
    hostP.tracks = [];

    const st1 = await ctx.request('GET', '/api/status');
    assert.equal(st1.json.live, true);
    assert.deepEqual(st1.json.broadcasters, ['Lucas']);

    const hostReshare = await ctx.request('POST', '/api/share', { room, identity: 'host', key: stopRes.json.key });
    assert.equal(hostReshare.status, 200);
    hostP.tracks = [{ source: TrackSource.SCREEN_SHARE }];

    ctx.rooms.store.get(room).participants.get(v1.json.identity).tracks = [];
    await ctx.request('POST', '/api/unshare', { room, identity: v1.json.identity, key: v1.json.key });

    const st2 = await ctx.request('GET', '/api/status');
    assert.equal(st2.json.live, true);

    hostP.tracks = [];
    await ctx.request('POST', '/api/unshare', { room, identity: 'host', key: stopRes.json.key });

    const st3 = await ctx.request('GET', '/api/status');
    assert.equal(st3.json.live, false);
    assert.equal(ctx.app.getState(), null);
  } finally {
    await ctx.close();
  }
});

test('reconcileExistingRoom ignora salas de outro ambiente no mesmo LiveKit', async () => {
  const rooms = createMockRooms();
  await rooms.createRoom({ name: 'prod-room', metadata: JSON.stringify({ owner: 'fastlive:3077' }) });
  rooms.addParticipant('prod-room', { identity: 'host', name: 'Prod', canPublish: true, sharing: true });

  await rooms.createRoom({ name: 'stg-room', metadata: JSON.stringify({ owner: 'fastlive:3078' }) });
  rooms.addParticipant('stg-room', { identity: 'host', name: 'Stg', canPublish: true, sharing: true });

  const ctx = await startTestServer({ rooms, roomOwner: 'fastlive:3078' });
  try {
    const reconciled = await ctx.app.reconcileExistingRoom();
    assert.equal(reconciled.room, 'stg-room');
    const st = await ctx.request('GET', '/api/status');
    assert.equal(st.json.live, true);
    assert.deepEqual(st.json.broadcasters, ['Stg']);
  } finally {
    await ctx.close();
  }
});

test('timeout no TURN não trava /api/start e fallback retorna sem iceServers', async () => {
  const ctx = await startTestServer({
    cfTurnKeyId: 'k',
    cfTurnApiToken: 't',
    turnTimeoutMs: 50,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('timeout')));
    }),
  });
  try {
    const res = await ctx.request('POST', '/api/start', { name: 'Host' });
    assert.equal(res.status, 200);
    assert.equal(res.json.role, 'host');
    assert.equal(res.json.iceServers, undefined);
  } finally {
    await ctx.close();
  }
});

test('heartbeat retorna 403 e spoofing de X-Forwarded-For não burla rate limit', async () => {
  const ctx = await startTestServer({
    rateLimits: { status: 2, enter: 5, action: 5, windowMs: 60_000 },
  });
  try {
    const hb = await ctx.request('POST', '/api/heartbeat', {});
    assert.equal(hb.status, 403);

    // O proxy local sempre anexa o IP real no final da cadeia; mudar o prefixo forjado não burla o limite.
    const s1 = await ctx.request('GET', '/api/status', undefined, { 'X-Forwarded-For': '1.1.1.1, 203.0.113.10' });
    const s2 = await ctx.request('GET', '/api/status', undefined, { 'X-Forwarded-For': '2.2.2.2, 203.0.113.10' });
    const s3 = await ctx.request('GET', '/api/status', undefined, { 'X-Forwarded-For': '3.3.3.3, 203.0.113.10' });
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(s3.status, 429);
    assert.ok(Number(s3.headers.get('retry-after')) >= 1);

    // Outro IP real no final da cadeia continua podendo consultar.
    const sOther = await ctx.request('GET', '/api/status', undefined, { 'X-Forwarded-For': '1.1.1.1, 203.0.113.11' });
    assert.equal(sOther.status, 200);
  } finally {
    await ctx.close();
  }
});
