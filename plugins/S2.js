'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const {
  downloadContentFromMessage,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  proto
} = require('@whiskeysockets/baileys');

let protobufMinimal = null;
try {
  protobufMinimal = require('protobufjs/minimal');
} catch {
  try { protobufMinimal = require('protobufjs'); } catch {}
}

const execFileAsync = promisify(execFile);
const TEMP_DIR = path.join(process.cwd(), 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

const STICKER_PACK_NAME = '𝑺𝒊𝒓𝒊𝒖𝒔𝑩𝒐𝒕';
const STICKER_AUTHOR = '';
const MAX_VIDEO_SEC = 30;           // Hasta 30 segundos reales (igual que el sticker analizado)
const MAX_WEBP_BYTES = 750 * 1024;  // Margen seguro comprobado (587 KB pasó sin problema; tope WA ~1 MB)

const pendingAudios = new Map();
let cachedWebpCodec = null;

// 🔧 Parche en memoria para Baileys v6.7.x (Lee y escribe Sound Stickers 2026)
function patchProtoForSoundStickers() {
  const Message = proto.Message;
  const StickerMessage = proto.Message?.StickerMessage;
  const AudioMessage = proto.Message?.AudioMessage;
  const FutureProofMessage = proto.Message?.FutureProofMessage;

  if (StickerMessage && AudioMessage && !StickerMessage._soundStickerPatched) {
    const origEncode = StickerMessage.encode.bind(StickerMessage);
    StickerMessage.encode = function (message, writer) {
      writer = origEncode(message, writer);
      if (message && message.audioMessage != null) {
        AudioMessage.encode(message.audioMessage, writer.uint32(210).fork()).ldelim();
      }
      return writer;
    };

    const origDecode = StickerMessage.decode.bind(StickerMessage);
    StickerMessage.decode = function (reader, length) {
      let r = reader;
      if (!(r && typeof r.uint32 === 'function')) {
        if (protobufMinimal) r = protobufMinimal.Reader.create(reader);
        else return origDecode(reader, length);
      }
      const startPos = r.pos;
      const endPos = length === undefined ? r.len : r.pos + length;
      const res = origDecode(r, length);
      try {
        if (!res.audioMessage && r.buf && endPos > startPos) {
          const scan = r.constructor.create(r.buf);
          scan.pos = startPos;
          while (scan.pos < endPos) {
            const tag = scan.uint32();
            if (tag === 210) res.audioMessage = AudioMessage.decode(scan, scan.uint32());
            else scan.skipType(tag & 7);
          }
        }
      } catch {}
      return res;
    };

    const origFromObject = StickerMessage.fromObject.bind(StickerMessage);
    StickerMessage.fromObject = function (object) {
      const res = origFromObject(object);
      if (object && object.audioMessage != null) {
        res.audioMessage = AudioMessage.fromObject(object.audioMessage);
      }
      return res;
    };

    const origToObject = StickerMessage.toObject.bind(StickerMessage);
    StickerMessage.toObject = function (message, options) {
      const obj = origToObject(message, options);
      if (message && message.audioMessage != null) {
        obj.audioMessage = AudioMessage.toObject(message.audioMessage, options);
      }
      return obj;
    };

    StickerMessage._soundStickerPatched = true;
  }

  if (Message && FutureProofMessage && !Message._audioStickerWrapperPatched) {
    const origMsgEncode = Message.encode.bind(Message);
    Message.encode = function (message, writer) {
      writer = origMsgEncode(message, writer);
      if (message && message.audioStickerMessage != null) {
        FutureProofMessage.encode(message.audioStickerMessage, writer.uint32(1074).fork()).ldelim();
      }
      return writer;
    };

    const origMsgDecode = Message.decode.bind(Message);
    Message.decode = function (reader, length) {
      let r = reader;
      if (!(r && typeof r.uint32 === 'function')) {
        if (protobufMinimal) r = protobufMinimal.Reader.create(reader);
        else return origMsgDecode(reader, length);
      }
      const startPos = r.pos;
      const endPos = length === undefined ? r.len : r.pos + length;
      const res = origMsgDecode(r, length);
      try {
        if (!res.audioStickerMessage && r.buf && endPos > startPos) {
          const scan = r.constructor.create(r.buf);
          scan.pos = startPos;
          while (scan.pos < endPos) {
            const tag = scan.uint32();
            if (tag === 1074) res.audioStickerMessage = FutureProofMessage.decode(scan, scan.uint32());
            else scan.skipType(tag & 7);
          }
        }
      } catch {}
      return res;
    };

    const origMsgFromObject = Message.fromObject.bind(Message);
    Message.fromObject = function (object) {
      const res = origMsgFromObject(object);
      if (object && object.audioStickerMessage != null) {
        res.audioStickerMessage = FutureProofMessage.fromObject(object.audioStickerMessage);
      }
      return res;
    };

    Message._audioStickerWrapperPatched = true;
  }
}

patchProtoForSoundStickers();

async function getBestWebpAnimCodec() {
  if (cachedWebpCodec) return cachedWebpCodec;
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { timeout: 10000 });
    cachedWebpCodec = /\blibwebp_anim\b/.test(stdout) ? 'libwebp_anim' : 'libwebp';
  } catch {
    cachedWebpCodec = 'libwebp';
  }
  return cachedWebpCodec;
}

