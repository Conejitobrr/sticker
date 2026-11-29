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
const MAX_VIDEO_SEC = 10;          // 10 segundos en calidad HD
const MAX_WEBP_BYTES = 920 * 1024; // Techo seguro bajo el límite de 1 MB de WhatsApp

// Memoria temporal para combinar cualquier audio + sticker/foto/video (.saudio fijar)
const pendingAudios = new Map();
let cachedWebpCodec = null;

// 🔧 PARCHE EN MEMORIA PARA BAILEYS v6.7.x (Lee y escribe Sound Stickers 2026)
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
    'sticker-pack-id': 'com.siriusbot.soundsticker.hd',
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
    return { hasAudio: true, duration: MAX_VIDEO_SEC, width: 0, height: 0 };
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

// 🖤 Detector seguro de rayas negras: solo recorta barras negras puras (limit=14) y simétricas
// Evita recortar cielos nocturnos, suelos oscuros o videos ya encuadrados
async function detectAutoCropSafe(filePath, meta = {}, isImage = false, maxSec = MAX_VIDEO_SEC) {
  try {
    if (!meta.width || !meta.height) return null;

    const clipDur = isImage ? 0 : Math.min(meta.duration || maxSec, maxSec);
    const samplePoints = (!isImage && clipDur > 2.5)
      ? [clipDur * 0.20, clipDur * 0.65]
      : [0];

    let minX = Infinity;
    let minY = Infinity;
    let maxRight = 0;
    let maxBottom = 0;
    let foundAny = false;

    for (const sec of samplePoints) {
      const args = isImage
        ? ['-i', filePath, '-vf', 'cropdetect=limit=14:round=2:reset=0', '-f', 'null', '-']
        : ['-ss', sec.toFixed(2), '-i', filePath, '-frames:v', '4', '-vf', 'cropdetect=limit=14:round=2:reset=0', '-an', '-f', 'null', '-'];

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

    const topBar = Math.max(0, minY);
    const bottomBar = Math.max(0, meta.height - maxBottom);
    const leftBar = Math.max(0, minX);
    const rightBar = Math.max(0, meta.width - maxRight);

    // Exige barras negras reales en AMBOS extremos del eje (letterbox/pillarbox) para no comer escenas oscuras
    const validVertical =
      topBar >= 12 &&
      bottomBar >= 12 &&
      (Math.min(topBar, bottomBar) / Math.max(topBar, bottomBar)) >= 0.45;

    const validHorizontal =
      leftBar >= 12 &&
      rightBar >= 12 &&
      (Math.min(leftBar, rightBar) / Math.max(leftBar, rightBar)) >= 0.45;

    if (!validVertical && !validHorizontal) return null;

    const finalX = validHorizontal ? (leftBar - (leftBar % 2)) : 0;
    const finalY = validVertical ? (topBar - (topBar % 2)) : 0;
    const rawW = validHorizontal ? (maxRight - finalX) : meta.width;
    const rawH = validVertical ? (maxBottom - finalY) : meta.height;
    const finalW = rawW - (rawW % 2);
    const finalH = rawH - (rawH % 2);

    if (finalW < 64 || finalH < 64) return null;

    const areaRatio = (finalW * finalH) / (meta.width * meta.height);
    if (areaRatio < 0.20) return null;

    return { filter: `crop=${finalW}:${finalH}:${finalX}:${finalY}`, width: finalW, height: finalH };
  } catch {
    return null;
  }
}

// 🏆 MOTOR DE MÁXIMA CALIDAD ADAPTATIVA:
// Siempre intenta primero la máxima nitidez (512×512 @ 15fps q=75 lanczos).
// Solo si supera 920 KB analiza el exceso exacto y baja el mínimo necesario.
async function buildAnimatedWebpBestQuality(inputPath, outputPath, maxSec = MAX_VIDEO_SEC, cropObj = null, noAlphaSquare = false) {
  const codec = await getBestWebpAnimCodec();

  const ladder = [
    { size: 512, fps: 15, q: 75, level: 4 }, // 0: Máxima nitidez 512×512 @ 15fps
    { size: 512, fps: 15, q: 62, level: 4 }, // 1: Muy alta calidad 512×512 @ 15fps
    { size: 512, fps: 15, q: 50, level: 4 }, // 2: Alta calidad 512×512 @ 15fps
    { size: 512, fps: 15, q: 38, level: 4 }, // 3: Nítido 512×512 @ 15fps
    { size: 512, fps: 12, q: 42, level: 4 }, // 4: Mantiene 512×512 bajando solo FPS
    { size: 512, fps: 12, q: 30, level: 4 }, // 5: 512×512 compacto
    { size: 448, fps: 12, q: 34, level: 4 }, // 6: 448×448 nítido
    { size: 384, fps: 12, q: 30, level: 4 }, // 7: 384×384 para escenas muy movidas
    { size: 320, fps: 10, q: 26, level: 3 }  // 8: Último recurso garantizado < 920 KB
  ];

  const cropPart = cropObj?.filter ? `${cropObj.filter},` : '';
  let idx = 0;
  let lastDim = 512;

  while (idx < ladder.length) {
    const p = ladder[idx];
    lastDim = p.size;

    // Sin Alpha (yuv420p) cuando es cuadrado o .saudio full -> máxima calidad y ~35% menos peso
    const scaleChain = noAlphaSquare
      ? `scale=${p.size}:${p.size}:force_original_aspect_ratio=increase:flags=lanczos,crop=${p.size}:${p.size},format=yuv420p`
      : `scale=${p.size}:${p.size}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${p.size}:${p.size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

    // fps primero para no desperdiciar CPU escalando fotogramas descartados
    const vf = `fps=${p.fps},${cropPart}${scaleChain}`;

    await execFileAsync('ffmpeg', [
      '-y',
      '-threads', '0',
      '-i', inputPath,
      '-t', String(maxSec),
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

      // Analiza cuánto se pasó del límite y baja exactamente lo necesario (sin saltos bruscos)
      const overshoot = sizeBytes / MAX_WEBP_BYTES;
      let step = 1;
      if (overshoot > 2.2) step = 4;
      else if (overshoot > 1.65) step = 3;
      else if (overshoot > 1.28) step = 2;

      const nextIdx = idx + step;
      if (nextIdx >= ladder.length && idx < ladder.length - 1) {
        idx = ladder.length - 1;
      } else {
        idx = nextIdx;
      }
    } else {
      idx++;
    }
  }

  return lastDim;
}

async function buildStaticWebp(inputPath, outputPath, cropObj = null, noAlphaSquare = false) {
  const cropPart = cropObj?.filter ? `${cropObj.filter},` : '';
  const scaleChain = noAlphaSquare
    ? 'scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,format=yuv420p'
    : 'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';

  await execFileAsync('ffmpeg', [
    '-y', '-threads', '0', '-i', inputPath,
    '-vf', `${cropPart}${scaleChain}`,
    '-vcodec', 'libwebp',
    '-lossless', '0',
    '-q:v', '82',
    '-compression_level', '4',
    '-preset', 'picture',
    '-loop', '0',
    outputPath
  ], { timeout: 60000 });
  return 512;
}

// 🎵 Extrae el audio COMPLETO desde cualquier formato (MP3, OGG, M4A, WAV, MP4, etc.)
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
  name: 'saudio',
  aliases: ['stickeraudio', 'sa', 'sconaudio'],
  category: 'convertidores',
  desc: 'Sticker con sonido HD adaptativo (máxima calidad posible hasta 10s sin romper el límite)',

  execute: async ({ sock, msg, remoteJid, sender, args, reply }) => {
    const tempFiles = [];

    try {
      patchProtoForSoundStickers();

      const lowerArgs = args.map(a => a.toLowerCase());
      const useWrapper = lowerArgs.includes('wrap') || lowerArgs.includes('v2');
      const keepBorders = lowerArgs.includes('bordes') || lowerArgs.includes('original');
      const forceFull = lowerArgs.includes('full') || lowerArgs.includes('cuadrado') || lowerArgs.includes('lleno');
      const isFijar = lowerArgs[0] === 'fijar' || lowerArgs[0] === 'audio';

      // Permite limitar manualmente si se quiere menos de 10s (ej: .saudio 6)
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

      // 🎙️ 1. FIJAR AUDIO DESDE VIDEO, MP3, NOTA DE VOZ O STICKER CON SONIDO (.saudio fijar)
      if (isFijar) {
        if (!info || !['audio', 'video', 'sticker'].includes(info.kind)) {
          return reply('❌ Responde a un *video*, *MP3*, *nota de voz* o *sticker con sonido* usando *.saudio fijar*.');
        }

        const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
        const oggOut = path.join(TEMP_DIR, `sa_fix_out_${id}.ogg`);

        if (info.kind === 'sticker') {
          const stkAudio = info.media?.audioMessage;
          if (!stkAudio || (!stkAudio.mediaKey && !stkAudio.url && !stkAudio.directPath)) {
            return reply('❌ Ese sticker no contiene ningún sonido para extraer.');
          }

          const rawStkAud = path.join(TEMP_DIR, `sa_fix_stkaud_${id}.ogg`);
          tempFiles.push(rawStkAud);
          const audBuf = await downloadMedia(stkAudio, 'audio');
          fs.writeFileSync(rawStkAud, audBuf);

          try {
            await extractFullOggOpus(rawStkAud, oggOut);
          } catch {
            fs.copyFileSync(rawStkAud, oggOut);
          }
        } else {
          const rawIn = path.join(TEMP_DIR, `sa_fix_in_${id}.${info.kind === 'video' ? 'mp4' : 'bin'}`);
          tempFiles.push(rawIn);

          fs.writeFileSync(rawIn, await downloadMedia(info.media, info.downloadType));
          const probe = await probeMedia(rawIn);
          if (!probe.hasAudio) return reply('❌ Ese archivo no contiene pista de audio.');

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

        return reply(
          `🎙️ *Audio fijado (${fullSeconds}s)* — vigente 5 min.\n` +
          `Ahora responde a un *sticker*, *foto* o *video* con *.saudio* para aplicarle este sonido al instante.`
        );
      }

      if (!info || !['video', 'image', 'sticker'].includes(info.kind)) {
        return reply(
          `🔊 *STICKER CON AUDIO HD ADAPTATIVO (.saudio)* 🔊\n\n` +
          `📹 *Desde un video:*\n` +
          `▪️ *.saudio* _(Máxima calidad posible en 512×512 @ 15fps hasta 10s + audio completo)_\n` +
          `▪️ *.saudio full* _(recorte cuadrado 512×512 lleno sin transparencia)_\n` +
          `▪️ *.saudio bordes* _(conserva barras negras originales)_\n\n` +
          `🎙️ *Fijar cualquier sonido y aplicarlo directo:*\n` +
          `1. Responde a un *video*, *MP3*, *nota de voz* o *sticker con sonido* con *.saudio fijar*\n` +
          `2. Responde a otro *sticker*, *foto* o *video* con *.saudio*`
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

      // 🧩 CASO A: STICKER EXISTENTE + AUDIO FIJADO (Directo, sin reconvertir)
      if (info.kind === 'sticker') {
        if (!pending) {
          return reply(
            '❌ Para ponerle o cambiarle el sonido a un sticker:\n' +
            '1️⃣ Responde a un audio, video, MP3 o sticker con sonido usando *.saudio fijar*\n' +
            '2️⃣ Responde directo a este sticker con *.saudio*'
          );
        }

        const rawStkPath = path.join(TEMP_DIR, `sa_stk_orig_${id}.webp`);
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

      // 🎥 CASO B: VIDEO EN MÁXIMA CALIDAD ADAPTATIVA (hasta 10s + audio completo)
      } else if (info.kind === 'video') {
        isAnimated = true;

        const inputPath = path.join(TEMP_DIR, `sa_in_${id}.mp4`);
        const rawWebp = path.join(TEMP_DIR, `sa_raw_${id}.webp`);
        const exifPath = path.join(TEMP_DIR, `sa_exif_${id}.exif`);
        const finalWebp = path.join(TEMP_DIR, `sa_final_${id}.webp`);
        const audioOgg = path.join(TEMP_DIR, `sa_aud_${id}.ogg`);
        tempFiles.push(inputPath, rawWebp, exifPath, finalWebp, audioOgg);

        fs.writeFileSync(inputPath, await downloadMedia(info.media, info.downloadType));
        const probe = await probeMedia(inputPath);

        let autoCrop = null;

        if (pending) {
          audioBuffer = fs.readFileSync(pending.path);
          audioSeconds = pending.seconds;
          try { fs.unlinkSync(pending.path); } catch {}
          pendingAudios.delete(sender);

          autoCrop = keepBorders ? null : await detectAutoCropSafe(inputPath, probe, false, targetSec);
        } else {
          if (!probe.hasAudio) {
            return reply('❌ Ese video no tiene sonido. Usa uno con audio o fija uno primero con *.saudio fijar*.');
          }

          [autoCrop] = await Promise.all([
            keepBorders ? Promise.resolve(null) : detectAutoCropSafe(inputPath, probe, false, targetSec),
            extractFullOggOpus(inputPath, audioOgg)
          ]);

          audioBuffer = fs.readFileSync(audioOgg);
          audioSeconds = probe.duration > 0
            ? Math.max(1, Math.round(probe.duration))
            : Math.max(1, Math.round((await probeMedia(audioOgg)).duration || 1));
        }

        // Si el encuadre es cercano a cuadrado (ej. 1080×940) o pidió .saudio full, llena 512×512 sin Alpha
        const effW = autoCrop?.width || probe.width;
        const effH = autoCrop?.height || probe.height;
        const effRatio = (effW && effH) ? (effW / effH) : 0;
        const noAlphaSquare = forceFull || (effRatio >= 0.80 && effRatio <= 1.25);

        const dim = await buildAnimatedWebpBestQuality(inputPath, rawWebp, targetSec, autoCrop, noAlphaSquare);
        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);

      // 🖼️ CASO C: IMAGEN + AUDIO FIJADO (512×512 Lanczos)
      } else {
        if (!pending) {
          return reply('❌ Una foto no tiene sonido. Responde primero a un audio, MP3, video o sticker con sonido usando *.saudio fijar* y luego a esta foto con *.saudio*.');
        }

        const inputPath = path.join(TEMP_DIR, `sa_in_${id}.jpg`);
        const rawWebp = path.join(TEMP_DIR, `sa_raw_${id}.webp`);
        const exifPath = path.join(TEMP_DIR, `sa_exif_${id}.exif`);
        const finalWebp = path.join(TEMP_DIR, `sa_final_${id}.webp`);
        tempFiles.push(inputPath, rawWebp, exifPath, finalWebp);

        fs.writeFileSync(inputPath, await downloadMedia(info.media, info.downloadType));
        const probe = await probeMedia(inputPath);

        audioBuffer = fs.readFileSync(pending.path);
        audioSeconds = pending.seconds;
        try { fs.unlinkSync(pending.path); } catch {}
        pendingAudios.delete(sender);

        const autoCrop = keepBorders ? null : await detectAutoCropSafe(inputPath, probe, true);
        const effW = autoCrop?.width || probe.width;
        const effH = autoCrop?.height || probe.height;
        const effRatio = (effW && effH) ? (effW / effH) : 0;
        const noAlphaSquare = forceFull || (effRatio >= 0.80 && effRatio <= 1.25);

        const dim = await buildStaticWebp(inputPath, rawWebp, autoCrop, noAlphaSquare);
        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);
      }

      // ☁️ Subir WebP HD + Audio OGG completo a WhatsApp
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
      console.log('❌ Error en stickeraudio:', err?.message || err);
      return reply('❌ Ocurrió un error creando el sticker con audio.');
    } finally {
      tempFiles.forEach(file => {
        try { if (file && fs.existsSync(file)) fs.unlinkSync(file); } catch {}
      });
    }
  }
};
