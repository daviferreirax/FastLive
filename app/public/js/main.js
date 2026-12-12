// FastLive no navegador: orquestração do palco, lobby, controles e ciclo de vida LiveKit.
import { QUALITIES, WATCH_QUALITY_DIMS, buildCaptureConfig, formatLobbyMeta } from './utils.js';
import {
  STORAGE_NAME,
  STORAGE_VOLUME,
  api,
  connectOptions,
  fetchStatus,
  livekitUrl,
  preferredQuality,
  readStorage,
  savePreferredQuality,
  writeStorage,
} from './api.js';
import {
  canCapture,
  createScreenTracksWithWindowAudio,
  hasAudio,
  isFirefox,
  isIOS,
  publishCapturedTracks,
  publishScreen,
  replaceScreen,
  unpublishScreenTracks,
  waitForPermission,
} from './capture.js';
import { readTileStreamQuality, renderStreamStats } from './stats.js';

const { Room, RoomEvent, Track, ConnectionQuality, VideoQuality } = window.LivekitClient;

const $ = id => document.getElementById(id);
const views = ['home', 'live', 'join', 'ended'];
function show(name) {
  for (const v of views) $(`view-${v}`).hidden = v !== name;
  $('live-badge').hidden = name !== 'live';
}

function ended(title, text) {
  resetStage();
  $('ended-title').textContent = title;
  $('ended-text').textContent = text;
  show('ended');
  document.title = 'FastLive';
}

// ---------- Estado da sala e do palco ----------

let live = null;          // { room, role: 'host' | 'viewer', code, session }
let hostSession = null;   // sessão do anfitrião, criada apenas quando ele inicia a transmissão
let hostReconnectHandlers = null;
let startBusy = false;
let joinBusy = false;
let stopBusy = false;
let initialCheckDone = false;
let lobbyPollTimer = null;
let wakeLock = null;
const tiles = new Map();  // identity -> { identity, participant, el, video, label, audio, isLocal, hasVideo, videoAt, ... }
const trackRenderTimers = new Set();
let focus = null;         // identity da tela em destaque; null = grade
let picked = false;       // a pessoa escolheu a visualização (senão, escolhemos sozinhos)
let statusText = 'Conectando…';
let sharing = false;      // quem assiste está transmitindo a própria tela
let shareBusy = false;    // pedido de transmitir/parar em andamento
const CONTROLS_HIDE_MS = 3000;
const LOBBY_POLL_MS = 5000;
let controlsHideTimer = null;
let qualityPollTimer = null;
let qualityReqSeq = 0;
let controlsPointerDown = false;
let lastPointerPos = null;
let lastPointerType = 'mouse';
let watchQuality = 'auto';
let statsOpen = false;
let peopleOpen = false;
let shortcutsOpen = false;
let activeLocalVideo = null;
let switchBusy = false;
let currentShareOpts = { quality: '1080', audio: false };
let shareDialogResolve = null;
const lastUnpublishedAt = new Map();
let lastTabsKey = '';
let lastViewersKey = '';
let lastPeopleKey = '';

function syncNameInputs(value) {
  const clean = String(value || '');
  if ($('name').value !== clean) $('name').value = clean;
  if ($('host-name').value !== clean) $('host-name').value = clean;
  writeStorage(STORAGE_NAME, clean);
}

async function syncWakeLock() {
  if (!('wakeLock' in navigator)) return;
  const shouldHold = Boolean(live && document.visibilityState === 'visible');
  if (shouldHold) {
    if (wakeLock && !wakeLock.released) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch {}
  } else if (wakeLock) {
    const lock = wakeLock;
    wakeLock = null;
    lock.release().catch(() => {});
  }
}

function detachHostReconnectHandlers(room) {
  if (!hostReconnectHandlers || !room) return;
  room.off(RoomEvent.Reconnecting, hostReconnectHandlers.onReconnecting);
  room.off(RoomEvent.Reconnected, hostReconnectHandlers.onReconnected);
  hostReconnectHandlers = null;
}

function tileFor(participant) {
  let tile = tiles.get(participant.identity);
  if (tile) return tile;
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.id = participant.identity;
  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true; // o som vai pelo elemento de áudio
  const onVideoMetrics = () => { if (isControlsVisible() || statsOpen) updateStreamQuality(); };
  video.addEventListener('resize', onVideoMetrics);
  video.addEventListener('loadedmetadata', onVideoMetrics);
  const label = document.createElement('span');
  label.className = 'tile-name';
  const audioControls = document.createElement('div');
  audioControls.className = 'tile-audio';
  audioControls.hidden = true;
  for (const ev of ['click', 'dblclick', 'pointerdown']) {
    audioControls.addEventListener(ev, e => e.stopPropagation());
  }
  const muteBtn = document.createElement('button');
  muteBtn.type = 'button';
  muteBtn.textContent = '🔊';
  const volInput = document.createElement('input');
  volInput.type = 'range';
  volInput.min = '0';
  volInput.max = '1';
  volInput.step = '0.05';
  volInput.value = '1';
  volInput.setAttribute('aria-label', 'Volume desta tela');
  const soloBtn = document.createElement('button');
  soloBtn.type = 'button';
  soloBtn.textContent = '🎧';
  soloBtn.setAttribute('aria-pressed', 'false');
  audioControls.append(muteBtn, volInput, soloBtn);
  el.append(video, label, audioControls);
  $('tiles').append(el);
  tile = {
    identity: participant.identity,
    participant,
    el,
    video,
    label,
    audio: new Audio(),
    isLocal: participant.isLocal,
    hasVideo: false,
    videoAt: 0,
    lastStats: null,
    lastAccel: '',
    lastLimit: '',
    muted: false,
    volume: 1,
    audioControls,
    muteBtn,
    volInput,
    soloBtn,
  };
  muteBtn.addEventListener('click', () => {
    tile.muted = !tile.muted;
    if (!tile.muted && tile.volume === 0) {
      tile.volume = 1;
      volInput.value = '1';
    }
    syncAudioElements();
  });
  volInput.addEventListener('input', () => {
    tile.volume = Number(volInput.value);
    tile.muted = tile.volume === 0;
    syncAudioElements();
  });
  soloBtn.addEventListener('click', () => {
    const others = [...tiles.values()].filter(t => t !== tile && t.hasVideo && !t.isLocal && hasAudio(t.participant));
    const alreadySolo = !tile.muted && others.length > 0 && others.every(o => o.muted);
    if (alreadySolo) {
      for (const t of tiles.values()) {
        if (!t.isLocal) t.muted = false;
      }
    } else {
      tile.muted = false;
      if (tile.volume === 0) {
        tile.volume = 1;
        volInput.value = '1';
      }
      for (const o of others) o.muted = true;
    }
    syncAudioElements();
  });
  tiles.set(participant.identity, tile);
  return tile;
}