function unwrapMessage(message = {}) {
  if (!message) return {};
  if (message.audioStickerMessage?.message) return unwrapMessage(message.audioStickerMessage.message);
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  return message;
}

function getQuotedMessage(msg) {
  const m = unwrapMessage(msg.message);
  const context =
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.documentMessage?.contextInfo;
  return context?.quotedMessage ? unwrapMessage(context.quotedMessage) : null;
}

function getMediaInfo(message) {
  if (!message) return null;
  if (message.stickerMessage) {
    return { kind: 'sticker', media: message.stickerMessage, downloadType: 'sticker' };
  }
  if (message.videoMessage) {
    return { kind: 'video', media: message.videoMessage, downloadType: 'video' };
  }
  if (message.imageMessage) {
    return { kind: 'image', media: message.imageMessage, downloadType: 'image' };
  }
  if (message.audioMessage) {
    return { kind: 'audio', media: message.audioMessage, downloadType: 'audio' };
  }
  if (message.documentMessage) {
    const mime = (message.documentMessage.mimetype || '').toLowerCase();
    const fname = (message.documentMessage.fileName || '').toLowerCase();
    if (mime.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi|3gp)$/.test(fname)) {
      return { kind: 'video', media: message.documentMessage, downloadType: 'document' };
    }
    if (mime.startsWith('image/') || /\.(jpg|jpeg|png|webp|bmp)$/.test(fname)) {
      return { kind: 'image', media: message.documentMessage, downloadType: 'document' };
    }
    if (mime.startsWith('audio/') || /\.(mp3|ogg|opus|m4a|wav|aac|flac)$/.test(fname)) {
      return { kind: 'audio', media: message.documentMessage, downloadType: 'document' };
    }
  }
  return null;
}

async function downloadMedia(media, downloadType) {
  const stream = await downloadContentFromMessage(media, downloadType);
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function createExif(packName = STICKER_PACK_NAME, author = STICKER_AUTHOR) {
  const json = {
    'sticker-pack-id': 'com.siriusbot.soundsticker30s',
    'sticker-pack-name': packName,
    'sticker-pack-publisher': author,
    emojis: ['🔊']
  };
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00
  ]);
  exifHeader.writeUIntLE(jsonBuffer.length, 14, 4);
  return Buffer.concat([exifHeader, jsonBuffer]);
}

async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type,width,height,side_data_list:stream_tags=rotate',
      '-of', 'json',
      filePath
    ]);
    const parsed = JSON.parse(stdout || '{}');
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const hasAudio = streams.some(s => s.codec_type === 'audio');
    const vStream = streams.find(s => s.codec_type === 'video') || {};
    let width = Number(vStream.width || 0);
    let height = Number(vStream.height || 0);

    let rot = Number(vStream.tags?.rotate || 0);
    if (!rot && Array.isArray(vStream.side_data_list)) {
      const disp = vStream.side_data_list.find(s => typeof s.rotation === 'number');
      if (disp) rot = disp.rotation;
    }
    if (Math.abs(rot) === 90 || Math.abs(rot) === 270) {
      [width, height] = [height, width];
    }

    const duration = parseFloat(parsed.format?.duration || '0') || 0;
    return { hasAudio, duration, width, height };
  } catch {
    return { hasAudio: true, duration: 10, width: 0, height: 0 };
  }
}

