import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCaptureConfig,
  computeStreamDelta,
  describeAccel,
  formatBitrate,
  formatLobbyMeta,
  preferredVideoCodec,
} from './public/js/utils.js';

test('formatBitrate formata kbps e Mbps em pt-BR', () => {
  assert.equal(formatBitrate(0), '');
  assert.equal(formatBitrate(-10), '');
  assert.equal(formatBitrate(450_000), '450 kbps');
  assert.equal(formatBitrate(3_500_000), '3,5 Mbps');
});

test('describeAccel identifica Hardware, Software e Misto', () => {
  assert.equal(describeAccel(true, 'MediaFoundationVideoEncodeAccelerator'), 'Hardware');
  assert.equal(describeAccel(false, 'OpenH264'), 'Software (OpenH264)');
  assert.equal(describeAccel(false, 'SimulcastEncoderAdapter (ExternalEncoder, libvpx)'), 'Misto (GPU+CPU)');
  assert.equal(describeAccel(true, ''), 'Hardware');
  assert.equal(describeAccel(false, ''), 'Software');
  assert.equal(describeAccel(undefined, ''), '');
});

test('formatLobbyMeta resume transmissores e contagem de espectadores', () => {
  assert.equal(formatLobbyMeta({ broadcasters: ['Davi'], viewers: 2, maxViewers: 10 }), 'Davi transmitindo · 2 de 10 assistindo');
  assert.equal(formatLobbyMeta({ broadcasters: ['Davi', 'Lucas', 'Ana'], viewers: 3, maxViewers: 10 }), 'Davi e Lucas +1 transmitindo · 3 de 10 assistindo');
  assert.equal(formatLobbyMeta({ broadcasters: [], viewers: 0, maxViewers: 10 }), '0 de 10 assistindo');
});

test('buildCaptureConfig usa 1080p padrão e respeita áudio opcional', () => {
  const cfgDefault = buildCaptureConfig('invalida', false);
  assert.equal(cfgDefault.q.resolution.height, 1080);
  assert.equal(cfgDefault.q.resolution.frameRate, 30);
  assert.equal(cfgDefault.captureOptions.audio, false);

  const cfg720 = buildCaptureConfig('720', true);
  assert.equal(cfg720.q.resolution.height, 720);
  assert.deepEqual(cfg720.captureOptions.audio, {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  });
});

test('preferredVideoCodec prefere H264 e faz fallback para VP8', () => {
  assert.equal(preferredVideoCodec(() => ({ codecs: [{ mimeType: 'video/VP8' }, { mimeType: 'video/H264' }] })), 'h264');
  assert.equal(preferredVideoCodec(() => ({ codecs: [{ mimeType: 'video/VP8' }] })), 'vp8');
  assert.equal(preferredVideoCodec(() => { throw new Error('nope'); }), 'vp8');
});

test('computeStreamDelta calcula FPS/bitrate/perda e ignora pausas longas (>5s)', () => {
  const prev = { frames: 100, bytes: 1_000_000, packetsReceived: 1000, packetsLost: 10, timestamp: 10_000 };
  const nextOk = { frames: 130, bytes: 1_500_000, packetsReceived: 1100, packetsLost: 12, timestamp: 11_000 };
  const ok = computeStreamDelta(prev, nextOk);
  assert.equal(ok.fps, 30);
  assert.equal(ok.bitrate, 4_000_000);
  assert.ok(Math.abs(ok.lossPct - (2 / 102) * 100) < 0.001);

  // Após 60 segundos sem polling, não distorce bitrate com média antiga.
  const nextStale = { frames: 1900, bytes: 20_000_000, packetsReceived: 5000, packetsLost: 50, timestamp: 70_000 };
  const stale = computeStreamDelta(prev, nextStale);
  assert.equal(stale.fps, 0);
  assert.equal(stale.bitrate, 0);
  assert.equal(stale.lossPct, null);
});