function removeTile(identity) {
  const tile = tiles.get(identity);
  if (!tile) return;
  try { tile.audio.pause(); } catch {}
  tile.audio.srcObject = null;
  tile.video.srcObject = null;
  tile.el.remove();
  tiles.delete(identity);
  render();
}

function resetStage() {
  stopLobbyPolling();
  for (const timer of trackRenderTimers) clearTimeout(timer);
  trackRenderTimers.clear();
  if (live?.room) detachHostReconnectHandlers(live.room);
  hostReconnectHandlers = null;
  if ($('share-dialog').open) $('share-dialog').close();
  setStatsOpen(false);
  setPeopleOpen(false);
  setShortcutsOpen(false);
  hideControls();
  clearTimeout(toastTimer);
  $('toast').hidden = true;
  $('quality-box').hidden = true;
  $('stream-quality').textContent = '';
  $('stream-stats').replaceChildren();
  $('people-list').replaceChildren();
  $('people-count').textContent = '0';
  $('people-btn').hidden = true;
  $('unmute').hidden = true;
  watchQuality = 'auto';
  $('watch-quality').value = 'auto';
  $('watch-quality').hidden = true;
  activeLocalVideo = null;
  switchBusy = false;
  lastUnpublishedAt.clear();
  lastTabsKey = '';
  lastViewersKey = '';
  lastPeopleKey = '';
  for (const id of [...tiles.keys()]) removeTile(id);
  focus = null;
  picked = false;
  sharing = false;
  statusText = 'Conectando…';
  syncWakeLock();
}

function showLocalScreen(room, video) {
  if (!video) return;
  activeLocalVideo = video;
  const tile = tileFor(room.localParticipant);
  tile.video.srcObject = new MediaStream([video.mediaStreamTrack]);
  tile.hasVideo = true;
  tile.lastStats = null;
  tile.lastAccel = '';
  tile.lastLimit = '';
  render();
}

async function unpublishLocalScreen(room) {
  await unpublishScreenTracks(room);
  const tile = tiles.get(room.localParticipant.identity);
  if (tile) {
    tile.hasVideo = false;
    tile.video.srcObject = null;
  }
  render();
}

function setFocus(identity) {
  focus = identity;
  picked = true;
  render();
}

function setStatus(text) {
  statusText = text;
  render();
}

function screensOnAir() {
  if (!live) return 0;
  return [live.room.localParticipant, ...live.room.remoteParticipants.values()]
    .filter(p => p.getTrackPublication(Track.Source.ScreenShare)).length;
}

function otherBroadcastersCount() {
  if (!live) return 0;
  return [...live.room.remoteParticipants.values()]
    .filter(p => p.getTrackPublication(Track.Source.ScreenShare)).length;
}

// Atualiza apenas volume, mudo e botões de áudio sem reconstruir abas, listas ou consultar RTCStats.
function syncAudioElements(videoTiles = [...tiles.values()].filter(t => t.hasVideo)) {
  const grid = focus === null;
  const masterMuted = $('mute').dataset.muted === '1';
  const masterVolume = Number($('volume').value);
  $('mute').textContent = masterMuted || masterVolume === 0 ? '🔇' : '🔊';
  const remoteAudioTiles = videoTiles.filter(t => !t.isLocal && hasAudio(t.participant));

  for (const t of tiles.values()) {
    if (grid) {
      t.audio.muted = masterMuted || t.muted;
      t.audio.volume = masterVolume * t.volume;
    } else {
      t.audio.muted = masterMuted || t.identity !== focus;
      t.audio.volume = masterVolume;
    }
    const showTileAudio = !t.isLocal && hasAudio(t.participant);
    t.audioControls.hidden = !showTileAudio;
    t.muteBtn.textContent = t.muted || t.volume === 0 ? '🔇' : '🔊';
    t.muteBtn.title = t.muted ? 'Ativar som desta tela' : 'Silenciar esta tela';
    if (document.activeElement !== t.volInput) t.volInput.value = String(t.volume);
    const isSolo = remoteAudioTiles.length > 1 && !t.muted && remoteAudioTiles.every(o => o === t || o.muted);
    t.soloBtn.hidden = remoteAudioTiles.length <= 1;
    t.soloBtn.setAttribute('aria-pressed', String(isSolo));
    t.soloBtn.title = isSolo ? 'Ouvir todas as telas' : 'Ouvir só esta tela';
  }
}