async function inspectExistingWebp(webpPath, stickerMeta = {}) {
  try {
    const { stdout } = await execFileAsync('webpmux', ['-info', webpPath], { timeout: 15000 });
    const sizeMatch = stdout.match(/Canvas size:\s*(\d+)\s*x\s*(\d+)/i);
    const framesMatch = stdout.match(/Number of frames:\s*(\d+)/i);
    const width = sizeMatch ? parseInt(sizeMatch[1], 10) : (Number(stickerMeta.width) || 512);
    const height = sizeMatch ? parseInt(sizeMatch[2], 10) : (Number(stickerMeta.height) || 512);
    const isAnimated = framesMatch ? parseInt(framesMatch[1], 10) > 1 : !!stickerMeta.isAnimated;
    return { width, height, isAnimated };
  } catch {
    return {
      width: Number(stickerMeta.width) || 512,
      height: Number(stickerMeta.height) || 512,
      isAnimated: !!stickerMeta.isAnimated
    };
  }
}

// 🖤 Detector ultrarrápido de rayas negras (solo analiza 4 frames por punto -> ~0.2s)
async function detectAutoCropFast(filePath, meta = {}, isImage = false, maxSec = MAX_VIDEO_SEC) {
  try {
    const clipDur = isImage ? 0 : Math.min(meta.duration || maxSec, maxSec);
    const samplePoints = (!isImage && clipDur > 3)
      ? [clipDur * 0.25, clipDur * 0.70]
      : [0];

    let minX = Infinity;
    let minY = Infinity;
    let maxRight = 0;
    let maxBottom = 0;
    let foundAny = false;

    for (const sec of samplePoints) {
      const args = isImage
        ? ['-i', filePath, '-vf', 'cropdetect=limit=28:round=2:reset=0', '-f', 'null', '-']
        : ['-ss', sec.toFixed(2), '-i', filePath, '-frames:v', '4', '-vf', 'cropdetect=limit=28:round=2:reset=0', '-an', '-f', 'null', '-'];

      try {
        const { stderr } = await execFileAsync('ffmpeg', args, { maxBuffer: 4 * 1024 * 1024, timeout: 20000 });
        const matches = [...String(stderr || '').matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
        if (!matches.length) continue;

        const last = matches[matches.length - 1];
        const w = Number(last[1]);
        const h = Number(last[2]);
        const x = Number(last[3]);
        const y = Number(last[4]);

        if (w >= 64 && h >= 64) {
          foundAny = true;
          minX = Math.min(minX, x);
          minY = Math.min(minY, y);
          maxRight = Math.max(maxRight, x + w);
          maxBottom = Math.max(maxBottom, y + h);
        }
      } catch {}
    }

    if (!foundAny) return null;

    const x = minX - (minX % 2);
    const y = minY - (minY % 2);
    const w = (maxRight - x) - ((maxRight - x) % 2);
    const h = (maxBottom - y) - ((maxBottom - y) % 2);

    if (w < 64 || h < 64) return null;

    if (meta.width && meta.height) {
      const trimsRealBars = (w < meta.width - 8) || (h < meta.height - 8);
      const areaRatio = (w * h) / (meta.width * meta.height);
      if (!trimsRealBars || areaRatio < 0.15) return null;
    }

    return `crop=${w}:${h}:${x}:${y}`;
  } catch {
    return null;
  }
}

// ⚡ MOTOR TURBO HASTA 30s: 320x320 @ 12fps VP8 Lossy (libwebp_anim) + ajuste inteligente en 1 pasada
async function buildAnimatedWebp30sTurbo(inputPath, outputPath, targetSec = MAX_VIDEO_SEC, actualDuration = 0, cropFilter = null) {
  const codec = await getBestWebpAnimCodec();
  const clipSec = actualDuration > 0 ? Math.min(targetSec, actualDuration) : targetSec;

  // Empieza exactamente en el punto dulce según duración para acertar a la primera
  const presets = [
    { size: 320, fps: 12, q: 42, level: 2 }, // 0: videos <= 8s
    { size: 320, fps: 12, q: 26, level: 2 }, // 1: videos 8–16s
    { size: 320, fps: 12, q: 18, level: 2 }, // 2: videos 16–24s
    { size: 320, fps: 12, q: 14, level: 2 }, // 3: videos 24–30s (misma spec que el sticker de 30.67s)
    { size: 256, fps: 10, q: 15, level: 2 }, // 4: escenas muy cargadas
    { size: 208, fps: 9,  q: 13, level: 1 }, // 5: fallback rápido
    { size: 176, fps: 8,  q: 10, level: 1 }  // 6: último recurso < 750 KB
  ];

  let idx = 3;
  if (clipSec <= 8) idx = 0;
  else if (clipSec <= 16) idx = 1;
  else if (clipSec <= 24) idx = 2;

  const cropPart = cropFilter ? `${cropFilter},` : '';
  let lastDim = presets[idx].size;

  while (idx < presets.length) {
    const p = presets[idx];
    lastDim = p.size;

    // fps VA PRIMERO para no recortar ni escalar fotogramas descartados
    const vf = `fps=${p.fps},${cropPart}scale=${p.size}:${p.size}:force_original_aspect_ratio=decrease:flags=fast_bilinear,format=rgba,pad=${p.size}:${p.size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

    await execFileAsync('ffmpeg', [
      '-y',
      '-threads', '0',
      '-i', inputPath,
      '-t', String(targetSec),
      '-vf', vf,
      '-vcodec', codec,
      '-lossless', '0',
      '-q:v', String(p.q),
      '-compression_level', String(p.level),
      '-preset', 'default',
      '-loop', '0',
      '-an',
      outputPath
    ], { timeout: 120000 });

    if (fs.existsSync(outputPath)) {
      const sizeBytes = fs.statSync(outputPath).size;
      if (sizeBytes <= MAX_WEBP_BYTES) return p.size;

      // Si se pasó por mucho, salta directo a menor resolución para no perder tiempo
      const overshoot = sizeBytes / MAX_WEBP_BYTES;
      if (idx < 4 && overshoot > 1.35) idx = 4;
      else idx += overshoot > 1.6 ? 2 : 1;

      if (idx >= presets.length && p !== presets[presets.length - 1]) {
        idx = presets.length - 1;
      }
    } else {
      idx++;
    }
  }

  return lastDim;
}

async function buildStaticWebp(inputPath, outputPath, cropFilter = null) {
  const cropPart = cropFilter ? `${cropFilter},` : '';
  await execFileAsync('ffmpeg', [
    '-y', '-threads', '0', '-i', inputPath,
    '-vf', `${cropPart}scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-q:v', '65',
    '-compression_level', '2',
    '-preset', 'picture',
    '-loop', '0',
    outputPath
  ], { timeout: 60000 });
  return 512;
}

