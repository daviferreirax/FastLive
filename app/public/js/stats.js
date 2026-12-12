import { LIMIT_LABELS, computeStreamDelta, describeAccel, formatBitrate } from './utils.js';

const { Track } = window.LivekitClient;

export async function readTileStreamQuality(tile) {
  let width = tile.video.videoWidth || 0;
  let height = tile.video.videoHeight || 0;
  let fps = 0;
  let bitrate = 0;
  let codec = '';
  let lossPct = null;
  let jitter = null;
  let rtt = null;
  let accel = '';
  let limitReason = '';

  const track = tile.participant.getTrackPublication(Track.Source.ScreenShare)?.track;
  if (track && typeof track.getRTCStatsReport === 'function') {
    const report = await track.getRTCStatsReport().catch(() => null);
    if (report) {
      const codecs = new Map();
      let candidateRtt = null;
      for (const s of report.values()) {
        if (s.type === 'codec') codecs.set(s.id, s);
        else if (s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected) && Number.isFinite(s.currentRoundTripTime) && s.currentRoundTripTime > 0) {
          candidateRtt = s.currentRoundTripTime;
        }
      }

      if (!tile.isLocal) {
        let inbound = null;
        for (const s of report.values()) {
          if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) {
            inbound = s;
            break;
          }
        }
        if (inbound) {
          if (!width || !height) {
            width = inbound.frameWidth || width;
            height = inbound.frameHeight || height;
          }
          if (Number.isFinite(inbound.framesPerSecond) && inbound.framesPerSecond > 0) {
            fps = inbound.framesPerSecond;
          }
          const delta = computeStreamDelta(tile.lastStats, {
            frames: inbound.framesDecoded,
            bytes: inbound.bytesReceived,
            packetsReceived: inbound.packetsReceived,
            packetsLost: inbound.packetsLost,
            timestamp: inbound.timestamp,
          });
          if (!(fps > 0) && delta.fps > 0) fps = delta.fps;
          if (delta.bitrate > 0) bitrate = delta.bitrate;
          if (delta.lossPct !== null) lossPct = delta.lossPct;

          if (lossPct === null && Number.isFinite(inbound.packetsReceived) && Number.isFinite(inbound.packetsLost) && inbound.packetsReceived + inbound.packetsLost > 0) {
            lossPct = Math.max(0, (inbound.packetsLost / (inbound.packetsReceived + inbound.packetsLost)) * 100);
          }
          if (Number.isFinite(inbound.jitter) && inbound.jitter >= 0) jitter = inbound.jitter;
          accel = describeAccel(inbound.powerEfficientDecoder, inbound.decoderImplementation);
          if (inbound.codecId && codecs.get(inbound.codecId)?.mimeType) {
            codec = codecs.get(inbound.codecId).mimeType.replace(/^video\//i, '').toUpperCase();
          }
          if (Number.isFinite(inbound.timestamp)) {
            tile.lastStats = {
              frames: inbound.framesDecoded,
              bytes: inbound.bytesReceived,
              packetsReceived: inbound.packetsReceived,
              packetsLost: inbound.packetsLost,
              timestamp: inbound.timestamp,
            };
          }
        }
      } else {
        let best = null;
        for (const s of report.values()) {
          if (s.type !== 'outbound-rtp' || (s.kind !== 'video' && s.mediaType !== 'video') || s.active === false) continue;
          const h = s.frameHeight || 0;
          const bestH = best?.frameHeight || 0;
          const hasFps = Number.isFinite(s.framesPerSecond) && s.framesPerSecond > 0;
          const bestHasFps = best && Number.isFinite(best.framesPerSecond) && best.framesPerSecond > 0;
          if (!best || h > bestH || (h === bestH && hasFps && !bestHasFps)) best = s;
        }
        if (best) {
          if (!width || !height) {
            width = best.frameWidth || width;
            height = best.frameHeight || height;
          }
          if (Number.isFinite(best.framesPerSecond) && best.framesPerSecond > 0) {
            fps = best.framesPerSecond;
          }
          const delta = computeStreamDelta(tile.lastStats, {
            frames: best.framesSent,
            bytes: best.bytesSent,
            timestamp: best.timestamp,
          });
          if (!(fps > 0) && delta.fps > 0) fps = delta.fps;
          if (delta.bitrate > 0) bitrate = delta.bitrate;

          if (best.codecId && codecs.get(best.codecId)?.mimeType) {
            codec = codecs.get(best.codecId).mimeType.replace(/^video\//i, '').toUpperCase();
          }
          accel = describeAccel(best.powerEfficientEncoder, best.encoderImplementation);
          if (typeof best.qualityLimitationReason === 'string' && best.qualityLimitationReason) {
            limitReason = LIMIT_LABELS[best.qualityLimitationReason] || best.qualityLimitationReason;
          }
          const remote = best.remoteId && report.get(best.remoteId);
          if (remote && Number.isFinite(remote.roundTripTime) && remote.roundTripTime > 0) {
            rtt = remote.roundTripTime;
          }
          if (Number.isFinite(best.timestamp)) {
            tile.lastStats = {
              frames: best.framesSent,
              bytes: best.bytesSent,
              timestamp: best.timestamp,
            };
          }
        }
      }
      if (rtt === null && candidateRtt !== null) rtt = candidateRtt;
    }
    if (!(bitrate > 0) && Number.isFinite(track.currentBitrate) && track.currentBitrate > 0) {
      bitrate = track.currentBitrate;
    }
    if (!(fps > 0)) {
      const settingsFps = track.mediaStreamTrack?.getSettings?.()?.frameRate;
      if (Number.isFinite(settingsFps) && settingsFps > 0) fps = settingsFps;
    }
  }

  if (accel) tile.lastAccel = accel;
  else accel = tile.lastAccel;
  if (limitReason) tile.lastLimit = limitReason;
  else if (tile.isLocal) limitReason = tile.lastLimit;

  const res = width > 0 && height > 0 ? Math.min(width, height) : 0;
  if (!res) return { label: '', details: [] };
  const label = fps >= 1 ? `${res}p · ${Math.round(fps)} fps` : `${res}p`;
  const details = [
    ['Resolução', `${width}×${height}`],
    ['Quadros', fps >= 1 ? `${Math.round(fps)} fps` : '—'],
  ];
  const bitrateText = formatBitrate(bitrate);
  if (bitrateText) details.push(['Bitrate', bitrateText]);
  if (codec) details.push(['Codec', codec]);
  if (accel) details.push([tile.isLocal ? 'Encoder' : 'Decoder', accel]);
  if (tile.isLocal && limitReason) details.push(['Limite', limitReason]);
  if (!tile.isLocal && lossPct !== null) {
    details.push(['Perda', lossPct === 0 ? '0%' : `${lossPct.toFixed(1).replace('.', ',')}%`]);
  }
  if (!tile.isLocal && Number.isFinite(jitter) && jitter >= 0) {
    details.push(['Jitter', `${Math.round(jitter * 1000)} ms`]);
  }
  if (Number.isFinite(rtt) && rtt > 0) {
    details.push(['Latência', `${Math.round(rtt * 1000)} ms`]);
  }
  return { label, details };
}

export function renderStreamStats(container, details) {
  const nodes = [];
  for (const [key, val] of details) {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.textContent = val;
    nodes.push(dt, dd);
  }
  container.replaceChildren(...nodes);
}