function render() {
  const list = [...tiles.values()].filter(t => t.hasVideo);
  if (focus && !list.some(t => t.identity === focus)) { focus = null; picked = false; }
  // Sem escolha da pessoa: uma tela fica em destaque, várias ficam em grade.
  if (!picked) focus = list.length === 1 ? list[0].identity : null;
  const grid = focus === null;
  $('stage').classList.toggle('grid', grid && list.length > 1);
  // Com uma tela em destaque, ela ocupa a coluna toda.
  $('tiles').style.setProperty('--cols', grid ? Math.ceil(Math.sqrt(list.length)) || 1 : 1);

  for (const t of tiles.values()) {
    const visible = t.hasVideo && (grid || t.identity === focus);
    t.el.hidden = !visible;
    const labelText = t.isLocal ? 'Você' : (t.participant.name || (t.identity === 'host' ? 'Anfitrião' : 'Alguém'));
    if (t.label.textContent !== labelText) t.label.textContent = labelText;
  }
  syncAudioElements(list);

  const tabs = list.length > 1
    ? [{ id: null, text: '▦ Grade' }, ...list.map(t => ({ id: t.identity, text: t.isLocal ? 'Você' : (t.participant.name || (t.identity === 'host' ? 'Anfitrião' : 'Alguém')) }))]
    : [];
  const tabsKey = tabs.map(t => `${t.id ?? ''}:${t.text}:${t.id === focus}`).join('|');
  $('tabs').hidden = !tabs.length;
  $('stage').classList.toggle('has-tabs', tabs.length > 0);
  if (tabsKey !== lastTabsKey) {
    lastTabsKey = tabsKey;
    $('tabs').replaceChildren(...tabs.map(({ id, text }) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = text;
      b.setAttribute('aria-pressed', String(id === focus));
      b.addEventListener('click', e => { e.stopPropagation(); setFocus(id); });
      return b;
    }));
  }

  $('waiting').textContent = statusText || 'Aguardando a tela…';
  $('waiting').hidden = !statusText && list.length > 0;

  // Aviso de tela sem áudio (dá um tempo para o som chegar depois do vídeo).
  const shown = !grid && tiles.get(focus);
  $('no-audio').hidden = !(shown && !shown.isLocal && Date.now() - shown.videoAt > 2500 && !hasAudio(shown.participant));

  const hasMultiLayer = pub => (pub?.trackInfo?.layers?.length || 0) > 1;
  const shownPub = shown?.participant?.getTrackPublication(Track.Source.ScreenShare);
  const canPickQuality = shown
    ? (!shown.isLocal && hasMultiLayer(shownPub))
    : list.some(t => !t.isLocal && hasMultiLayer(t.participant.getTrackPublication(Track.Source.ScreenShare)));
  $('watch-quality').hidden = !canPickQuality;

  const canSwitch = canCapture && (live?.role === 'host' || (live?.role === 'viewer' && sharing));
  $('switch-screen').hidden = !canSwitch;
  $('switch-screen').disabled = switchBusy || shareBusy;
  $('host-switch').disabled = switchBusy;

  if (live?.role === 'viewer') {
    const full = !sharing && screensOnAir() >= live.session.maxScreens;
    $('share').textContent = sharing ? '⏹ Parar minha tela' : '🖥️ Transmitir minha tela';
    $('share').classList.toggle('danger', sharing);
    $('share').disabled = full || shareBusy || switchBusy;
    $('share').title = full ? `Já tem ${live.session.maxScreens} telas no ar` : '';
  }
  if (live?.role === 'host') updateViewers();
  updatePeople();
  if (!activeVideoTile()) {
    if (statsOpen) setStatsOpen(false);
    $('quality-box').hidden = true;
    $('stream-quality').textContent = '';
    $('stream-stats').replaceChildren();
  } else if (isControlsVisible() || statsOpen) {
    updateStreamQuality();
  }
}

function applyWatchQualityToPub(pub, { forceAuto = false } = {}) {
  if (!pub || pub.isLocal || pub.kind !== Track.Kind.Video) return;
  if (watchQuality === 'auto') {
    // No modo Auto ao assinar uma faixa, não envia override manual para preservar o adaptiveStream.
    if (forceAuto) pub.setVideoQuality(VideoQuality.HIGH);
  } else {
    const dims = WATCH_QUALITY_DIMS[watchQuality];
    if (dims) pub.setVideoDimensions(dims);
  }
}

function applyWatchQualityAll({ forceAuto = false } = {}) {
  if (!live) return;
  for (const p of live.room.remoteParticipants.values()) {
    applyWatchQualityToPub(p.getTrackPublication(Track.Source.ScreenShare), { forceAuto });
  }
}

let toastTimer = null;
function toast(text, duration = 6000) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, duration);
}

// Eventos da sala iguais para quem criou e para quem assiste.
function wireRoom(room) {
  room
    .on(RoomEvent.TrackSubscribed, (track, pub, participant) => {
      const tile = tileFor(participant);
      if (track.kind === Track.Kind.Video) {
        track.attach(tile.video);
        tile.hasVideo = true;
        tile.videoAt = Date.now();
        tile.lastStats = null;
        tile.lastAccel = '';
        tile.lastLimit = '';
        applyWatchQualityToPub(pub);
        const timer = setTimeout(() => {
          trackRenderTimers.delete(timer);
          if (live?.room === room) render();
        }, 3000);
        trackRenderTimers.add(timer);
      } else if (track.kind === Track.Kind.Audio) {
        track.attach(tile.audio);
        syncAudioElements();
        // Alguns navegadores bloqueiam o som até um novo clique.
        tile.audio.play().catch(() => { $('unmute').hidden = false; });
      }
      render();
    })
    .on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
      track.detach();
      const tile = tiles.get(participant.identity);
      if (tile && track.kind === Track.Kind.Video) tile.hasVideo = false;
      render();
    })
    .on(RoomEvent.TrackPublished, (pub, p) => {
      if (p && !p.isLocal && pub?.source === Track.Source.ScreenShare) {
        const name = p.name || (p.identity === 'host' ? 'Anfitrião' : 'Alguém');
        const switched = Date.now() - (lastUnpublishedAt.get(p.identity) || 0) < 5000;
        lastUnpublishedAt.delete(p.identity);
        toast(switched ? `${name} trocou a tela.` : `${name} começou a transmitir.`, 3500);
      }
      render();
    })
    .on(RoomEvent.TrackUnpublished, (pub, p) => {
      if (p && !p.isLocal && pub?.source === Track.Source.ScreenShare) {
        lastUnpublishedAt.set(p.identity, Date.now());
      }
      render();
    })
    .on(RoomEvent.LocalTrackPublished, render)
    .on(RoomEvent.LocalTrackUnpublished, render)
    .on(RoomEvent.ParticipantConnected, p => {
      if (p && !p.isLocal) toast(`${p.name || 'Alguém'} entrou na sala.`, 3500);
      render();
    })
    .on(RoomEvent.ParticipantDisconnected, p => {
      lastUnpublishedAt.delete(p.identity);
      removeTile(p.identity);
      if (!p.isLocal) toast(`${p.name || (p.identity === 'host' ? 'Anfitrião' : 'Alguém')} saiu da sala.`, 3500);
    })
    .on(RoomEvent.AudioPlaybackStatusChanged, () => { $('unmute').hidden = room.canPlaybackAudio; })
    .on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
      if (!participant.isLocal) return;
      $('quality').textContent = quality === ConnectionQuality.Poor ? 'Conexão fraca' : '';
    })
    .on(RoomEvent.Reconnecting, () => setStatus('Reconectando…'))
    .on(RoomEvent.Reconnected, () => setStatus(''));
}

// ---------- Entrada automática e anfitrião ----------