async function extractFullOggOpus(inputPath, outputPath) {
  await execFileAsync('ffmpeg', [
    '-y', '-threads', '0', '-i', inputPath,
    '-vn', '-map', '0:a:0',
    '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'libopus',
    '-b:a', '32k',
    '-ar', '48000',
    '-ac', '1',
    '-f', 'ogg',
    outputPath
  ], { timeout: 120000 });
}

module.exports = {
  name: 's2',
  aliases: ['saudio2', 'stk2'],
  category: 'convertidores',
  desc: 'Sticker con sonido hasta 30 segundos (320×320 @ 12fps Modo Turbo + sin bordes automático)',

  execute: async ({ sock, msg, remoteJid, sender, args, reply }) => {
    const tempFiles = [];

    try {
      patchProtoForSoundStickers();

      const lowerArgs = args.map(a => a.toLowerCase());
      const useWrapper = lowerArgs.includes('wrap') || lowerArgs.includes('v2');
      const keepBorders = lowerArgs.includes('bordes') || lowerArgs.includes('original');
      const isFijar = lowerArgs[0] === 'fijar' || lowerArgs[0] === 'audio';

      // Por defecto toma hasta 30s; opcionalmente permite tope manual (.s2 15, .s2 20)
      const secToken = lowerArgs.find(a => /^\d{1,2}s?$/.test(a));
      let targetSec = MAX_VIDEO_SEC;
      if (secToken) {
        const parsedSec = parseInt(secToken.replace('s', ''), 10);
        if (!isNaN(parsedSec) && parsedSec >= 1) {
          targetSec = Math.min(MAX_VIDEO_SEC, parsedSec);
        }
      }

      const targetMsg = getQuotedMessage(msg) || unwrapMessage(msg.message);
      const info = getMediaInfo(targetMsg);

      // 🎙️ Fijar audio desde video, MP3, nota de voz o sticker con sonido
      if (isFijar) {
        if (!info || !['audio', 'video', 'sticker'].includes(info.kind)) {
          return reply('❌ Responde a una *nota de voz*, *MP3*, *video* o *sticker con sonido* usando *.s2 fijar*.');
        }

        const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
        const oggOut = path.join(TEMP_DIR, `s2_fix_out_${id}.ogg`);

        if (info.kind === 'sticker') {
          const stkAudio = info.media?.audioMessage;
          if (!stkAudio || (!stkAudio.mediaKey && !stkAudio.url && !stkAudio.directPath)) {
            return reply('❌ Ese sticker no tiene audio para extraer.');
          }
          const rawStkAud = path.join(TEMP_DIR, `s2_fix_stkaud_${id}.ogg`);
          tempFiles.push(rawStkAud);
          fs.writeFileSync(rawStkAud, await downloadMedia(stkAudio, 'audio'));
          try {
            await extractFullOggOpus(rawStkAud, oggOut);
          } catch {
            fs.copyFileSync(rawStkAud, oggOut);
          }
        } else {
          const rawIn = path.join(TEMP_DIR, `s2_fix_in_${id}.${info.kind === 'video' ? 'mp4' : 'bin'}`);
          tempFiles.push(rawIn);
          fs.writeFileSync(rawIn, await downloadMedia(info.media, info.downloadType));

          const probe = await probeMedia(rawIn);
          if (!probe.hasAudio) return reply('❌ Ese archivo no contiene audio.');
          await extractFullOggOpus(rawIn, oggOut);
        }

        const outProbe = await probeMedia(oggOut);
        const fullSeconds = Math.max(1, Math.round(outProbe.duration || 1));

        const prev = pendingAudios.get(sender);
        if (prev?.path && fs.existsSync(prev.path)) {
          try { fs.unlinkSync(prev.path); } catch {}
        }

        pendingAudios.set(sender, {
          path: oggOut,
          seconds: fullSeconds,
          expiresAt: Date.now() + 5 * 60 * 1000
        });

        return reply(`🎙️ *Audio fijado (${fullSeconds}s).* Ahora responde a un *sticker*, *foto* o *video* con *.s2* para ponerle este sonido.`);
      }

      if (!info || !['video', 'image', 'sticker'].includes(info.kind)) {
        return reply(
          `🔊 *STICKER CON AUDIO LARGO TURBO (.s2)* 🔊\n\n` +
          `📹 *Desde un video:*\n` +
          `▪️ *.s2* _(hasta 30s reales en 320×320 @ 12fps + sin bordes + audio completo)_\n` +
          `▪️ *.s2 15* _(opcional: limitar animación a 15s)_\n` +
          `▪️ *.s2 bordes* _(conserva barras negras originales)_\n\n` +
          `🧩 *Poner o cambiar audio a un sticker:*\n` +
          `1. Responde a un audio/MP3/video/sticker con *.s2 fijar*\n` +
          `2. Responde directo al *sticker* con *.s2*`
        );
      }

      let pending = pendingAudios.get(sender);
      if (pending && (Date.now() > pending.expiresAt || !fs.existsSync(pending.path))) {
        pendingAudios.delete(sender);
        pending = null;
      }

      const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
      let webpBuffer = null;
      let audioBuffer = null;
      let audioSeconds = targetSec;
      let isAnimated = false;
      let width = 512;
      let height = 512;

      // 🧩 CASO 1: STICKER EXISTENTE + AUDIO FIJADO (Directo, sin reconvertir)
      if (info.kind === 'sticker') {
        if (!pending) {
          return reply('❌ Primero fija un audio con *.s2 fijar* y luego responde a este sticker con *.s2*.');
        }

        const rawStkPath = path.join(TEMP_DIR, `s2_stk_orig_${id}.webp`);
        tempFiles.push(rawStkPath);

        webpBuffer = await downloadMedia(info.media, 'sticker');
        fs.writeFileSync(rawStkPath, webpBuffer);

        const meta = await inspectExistingWebp(rawStkPath, info.media);
        width = meta.width;
        height = meta.height;
        isAnimated = meta.isAnimated;

        audioBuffer = fs.readFileSync(pending.path);
        audioSeconds = pending.seconds;
        try { fs.unlinkSync(pending.path); } catch {}
        pendingAudios.delete(sender);

      // 🎥 CASO 2: VIDEO HASTA 30s + AUDIO COMPLETO
      } else if (info.kind === 'video') {
        isAnimated = true;
        const inputPath = path.join(TEMP_DIR, `s2_in_${id}.mp4`);
        const rawWebp = path.join(TEMP_DIR, `s2_raw_${id}.webp`);
        const exifPath = path.join(TEMP_DIR, `s2_exif_${id}.exif`);
        const finalWebp = path.join(TEMP_DIR, `s2_final_${id}.webp`);
        const audioOgg = path.join(TEMP_DIR, `s2_aud_${id}.ogg`);
        tempFiles.push(inputPath, rawWebp, exifPath, finalWebp, audioOgg);

        fs.writeFileSync(inputPath, await downloadMedia(info.media, info.downloadType));
        const probe = await probeMedia(inputPath);

        if (pending) {
          audioBuffer = fs.readFileSync(pending.path);
          audioSeconds = pending.seconds;
          try { fs.unlinkSync(pending.path); } catch {}
          pendingAudios.delete(sender);

          const autoCrop = keepBorders ? null : await detectAutoCropFast(inputPath, probe, false, targetSec);
          const dim = await buildAnimatedWebp30sTurbo(inputPath, rawWebp, targetSec, probe.duration, autoCrop);
          width = dim;
          height = dim;
        } else {
          if (!probe.hasAudio) {
            return reply('❌ Ese video no tiene audio. Usa uno con sonido o fija uno primero con *.s2 fijar*.');
          }

          // ⚡ Corre detección de bordes y extracción de audio en paralelo, y luego genera el WebP
          const [autoCrop] = await Promise.all([
            keepBorders ? Promise.resolve(null) : detectAutoCropFast(inputPath, probe, false, targetSec),
            extractFullOggOpus(inputPath, audioOgg)
          ]);

          const dim = await buildAnimatedWebp30sTurbo(inputPath, rawWebp, targetSec, probe.duration, autoCrop);
          width = dim;
          height = dim;
          audioBuffer = fs.readFileSync(audioOgg);
          audioSeconds = probe.duration > 0
            ? Math.max(1, Math.round(probe.duration))
            : Math.max(1, Math.round((await probeMedia(audioOgg)).duration || 1));
        }

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);

      // 🖼️ CASO 3: FOTO + AUDIO FIJADO
      } else {
        if (!pending) {
          return reply('❌ Una foto no tiene audio. Responde primero a un audio con *.s2 fijar* y luego a esta foto con *.s2*.');
        }

        const inputPath = path.join(TEMP_DIR, `s2_in_${id}.jpg`);
        const rawWebp = path.join(TEMP_DIR, `s2_raw_${id}.webp`);
        const exifPath = path.join(TEMP_DIR, `s2_exif_${id}.exif`);
        const finalWebp = path.join(TEMP_DIR, `s2_final_${id}.webp`);
        tempFiles.push(inputPath, rawWebp, exifPath, finalWebp);

        fs.writeFileSync(inputPath, await downloadMedia(info.media, info.downloadType));
        const probe = await probeMedia(inputPath);

        audioBuffer = fs.readFileSync(pending.path);
        audioSeconds = pending.seconds;
        try { fs.unlinkSync(pending.path); } catch {}
        pendingAudios.delete(sender);

        const autoCrop = keepBorders ? null : await detectAutoCropFast(inputPath, probe, true);
        const dim = await buildStaticWebp(inputPath, rawWebp, autoCrop);
        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);
      }

      const [stickerUpload, audioUpload] = await Promise.all([
        prepareWAMessageMedia({ sticker: webpBuffer }, { upload: sock.waUploadToServer }),
        prepareWAMessageMedia(
          { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false },
          { upload: sock.waUploadToServer }
        )
      ]);

      const audioMsgObj = {
        ...audioUpload.audioMessage,
        seconds: audioSeconds,
        ptt: false,
        mimetype: 'audio/ogg; codecs=opus'
      };

      const stickerMsgObj = {
        ...stickerUpload.stickerMessage,
        mimetype: 'image/webp',
        width,
        height,
        isAnimated,
        isAvatar: false,
        isAiSticker: false,
        isLottie: false,
        stickerSentTs: Date.now(),
        audioMessage: audioMsgObj
      };

      const payload = useWrapper
        ? { audioStickerMessage: { message: { stickerMessage: stickerMsgObj } } }
        : { stickerMessage: stickerMsgObj };

      const waMsg = generateWAMessageFromContent(remoteJid, payload, {
        userJid: sock.user.id,
        quoted: useWrapper ? undefined : msg
      });

      await sock.relayMessage(remoteJid, waMsg.message, { messageId: waMsg.key.id });

    } catch (err) {
      console.log('❌ Error en s2.js:', err?.message || err);
      return reply('❌ Ocurrió un error al crear el sticker con audio.');
    } finally {
      tempFiles.forEach(file => {
        try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch {}
      });
    }
  }
};
