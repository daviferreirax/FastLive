import { buildCaptureConfig, preferredVideoCodec } from './utils.js';

const { RoomEvent, Track, AudioPresets } = window.LivekitClient;

export const isFirefox = /firefox/i.test(navigator.userAgent);
export const isIOS = /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const canCapture = window.isSecureContext && !!navigator.mediaDevices?.getDisplayMedia;

const PREFERRED_VIDEO_CODEC = preferredVideoCodec();
const SCREEN_PUBLISH = {
  videoCodec: PREFERRED_VIDEO_CODEC,
  backupCodec: PREFERRED_VIDEO_CODEC === 'h264' ? { codec: 'vp8' } : false,
  simulcast: false,
  degradationPreference: 'maintain-framerate',
  audioPreset: AudioPresets.musicHighQualityStereo,
  dtx: false,
  red: true,
  forceStereo: true,
};

const MIC_CAPTURE = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 };
const MIC_PUBLISH = { audioPreset: AudioPresets.musicHighQualityStereo, dtx: false, red: true, forceStereo: true };

// O SDK LiveKit usado aqui ainda não repassa windowAudio para getDisplayMedia.
// Injeta a opção só durante a chamada de captura; Chrome recente pode então
// oferecer o áudio do aplicativo selecionado, em vez da mixagem inteira do sistema.
export async function createScreenTracksWithWindowAudio(participant, options) {
  const mediaDevices = navigator.mediaDevices;
  const original = mediaDevices.getDisplayMedia;
  const wrapped = function (constraints) {
    if (mediaDevices.getDisplayMedia === wrapped) mediaDevices.getDisplayMedia = original;
    return original.call(mediaDevices, { ...constraints, windowAudio: options.audio ? 'window' : 'exclude' });
  };
  mediaDevices.getDisplayMedia = wrapped;
  try {
    return await participant.createScreenTracks(options);
  } finally {
    if (mediaDevices.getDisplayMedia === wrapped) mediaDevices.getDisplayMedia = original;
  }
}

export function hasAudio(participant) {
  return !!(participant.getTrackPublication(Track.Source.ScreenShareAudio) || participant.getTrackPublication(Track.Source.Microphone));
}

export async function publishCapturedTracks(room, tracks, q, audio) {
  const lp = room.localParticipant;
  try {
    for (const track of tracks) {
      await lp.publishTrack(track, { ...SCREEN_PUBLISH, screenShareEncoding: q.encoding });
    }
  } catch (err) {
    tracks.forEach(t => t.stop());
    throw err;
  }
  // O Firefox não manda o som junto com a tela: usa uma entrada de áudio (no Linux,
  // "Monitor of …" envia o som do computador). Nos outros navegadores isso pegaria o
  // microfone, então ali só avisamos que a tela está sem áudio.
  if (audio && isFirefox && !tracks.some(t => t.kind === Track.Kind.Audio)) {
    try {
      await lp.setMicrophoneEnabled(true, MIC_CAPTURE, MIC_PUBLISH);
    } catch (err) {
      console.error('Sem entrada de áudio:', err);
    }
  }
  return tracks.find(t => t.kind === Track.Kind.Video) || null;
}

export async function publishScreen(room, { quality = '1080', audio = false, beforePublish } = {}) {
  const { q, captureOptions } = buildCaptureConfig(quality, audio);
  const tracks = await createScreenTracksWithWindowAudio(room.localParticipant, captureOptions);
  if (beforePublish) {
    try {
      await beforePublish();
    } catch (err) {
      tracks.forEach(t => t.stop());
      throw err;
    }
  }
  return publishCapturedTracks(room, tracks, q, audio);
}

// Captura a nova tela antes de remover a atual: se o usuário cancelar o seletor,
// a transmissão anterior continua no ar sem interromper a sala.
export async function replaceScreen(room, { quality = '1080', audio = false, beforeUnpublish, unpublish } = {}) {
  const { q, captureOptions } = buildCaptureConfig(quality, audio);
  const tracks = await createScreenTracksWithWindowAudio(room.localParticipant, captureOptions);
  const newVideo = tracks.find(t => t.kind === Track.Kind.Video) || null;
  if (beforeUnpublish) beforeUnpublish(newVideo);
  await unpublish(room);
  try {
    return await publishCapturedTracks(room, tracks, q, audio);
  } catch (err) {
    err.lostPrevious = true;
    throw err;
  }
}

export async function unpublishScreenTracks(room) {
  const lp = room.localParticipant;
  for (const source of [Track.Source.ScreenShare, Track.Source.ScreenShareAudio, Track.Source.Microphone]) {
    const pub = lp.getTrackPublication(source);
    if (pub?.track) await lp.unpublishTrack(pub.track, true).catch(() => {});
  }
}

// Espera o servidor liberar a publicação (chega pela conexão com o LiveKit).
export function waitForPermission(room) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!room.localParticipant.permissions?.canPublish) return;
      clearTimeout(timer);
      room.off(RoomEvent.ParticipantPermissionsChanged, check);
      resolve();
    };
    const timer = setTimeout(() => {
      room.off(RoomEvent.ParticipantPermissionsChanged, check);
      reject(new Error('O servidor demorou para liberar a transmissão. Tente de novo.'));
    }, 8000);
    room.on(RoomEvent.ParticipantPermissionsChanged, check);
    check();
  });
}