function watchLocalVideoEnded(video) {
  if (!video) return;
  let handled = false;
  const onEnded = () => {
    if (handled || video !== activeLocalVideo) return;
    handled = true;
    if (live?.role === 'host') stopStream();
    else if (sharing) stopSharing();
  };
  video.on('ended', onEnded);
  if (video.mediaStreamTrack?.readyState === 'ended') queueMicrotask(onEnded);
}

async function startStream() {
  if (startBusy || live) return;
  const btn = $('start-form').querySelector('button');
  $('start-error').textContent = '';
  startBusy = true;
  btn.disabled = true;
  stopLobbyPolling();

  const hostName = $('host-name').value;
  syncNameInputs(hostName);
  const opts = { quality: $('quality-select').value, audio: $('audio').checked };
  savePreferredQuality(opts.quality);
  const { q, captureOptions } = buildCaptureConfig(opts.quality, opts.audio);
  const room = new Room({ adaptiveStream: true, dynacast: true });
  let tracks;
  try {
    tracks = await createScreenTracksWithWindowAudio(room.localParticipant, captureOptions);
  } catch (err) {
    console.error(err);
    startBusy = false;
    btn.disabled = false;
    startLobbyPolling();
    $('start-error').textContent = err.name === 'NotAllowedError'
      ? 'Você cancelou a escolha da tela.'
      : 'Não foi possível capturar a tela. Veja se o navegador permite compartilhar a tela.';
    return;
  }

  let session;
  try {
    session = await api('/api/start', { name: hostName });
  } catch (err) {
    tracks.forEach(t => t.stop());
    startBusy = false;
    btn.disabled = false;
    startLobbyPolling();
    $('start-error').textContent = err.message || 'Não foi possível iniciar a transmissão.';
    return;
  }

  if (session.role === 'viewer') {
    tracks.forEach(t => t.stop());
    startBusy = false;
    btn.disabled = false;
    showViewerJoin(
      { live: true, hostLive: session.hostLive, starting: !session.hostLive, full: false, maxViewers: session.maxViewers },
      'Já existe uma transmissão no ar. Entre como convidado para assistir e, se quiser, compartilhar sua tela.'
    );
    return;
  }
  if (session.role !== 'host') {
    tracks.forEach(t => t.stop());
    startBusy = false;
    btn.disabled = false;
    startLobbyPolling();
    $('start-error').textContent = 'O servidor não reconheceu o papel desta conexão.';
    return;
  }

  hostSession = session;
  live = { room, role: 'host', code: session.room, session };
  wireRoom(room);
  let video;
  try {
    await room.connect(livekitUrl(session.url), session.token, connectOptions(session));
    // Aproveita o gesto de clique em "Transmitir" para liberar reprodução de áudio de convidados.
    await room.startAudio().catch(() => {});
    room.on(RoomEvent.Disconnected, () => {
      if (live?.room !== room) return;
      const wasHost = live.role === 'host';
      const activeHostSession = hostSession;
      live = null;
      hostSession = null;
      if (wasHost && activeHostSession) {
        api('/api/stop', { room: activeHostSession.room, hostSecret: activeHostSession.hostSecret }).catch(() => {});
        ended('Transmissão encerrada', 'A conexão com o servidor caiu.');
      } else {
        ended('Transmissão encerrada', 'Não há mais ninguém transmitindo na sala.');
      }
    });
    currentShareOpts = opts;
    video = await publishCapturedTracks(room, tracks, q, opts.audio);
    showLocalScreen(room, video);
  } catch (err) {
    console.error(err);
    tracks.forEach(t => t.stop());
    live = null;
    hostSession = null;
    api('/api/stop', { room: session.room, hostSecret: session.hostSecret }).catch(() => {});
    await room.disconnect().catch(() => {});
    resetStage();
    show('home');
    startLobbyPolling();
    startBusy = false;
    btn.disabled = false;
    $('start-error').textContent = 'Não foi possível conectar ao servidor de vídeo. Verifique sua internet e tente novamente.';
    return;
  }
  startBusy = false;
  btn.disabled = false;

  watchLocalVideoEnded(video);
  $('host-audio').hidden = !opts.audio || hasAudio(room.localParticipant);

  $('share-link').value = location.origin;
  $('viewer-max').textContent = session.maxViewers;
  hostReconnectHandlers = {
    onReconnecting: () => { $('host-status').textContent = 'Conexão instável, reconectando…'; },
    onReconnected: () => { $('host-status').textContent = ''; },
  };
  room
    .on(RoomEvent.Reconnecting, hostReconnectHandlers.onReconnecting)
    .on(RoomEvent.Reconnected, hostReconnectHandlers.onReconnected);

  history.replaceState(null, '', '/');
  document.title = '🔴 Ao vivo · FastLive';
  $('view-live').classList.remove('watch');
  $('host-panel').hidden = false;
  $('share').hidden = true;
  statusText = '';
  show('live');
  syncWakeLock();
  render();
}

function updateViewers() {
  if (live?.role !== 'host') return;
  const viewers = [...live.room.remoteParticipants.values()];
  $('viewer-count').textContent = viewers.length;
  const rows = viewers.map(p => (p.name || 'Alguém') + (p.getTrackPublication(Track.Source.ScreenShare) ? ' · transmitindo' : ''));
  const key = rows.join('|');
  if (key !== lastViewersKey) {
    lastViewersKey = key;
    $('viewer-list').replaceChildren(...rows.map(text => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }));
  }
  $('stop').textContent = otherBroadcastersCount() > 0 ? 'Parar minha tela' : 'Parar transmissão';
}

async function stopStream(silent = false) {
  if (live?.role !== 'host' || stopBusy) return;
  stopBusy = true;
  const { room, code, session } = live;
  const stayWatching = !silent && otherBroadcastersCount() > 0;
  try {
    const res = await api('/api/stop', { room: code, hostSecret: session.hostSecret, stayWatching }).catch(() => null);

    if (stayWatching && res?.keptAlive && res?.identity && res?.key) {
      hostSession = null;
      activeLocalVideo = null;
      detachHostReconnectHandlers(room);
      await unpublishLocalScreen(room);
      live.role = 'viewer';
      live.session = { ...session, identity: res.identity, key: res.key, hostSecret: undefined };
      sharing = false;
      $('view-live').classList.add('watch');
      $('host-panel').hidden = true;
      $('host-audio').hidden = true;
      $('host-status').textContent = '';
      $('share').hidden = !(live.session.maxScreens > 1 && canCapture);
      document.title = 'Assistindo · FastLive';
      render();
      toast('Você parou de transmitir e continua assistindo a sala.', 4500);
      return;
    }

    live = null;
    hostSession = null;
    detachHostReconnectHandlers(room);
    await room.disconnect();
    if (silent) resetStage();
    else if (res?.keptAlive) {
      ended('Você saiu da transmissão', 'Você parou de compartilhar a tela, mas a sala continua no ar porque outro participante ainda está transmitindo.');
    } else {
      ended('Transmissão encerrada', 'Você parou de compartilhar a tela.');
    }
  } finally {
    stopBusy = false;
  }
}

