// Funções puras e constantes compartilhadas do frontend (testáveis sem DOM).

// Qualidades que quem transmite pode escolher (camada única a 30 fps para favorecer aceleração por hardware).
export const QUALITIES = {
  '720': {
    resolution: { width: 1280, height: 720, frameRate: 30 },
    encoding: { maxBitrate: 3_000_000, maxFramerate: 30 },
  },
  '1080': {
    resolution: { width: 1920, height: 1080, frameRate: 30 },
    encoding: { maxBitrate: 5_000_000, maxFramerate: 30 },
  },
};

export const SCREEN_CAPTURE = {
  contentHint: 'motion',
  selfBrowserSurface: 'exclude',
  surfaceSwitching: 'include',
  systemAudio: 'include',
};

export const WATCH_QUALITY_DIMS = {
  '1080': { width: 1920, height: 1080 },
  '720': { width: 1280, height: 720 },
  '360': { width: 640, height: 360 },
};

export const LIMIT_LABELS = {
  none: 'Nenhum',
  cpu: 'CPU',
  bandwidth: 'Rede (upload)',
  other: 'Outro',
};

export function preferredVideoCodec(getCapabilities = globalThis.RTCRtpSender?.getCapabilities?.bind(globalThis.RTCRtpSender)) {
  try {
    const codecs = getCapabilities?.('video')?.codecs || [];
    if (codecs.some(c => /^video\/h264$/i.test(c.mimeType))) return 'h264';
  } catch {}
  return 'vp8';
}

export function buildCaptureConfig(quality, audio) {
  const q = QUALITIES[quality] || QUALITIES['1080'];
  return {
    q,
    captureOptions: {
      ...SCREEN_CAPTURE,
      resolution: q.resolution,
      audio: audio && { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    },
  };
}

export function formatBitrate(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1).replace('.', ',')} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

export function describeAccel(powerEfficient, impl) {
  const text = typeof impl === 'string' ? impl.trim() : '';
  if (text) {
    const hasHw = /External|MediaFoundation|D3D11|DXVA|NVENC|NVDEC|AMF|QSV|VAAPI|VideoToolbox|VDAVideo|MediaCodec/i.test(text);
    const hasSw = /libvpx|OpenH264|FFmpeg|dav1d|libaom|Software/i.test(text);
    if (hasHw && hasSw) return 'Misto (GPU+CPU)';
    if (hasHw) return 'Hardware';
    if (hasSw) {
      const swName = text.match(/OpenH264|FFmpeg|libvpx|dav1d|libaom/i)?.[0];
      return swName ? `Software (${swName})` : 'Software';
    }
  }
  if (typeof powerEfficient === 'boolean') return powerEfficient ? 'Hardware' : 'Software';
  return '';
}

export function formatLobbyMeta(status) {
  const parts = [];
  if (status?.broadcasters?.length) {
    const names = status.broadcasters.slice(0, 2).join(' e ');
    const extra = status.broadcasters.length > 2 ? ` +${status.broadcasters.length - 2}` : '';
    parts.push(`${names}${extra} transmitindo`);
  }
  if (Number.isFinite(status?.viewers) && Number.isFinite(status?.maxViewers)) {
    parts.push(`${status.viewers} de ${status.maxViewers} assistindo`);
  }
  return parts.join(' · ');
}

// Calcula deltas de FPS, bitrate e perda apenas em intervalos curtos (<= maxDtSec)
// para evitar médias distorcidas quando o polling foi pausado por muito tempo.
export function computeStreamDelta(prev, current, { maxDtSec = 5 } = {}) {
  const result = { fps: 0, bitrate: 0, lossPct: null };
  if (!prev || !current || !Number.isFinite(current.timestamp) || !Number.isFinite(prev.timestamp)) {
    return result;
  }
  const dt = (current.timestamp - prev.timestamp) / 1000;
  if (!(dt > 0) || dt > maxDtSec) return result;

  if (Number.isFinite(current.frames) && Number.isFinite(prev.frames) && current.frames >= prev.frames) {
    result.fps = (current.frames - prev.frames) / dt;
  }
  if (Number.isFinite(current.bytes) && Number.isFinite(prev.bytes) && current.bytes >= prev.bytes) {
    result.bitrate = ((current.bytes - prev.bytes) * 8) / dt;
  }
  if (
    Number.isFinite(current.packetsReceived) && Number.isFinite(prev.packetsReceived) && current.packetsReceived >= prev.packetsReceived &&
    Number.isFinite(current.packetsLost) && Number.isFinite(prev.packetsLost) && current.packetsLost >= prev.packetsLost
  ) {
    const dRecv = current.packetsReceived - prev.packetsReceived;
    const dLost = current.packetsLost - prev.packetsLost;
    if (dRecv + dLost > 0) result.lossPct = (dLost / (dRecv + dLost)) * 100;
  }
  return result;
}
