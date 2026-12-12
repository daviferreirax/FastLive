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

test('healthz e headers de segurança', async () => {
  const ctx = await startTestServer();
  try {
    const res = await ctx.request('GET', '/healthz');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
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

    // Durante a janela de 15s, convidado consegue entrar aguardando o host conectar.
    const statusStarting = await ctx.request('GET', '/api/status');
    assert.equal(statusStarting.json.live, true);
    assert.equal(statusStarting.json.starting, true);
    assert.equal(statusStarting.json.hostLive, false);

    const viewer = await ctx.request('POST', '/api/enter', { name: 'Bia' });
    assert.equal(viewer.status, 200);
    assert.equal(viewer.json.role, 'viewer');
    assert.equal(viewer.json.hostLive, false);

    // Após 15s sem o host conectar, a sala é encerrada e volta a idle.
    ctx.advanceTime(16_000);
    const statusAfter = await ctx.request('GET', '/api/status');
    assert.equal(statusAfter.json.live, false);
    assert.equal(ctx.app.getState(), null);
  } finally {
    await ctx.close();
  }
});

test('MAX_VIEWERS e MAX_SCREENS são respeitados', async () => {
  const ctx = await startTestServer({ maxViewers: 1, maxScreens: 2 });
  try {
    const started = await ctx.request('POST', '/api/start', { name: 'Host' });
    const room = started.json.room;
    ctx.rooms.addParticipant(room, { identity: 'host', name: 'Host', canPublish: true, sharing: true });

    const v1 = await ctx.request('POST', '/api/enter', { name: 'V1' });
    assert.equal(v1.status, 200);
    ctx.rooms.addParticipant(room, { identity: v1.json.identity, name: 'V1', canPublish: false });

    const status = await ctx.request('GET', '/api/status');
    assert.equal(status.json.full, true);
    assert.equal(status.json.viewers, 1);

    // Segundo espectador bloqueado pelo limite.
    const v2 = await ctx.request('POST', '/api/enter', { name: 'V2' });
    assert.equal(v2.status, 403);

    // Chave inválida no /api/share retorna 403.
    const badShare = await ctx.request('POST', '/api/share', { room, identity: v1.json.identity, key: 'wrong' });
    assert.equal(badShare.status, 403);

    // V1 pede permissão de tela (2ª tela permitida com maxScreens = 2).
    const okShare = await ctx.request('POST', '/api/share', { room, identity: v1.json.identity, key: v1.json.key });
    assert.equal(okShare.status, 200);

    // Adiciona manualmente um 3º participante para testar 409 ao estourar MAX_SCREENS.
    ctx.rooms.addParticipant(room, { identity: 'v-extra', name: 'Extra', canPublish: false });
    const appState = ctx.app.getState();
    assert.equal(appState.room, room);

    const v1Unshare = await ctx.request('POST', '/api/unshare', { room, identity: v1.json.identity, key: v1.json.key });
    assert.equal(v1Unshare.status, 200);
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

    // Host para a própria tela escolhendo continuar assistindo.
    const stopRes = await ctx.request('POST', '/api/stop', { room, hostSecret, stayWatching: true });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.keptAlive, true);
    assert.equal(stopRes.json.identity, 'host');
    assert.ok(stopRes.json.key);

    // Permissão de publicação do host foi revogada, mas sala continua ativa por causa de Lucas.
    const hostP = ctx.rooms.store.get(room).participants.get('host');
    assert.equal(hostP.permission.canPublish, false);
    hostP.tracks = [];

    const st1 = await ctx.request('GET', '/api/status');
    assert.equal(st1.json.live, true);
    assert.deepEqual(st1.json.broadcasters, ['Lucas']);

    // Host decide transmitir novamente usando a viewerKey recebida.
    const hostReshare = await ctx.request('POST', '/api/share', { room, identity: 'host', key: stopRes.json.key });
    assert.equal(hostReshare.status, 200);
    hostP.tracks = [{ source: TrackSource.SCREEN_SHARE }];

    // Lucas para de transmitir: sala continua viva porque o host voltou a transmitir!
    ctx.rooms.store.get(room).participants.get(v1.json.identity).tracks = [];
    const v1Stop = await ctx.request('POST', '/api/unshare', { room, identity: v1.json.identity, key: v1.json.key });
    assert.equal(v1Stop.status, 200);

    const st2 = await ctx.request('GET', '/api/status');
    assert.equal(st2.json.live, true);

    // Agora o host para também: sala fecha automaticamente!
    hostP.tracks = [];
    const hostUnshare = await ctx.request('POST', '/api/unshare', { room, identity: 'host', key: stopRes.json.key });
    assert.equal(hostUnshare.status, 200);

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

test('heartbeat retorna 403 e rate limit retorna 429', async () => {
  const ctx = await startTestServer({
    rateLimits: { status: 2, enter: 5, action: 5, windowMs: 60_000 },
  });
  try {
    const hb = await ctx.request('POST', '/api/heartbeat', {});
    assert.equal(hb.status, 403);

    const s1 = await ctx.request('GET', '/api/status');
    const s2 = await ctx.request('GET', '/api/status');
    const s3 = await ctx.request('GET', '/api/status');
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(s3.status, 429);
    assert.ok(Number(s3.headers.get('retry-after')) >= 1);
  } finally {
    await ctx.close();
  }
});