$('start-form').addEventListener('submit', e => { e.preventDefault(); startStream(); });
$('stop').addEventListener('click', () => stopStream());
$('quality-select').addEventListener('change', () => savePreferredQuality($('quality-select').value));
$('host-name').addEventListener('input', () => syncNameInputs($('host-name').value));
$('name').addEventListener('input', () => syncNameInputs($('name').value));
$('copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('share-link').value);
  } catch {
    $('share-link').select();
    document.execCommand('copy');
  }
  $('copy').textContent = 'Copiado!';
  setTimeout(() => { $('copy').textContent = 'Copiar'; }, 1500);
});
window.addEventListener('beforeunload', e => { if (hostSession || live?.role === 'host' || sharing) e.preventDefault(); });
window.addEventListener('pagehide', () => {
  if (hostSession) {
    navigator.sendBeacon('/api/stop', new Blob([JSON.stringify({ room: hostSession.room, hostSecret: hostSession.hostSecret })], { type: 'application/json' }));
  } else if (live?.role === 'viewer' && sharing && live.session?.identity && live.session?.key) {
    navigator.sendBeacon('/api/unshare', new Blob([JSON.stringify({ room: live.code, identity: live.session.identity, key: live.session.key })], { type: 'application/json' }));
  }
});

// ---------- Assistir ----------

function showViewerJoin(status, description = '', { preserveError = false } = {}) {
  if (status.full) {
    $('join-error').textContent = `A sala está cheia (${status.maxViewers} de ${status.maxViewers} assistindo). Aguarde liberar uma vaga.`;
  } else if (!preserveError) {
    $('join-error').textContent = '';
  }
  $('join-title').textContent = 'Entrar como convidado';
  $('join-description').textContent = description || (status.hostLive
    ? 'Já existe alguém na sala. Entre para assistir e, se quiser, compartilhar sua tela.'
    : 'Alguém acabou de iniciar a transmissão. Você pode entrar e aguardar.');
  const meta = formatLobbyMeta(status);
  $('join-meta').textContent = meta;
  $('join-meta').hidden = !meta;
  const btn = $('join-form').querySelector('button');
  btn.disabled = Boolean(status.full) || joinBusy;
  btn.textContent = status.full
    ? 'Sala cheia'
    : (status.hostLive ? 'Assistir transmissão' : 'Entrar e aguardar');
  show('join');
  startLobbyPolling();
}

async function watch() {
  if (live || joinBusy) return;
  const btn = $('join-form').querySelector('button');
  $('join-error').textContent = '';
  joinBusy = true;
  btn.disabled = true;
  stopLobbyPolling();
  syncNameInputs($('name').value);

  let session;
  try {
    session = await api('/api/enter', { name: $('name').value });
  } catch (err) {
    joinBusy = false;
    btn.disabled = false;
    $('join-error').textContent = err.message || 'Não foi possível entrar na sala.';
    startLobbyPolling();
    return;
  }
  if (session.role === 'idle') {
    joinBusy = false;
    btn.disabled = false;
    prepareHostHome();
    return;
  }
  if (session.role !== 'viewer') {
    joinBusy = false;
    btn.disabled = false;
    $('join-error').textContent = 'O servidor não reconheceu o papel desta conexão.';
    startLobbyPolling();
    return;
  }

  const room = new Room({ adaptiveStream: true, dynacast: true });
  live = { room, role: 'viewer', code: session.room, session };
  wireRoom(room);
  room.on(RoomEvent.Disconnected, () => {
    if (live?.room !== room) return;
    live = null;
    ended('Transmissão encerrada', 'Não há mais ninguém transmitindo na sala.');
  });

  $('view-live').classList.add('watch');
  $('host-panel').hidden = true;
  // No celular o navegador não compartilha a tela, então o botão nem aparece.
  $('share').hidden = !(session.maxScreens > 1 && canCapture);
  show('live');
  render();
  try {
    await room.connect(livekitUrl(session.url), session.token, connectOptions(session));
    // O clique em "Assistir" libera o som no navegador.
    await room.startAudio();
  } catch (err) {
    console.error(err);
    live = null;
    joinBusy = false;
    btn.disabled = false;
    ended('Não foi possível conectar', 'Verifique sua internet e abra o link de novo.');
    return;
  }
  joinBusy = false;
  btn.disabled = false;
  setStatus('');
  document.title = 'Assistindo · FastLive';
  syncWakeLock();
}

function closeShareDialog(result = null) {
  const dlg = $('share-dialog');
  const resolve = shareDialogResolve;
  shareDialogResolve = null;
  if (dlg.open) dlg.close();
  if (resolve) resolve(result);
}

function openShareDialog({ title, submitText, quality = preferredQuality(), audio = false }) {
  if (shareDialogResolve) closeShareDialog(null);
  $('share-dialog-title').textContent = title;
  $('share-dialog-submit').textContent = submitText;
  $('dialog-quality').value = QUALITIES[quality] ? quality : '1080';
  $('dialog-audio').checked = Boolean(audio);
  showControls({ persist: true });
  return new Promise(resolve => {
    shareDialogResolve = resolve;
    $('share-dialog').showModal();
  });
}

async function startSharing(opts = { quality: preferredQuality(), audio: false }) {
  const { room, code, session } = live;
  const cred = { room: code, identity: session.identity, key: session.key };
  let video;
  try {
    currentShareOpts = opts;
    savePreferredQuality(opts.quality);
    video = await publishScreen(room, {
      ...opts,
      beforePublish: async () => {
        await api('/api/share', cred);
        await waitForPermission(room);
      },
    });
    showLocalScreen(room, video);
  } catch (err) {
    console.error(err);
    api('/api/unshare', cred).catch(() => {});
    toast(err.name === 'NotAllowedError' ? 'Você cancelou a escolha da tela.' : err.message || 'Não foi possível transmitir a sua tela.');
    return;
  }
  sharing = true;
  watchLocalVideoEnded(video);
  if (opts.audio && !hasAudio(room.localParticipant)) {
    toast('Sua tela está sem áudio. Use "Trocar tela" e escolha a janela do aplicativo, uma aba ou a tela inteira marcando a opção de áudio.');
  }
  render();
}

async function stopSharing() {
  if (!live || !sharing) return;
  const { room, code, session } = live;
  sharing = false;
  activeLocalVideo = null;
  await unpublishLocalScreen(room);
  await api('/api/unshare', { room: code, identity: session.identity, key: session.key }).catch(() => {});
  render();
}

async function switchCurrentScreen() {
  if (!live || switchBusy || shareBusy) return;
  if (live.role === 'viewer' && !sharing) return;
  const opts = await openShareDialog({
    title: 'Trocar tela',
    submitText: 'Escolher tela',
    quality: currentShareOpts.quality,
    audio: currentShareOpts.audio,
  });
  if (!opts) return;
  switchBusy = true;
  render();
  try {
    const newVideo = await replaceScreen(live.room, {
      ...opts,
      beforeUnpublish: video => { activeLocalVideo = video; },
      unpublish: unpublishLocalScreen,
    });
    showLocalScreen(live.room, newVideo);
    currentShareOpts = opts;
    savePreferredQuality(opts.quality);
    watchLocalVideoEnded(newVideo);
    if (live.role === 'host') {
      $('host-status').textContent = '';
      $('host-audio').hidden = !opts.audio || hasAudio(live.room.localParticipant);
    } else if (opts.audio && !hasAudio(live.room.localParticipant)) {
      toast('Sua tela está sem áudio. Use "Trocar tela" e escolha a janela do aplicativo, uma aba ou a tela inteira marcando a opção de áudio.');
    }
  } catch (err) {
    if (err.name === 'NotAllowedError') {
      toast('Troca cancelada. A tela anterior continua no ar.', 3500);
    } else if (err.lostPrevious) {
      console.error(err);
      if (live?.role === 'viewer') {
        sharing = false;
        activeLocalVideo = null;
        api('/api/unshare', { room: live.code, identity: live.session.identity, key: live.session.key }).catch(() => {});
        toast('Erro ao publicar a nova tela. Sua transmissão foi interrompida.');
      } else if (live?.role === 'host') {
        activeLocalVideo = null;
        $('host-status').textContent = 'Erro ao publicar a nova tela. Clique em "Trocar tela" para tentar novamente.';
        toast('Erro ao publicar a nova tela. Clique em "Trocar tela" para tentar novamente.');
      }
    } else {
      console.error(err);
      toast('Não foi possível trocar a tela.');
    }
  } finally {
    switchBusy = false;
    render();
  }
}

$('share').addEventListener('click', async () => {
  if (live?.role !== 'viewer' || shareBusy || switchBusy) return;
  if (sharing) {
    shareBusy = true;
    render();
    try {
      await stopSharing();
    } finally {
      shareBusy = false;
      render();
    }
    return;
  }
  const opts = await openShareDialog({
    title: 'Transmitir minha tela',
    submitText: 'Transmitir',
    quality: preferredQuality(),
    audio: false,
  });
  if (!opts) return;
  shareBusy = true;
  render();
  try {
    await startSharing(opts);
  } finally {
    shareBusy = false;
    render();
  }
});

$('switch-screen').addEventListener('click', () => switchCurrentScreen());
$('host-switch').addEventListener('click', () => switchCurrentScreen());

for (const ev of ['click', 'dblclick', 'pointerdown']) {
  $('share-dialog').addEventListener(ev, e => e.stopPropagation());
}
$('share-dialog-form').addEventListener('submit', e => {
  e.preventDefault();
  closeShareDialog({
    quality: $('dialog-quality').value,
    audio: $('dialog-audio').checked,
  });
});
$('share-dialog-cancel').addEventListener('click', () => closeShareDialog(null));
$('share-dialog').addEventListener('close', () => {
  if (shareDialogResolve) {
    const resolve = shareDialogResolve;
    shareDialogResolve = null;
    resolve(null);
  }
  if (isControlsVisible()) scheduleHideControls();
});

$('unmute').addEventListener('click', async () => {
  try {
    await live?.room.startAudio();
    const results = await Promise.allSettled([...tiles.values()].map(t => t.audio.srcObject && t.audio.play()));
    const blocked = results.some(r => r.status === 'rejected' && r.reason?.name === 'NotAllowedError');
    if (!blocked || live?.room.canPlaybackAudio) {
      $('unmute').hidden = true;
    }
  } catch (err) {
    console.error(err);
  }
});

// ---------- Estatísticas, pessoas e controles ----------

function isControlsVisible() {
  return $('stage').classList.contains('show-controls');
}

function activeVideoTile() {
  if (!live || focus === null) return null;
  const tile = tiles.get(focus);
  return tile?.hasVideo ? tile : null;
}

function setStatsOpen(open) {
  statsOpen = Boolean(open);
  $('quality-box').classList.toggle('stats-open', statsOpen);
  $('stream-quality').setAttribute('aria-expanded', String(statsOpen));
  $('stream-stats').hidden = !statsOpen;
  if (statsOpen) {
    updateStreamQuality();
    startQualityPolling();
  } else if (!isControlsVisible()) {
    stopQualityPolling();
  }
}

function updatePeople() {
  if (!live) {
    $('people-btn').hidden = true;
    return;
  }
  const showBtn = live.role === 'viewer' || document.fullscreenElement === $('stage');
  $('people-btn').hidden = !showBtn;
  if (!showBtn && peopleOpen) setPeopleOpen(false);

  const participants = [live.room.localParticipant, ...live.room.remoteParticipants.values()].sort((a, b) => {
    if (a.identity === 'host') return -1;
    if (b.identity === 'host') return 1;
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    return (a.name || 'Alguém').localeCompare(b.name || 'Alguém', 'pt-BR');
  });

  $('people-count').textContent = participants.length;
  $('people-viewer-count').textContent = participants.filter(p => p.identity !== 'host').length;
  $('people-viewer-max').textContent = live.session.maxViewers || 5;
  const rows = participants.map(p => {
    const isHost = p.identity === 'host';
    const baseName = p.name || (isHost ? 'Anfitrião' : 'Alguém');
    const displayName = p.isLocal
      ? (baseName === 'Alguém' ? 'Você' : `${baseName} (você)`)
      : baseName;
    const suffix = p.getTrackPublication(Track.Source.ScreenShare) ? ' · transmitindo' : '';
    return displayName + suffix;
  });
  const key = rows.join('|');
  if (key !== lastPeopleKey) {
    lastPeopleKey = key;
    $('people-list').replaceChildren(...rows.map(text => {
      const li = document.createElement('li');
      li.textContent = text;
      return li;
    }));
  }
}

function setPeopleOpen(open) {
  peopleOpen = Boolean(open);
  if (peopleOpen && shortcutsOpen) setShortcutsOpen(false);
  $('people-panel').hidden = !peopleOpen;
  $('people-btn').setAttribute('aria-expanded', String(peopleOpen));
  if (peopleOpen) updatePeople();
}

function setShortcutsOpen(open) {
  shortcutsOpen = Boolean(open);
  if (shortcutsOpen && peopleOpen) setPeopleOpen(false);
  $('shortcuts-panel').hidden = !shortcutsOpen;
  $('shortcuts-btn').setAttribute('aria-expanded', String(shortcutsOpen));
}

async function updateStreamQuality() {
  const seq = ++qualityReqSeq;
  const tile = activeVideoTile();
  if (!tile) {
    $('quality-box').hidden = true;
    $('stream-quality').textContent = '';
    $('stream-stats').replaceChildren();
    return;
  }
  if (!isControlsVisible() && !statsOpen) return;
  const { label, details } = await readTileStreamQuality(tile);
  if (seq !== qualityReqSeq || (!isControlsVisible() && !statsOpen) || activeVideoTile() !== tile) return;
  $('stream-quality').textContent = label;
  $('quality-box').hidden = !label;
  if (statsOpen) {
    renderStreamStats($('stream-stats'), details);
    $('stream-stats').hidden = !details.length;
  }
}

function stopQualityPolling() {
  if (qualityPollTimer) clearInterval(qualityPollTimer);
  qualityPollTimer = null;
  for (const t of tiles.values()) t.lastStats = null;
}

function startQualityPolling() {
  if (qualityPollTimer) return;
  qualityPollTimer = setInterval(updateStreamQuality, 1000);
}

function scheduleHideControls() {
  clearTimeout(controlsHideTimer);
  controlsHideTimer = null;
  if (!controlsPointerDown) {
    controlsHideTimer = setTimeout(hideControls, CONTROLS_HIDE_MS);
  }
}

function showControls({ persist = false } = {}) {
  $('stage').classList.add('show-controls');
  updateStreamQuality();
  startQualityPolling();
  if (persist) {
    clearTimeout(controlsHideTimer);
    controlsHideTimer = null;
  } else {
    scheduleHideControls();
  }
}

function hideControls() {
  clearTimeout(controlsHideTimer);
  controlsHideTimer = null;
  if (!statsOpen) {
    stopQualityPolling();
    qualityReqSeq++;
  }
  $('stage').classList.remove('show-controls');
}

const stageEl = $('stage');
const controlsEl = stageEl.querySelector('.controls');
if (isIOS) stageEl.classList.add('no-volume-slider');

for (const ev of ['click', 'dblclick', 'pointerdown']) {
  $('quality-box').addEventListener(ev, e => e.stopPropagation());
  $('people-panel').addEventListener(ev, e => e.stopPropagation());
  $('shortcuts-panel').addEventListener(ev, e => e.stopPropagation());
}
$('stream-quality').addEventListener('click', () => setStatsOpen(!statsOpen));
$('people-btn').addEventListener('click', () => {
  setPeopleOpen(!peopleOpen);
  showControls();
});
$('people-close').addEventListener('click', () => setPeopleOpen(false));
$('shortcuts-btn').addEventListener('click', () => {
  setShortcutsOpen(!shortcutsOpen);
  showControls();
});
$('shortcuts-close').addEventListener('click', () => setShortcutsOpen(false));

$('watch-quality').addEventListener('focus', () => showControls({ persist: true }));
$('watch-quality').addEventListener('blur', () => {
  if (isControlsVisible()) scheduleHideControls();
});
$('watch-quality').addEventListener('change', () => {
  watchQuality = $('watch-quality').value;
  applyWatchQualityAll({ forceAuto: watchQuality === 'auto' });
  $('watch-quality').blur();
  showControls();
});

stageEl.addEventListener('pointermove', e => {
  if (e.pointerType === 'touch') return;
  if (lastPointerPos && e.clientX === lastPointerPos.x && e.clientY === lastPointerPos.y) return;
  lastPointerPos = { x: e.clientX, y: e.clientY };
  showControls();
});

stageEl.addEventListener('pointerleave', e => {
  if (e.pointerType === 'touch') return;
  lastPointerPos = null;
  if (!controlsPointerDown) hideControls();
});

controlsEl.addEventListener('pointerdown', () => {
  controlsPointerDown = true;
  showControls({ persist: true });
});

window.addEventListener('pointerup', () => {
  if (!controlsPointerDown) return;
  controlsPointerDown = false;
  if (isControlsVisible()) scheduleHideControls();
});

window.addEventListener('pointercancel', () => {
  if (!controlsPointerDown) return;
  controlsPointerDown = false;
  if (isControlsVisible()) scheduleHideControls();
});

document.addEventListener('fullscreenchange', () => {
  lastPointerPos = null;
  if (live?.role === 'host' && !document.fullscreenElement && peopleOpen) setPeopleOpen(false);
  if (live) render();
  if (isControlsVisible()) scheduleHideControls();
});

document.addEventListener('keydown', e => {
  if ($('view-live').hidden || e.ctrlKey || e.metaKey || e.altKey || $('share-dialog').open) return;
  const tag = e.target?.tagName;
  const isTextField = (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(e.target.type)) ||
    tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
  if (e.key === 'Escape') {
    if (peopleOpen) setPeopleOpen(false);
    if (statsOpen) setStatsOpen(false);
    if (shortcutsOpen) setShortcutsOpen(false);
    return;
  }
  if (isTextField) return;
  const key = e.key.toLowerCase();
  if (key === 'f') {
    e.preventDefault();
    $('fullscreen').click();
  } else if (key === 'm') {
    e.preventDefault();
    $('mute').click();
    showControls();
  } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    if (tag === 'INPUT' && e.target.type === 'range') return;
    e.preventDefault();
    const delta = e.key === 'ArrowUp' ? 0.05 : -0.05;
    const next = Math.min(1, Math.max(0, Math.round((Number($('volume').value) + delta) * 20) / 20));
    $('volume').value = String(next);
    writeStorage(STORAGE_VOLUME, next);
    if (next > 0) $('mute').dataset.muted = '0';
    syncAudioElements();
    showControls();
  } else if (key === 'g') {
    const list = [...tiles.values()].filter(t => t.hasVideo);
    if (list.length > 1) {
      e.preventDefault();
      setFocus(null);
      showControls();
    }
  } else if (/^[1-9]$/.test(e.key)) {
    const list = [...tiles.values()].filter(t => t.hasVideo);
    const target = list[Number(e.key) - 1];
    if (list.length > 1 && target) {
      e.preventDefault();
      setFocus(target.identity);
      showControls();
    }
  } else if (key === 'i') {
    if (activeVideoTile()) {
      e.preventDefault();
      setStatsOpen(!statsOpen);
    }
  } else if (key === 'p') {
    if (!$('people-btn').hidden) {
      e.preventDefault();
      setPeopleOpen(!peopleOpen);
      showControls();
    }
  } else if (e.key === '?') {
    e.preventDefault();
    setShortcutsOpen(!shortcutsOpen);
    showControls();
  }
});

$('volume').addEventListener('input', () => {
  $('mute').dataset.muted = '0';
  writeStorage(STORAGE_VOLUME, $('volume').value);
  syncAudioElements();
  showControls({ persist: controlsPointerDown });
});
$('mute').addEventListener('click', () => {
  $('mute').dataset.muted = $('mute').dataset.muted === '1' ? '0' : '1';
  syncAudioElements();
});
$('fullscreen').addEventListener('click', () => {
  const stage = $('stage');
  const video = tiles.get(focus)?.video || [...tiles.values()].find(t => t.hasVideo)?.video;
  if (document.fullscreenElement) document.exitFullscreen();
  else if (stage.requestFullscreen) stage.requestFullscreen();
  else if (video?.webkitEnterFullscreen) video.webkitEnterFullscreen(); // iPhone
});
$('tiles').addEventListener('dblclick', () => $('fullscreen').click());
$('tiles').addEventListener('pointerdown', e => {
  lastPointerType = e.pointerType || 'mouse';
});
// Na grade, clicar numa tela coloca ela em destaque. No celular, tocar no vídeo alterna os controles.
$('tiles').addEventListener('click', e => {
  const tile = e.target.closest('.tile');
  if (!tile) return;
  if ($('stage').classList.contains('grid')) setFocus(tile.dataset.id);
  else if (lastPointerType === 'touch' && isControlsVisible()) hideControls();
  else showControls();
});

// ---------- Início e lobby ----------

function prepareHostHome() {
  const btn = $('start-form').querySelector('button');
  $('start-error').textContent = '';
  btn.disabled = false;
  if (!window.isSecureContext) {
    $('start-error').textContent = 'Para compartilhar a tela, abra o FastLive pelo endereço com https:// (o seu domínio).';
    btn.disabled = true;
  } else if (!navigator.mediaDevices?.getDisplayMedia) {
    $('start-error').textContent = 'Este navegador não consegue compartilhar a tela. Use Chrome, Edge ou Firefox no computador.';
    btn.disabled = true;
  }
  if (isFirefox) {
    if (!$('start-error').textContent) $('start-error').textContent = 'No Firefox, o som vai por uma entrada de áudio: quando ele pedir o microfone, escolha "Monitor of …" (Linux) para enviar o som do computador.';
  }
  show('home');
  startLobbyPolling();
}

function stopLobbyPolling() {
  if (lobbyPollTimer) clearInterval(lobbyPollTimer);
  lobbyPollTimer = null;
}

function startLobbyPolling() {
  if (lobbyPollTimer || live || startBusy || joinBusy || document.visibilityState !== 'visible') return;
  if ($('view-home').hidden && $('view-join').hidden) return;
  lobbyPollTimer = setInterval(refreshLobbyState, LOBBY_POLL_MS);
}

$('join-form').addEventListener('submit', e => {
  e.preventDefault();
  if (!live && !joinBusy) watch();
});

async function refreshLobbyState() {
  if (!initialCheckDone || live || startBusy || joinBusy) return;
  const onHome = !$('view-home').hidden;
  const onJoin = !$('view-join').hidden;
  if (!onHome && !onJoin) {
    stopLobbyPolling();
    return;
  }
  try {
    const status = await fetchStatus();
    if (live || startBusy || joinBusy) return;
    if (status.live) {
      showViewerJoin(status, '', { preserveError: onJoin });
    } else if (onJoin) {
      prepareHostHome();
    }
  } catch {}
}

document.addEventListener('visibilitychange', () => {
  syncWakeLock();
  if (document.visibilityState === 'visible') {
    refreshLobbyState();
    startLobbyPolling();
  } else {
    stopLobbyPolling();
  }
});

function restorePreferences() {
  const savedName = readStorage(STORAGE_NAME) || '';
  $('name').value = savedName;
  $('host-name').value = savedName;

  $('quality-select').value = preferredQuality();
  $('audio').checked = false;

  const savedVol = Number(readStorage(STORAGE_VOLUME));
  if (Number.isFinite(savedVol) && savedVol >= 0 && savedVol <= 1) {
    $('volume').value = String(savedVol);
    $('mute').textContent = savedVol === 0 ? '🔇' : '🔊';
  }
}

async function enterUnifiedLink() {
  restorePreferences();
  $('join-title').textContent = 'Conectando ao FastLive';
  $('join-description').textContent = 'Verificando se já existe alguém transmitindo…';
  $('join-meta').hidden = true;
  $('join-form').querySelector('button').disabled = true;
  show('join');
  try {
    const status = await fetchStatus();
    if (!status.live) {
      prepareHostHome();
      return;
    }
    showViewerJoin(status);
  } catch (err) {
    ended('Não foi possível entrar', err.message || 'Atualize a página e tente novamente.');
  } finally {
    initialCheckDone = true;
    startLobbyPolling();
  }
}

enterUnifiedLink();
