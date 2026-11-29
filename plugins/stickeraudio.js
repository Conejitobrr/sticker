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
const DEFAULT_VIDEO_SEC = 9;           // 9s @ 15fps = 135 frames (máxima nitidez y velocidad)
const MAX_CUSTOM_SEC = 10;             // Opcional: .saudio 10
const MAX_WEBP_BYTES = 950 * 1024;     // Techo seguro bajo 1 MB (con margen para EXIF)
const TARGET_WEBP_BYTES = 885 * 1024;  // Objetivo fino si requiere 2da pasada

const pendingAudios = new Map();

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

// 🛡️ Fuerza reemplazo completo (do_not_blend = 1) en todos los cuadros ANMF de pantalla completa
// Garantiza 0% de manchas fantasma o cuadros pegados en WhatsApp Android/iOS
function enforceCleanWebpFrames(buf) {
  if (!buf || buf.length < 12) return buf;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return buf;

  let offset = 12;
  let canvasW = 0;
  let canvasH = 0;

  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const payload = offset + 8;

    if (id === 'VP8X' && payload + 10 <= buf.length) {
      canvasW = 1 + (buf[payload + 4] | (buf[payload + 5] << 8) | (buf[payload + 6] << 16));
      canvasH = 1 + (buf[payload + 7] | (buf[payload + 8] << 8) | (buf[payload + 9] << 16));
    } else if (id === 'ANMF' && size >= 16 && payload + 16 <= buf.length && canvasW > 0) {
      const fx = (buf[payload] | (buf[payload + 1] << 8) | (buf[payload + 2] << 16)) * 2;
      const fy = (buf[payload + 3] | (buf[payload + 4] << 8) | (buf[payload + 5] << 16)) * 2;
      const fw = 1 + (buf[payload + 6] | (buf[payload + 7] << 8) | (buf[payload + 8] << 16));
      const fh = 1 + (buf[payload + 9] | (buf[payload + 10] << 8) | (buf[payload + 11] << 16));

      if (fx === 0 && fy === 0 && fw === canvasW && fh === canvasH) {
        // Bit 1 (0x02) = Do Not Blend -> sobrescribe 100% del cuadro anterior sin arrastrar píxeles
        buf[payload + 15] = (buf[payload + 15] & 0xFC) | 0x02;
      }
    }

    offset = payload + size + (size % 2);
  }

  return buf;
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
    'sticker-pack-id': 'com.siriusbot.soundsticker.clean',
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
    return { hasAudio: true, duration: DEFAULT_VIDEO_SEC, width: 0, height: 0 };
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

// 🖤 Detector exprés y seguro de barras negras:
// - Se omite al instante si el video ya es cuadrado o casi cuadrado (ahorra tiempo y protege cielos oscuros)
// - Solo recorta barras negras puras (limit=14) y simétricas en videos verticales u horizontales
async function detectAutoCropExpress(filePath, meta = {}, isImage = false, maxSec = DEFAULT_VIDEO_SEC) {
  try {
    if (!meta.width || !meta.height) return null;

    const ratio = meta.width / meta.height;
    if (ratio >= 0.82 && ratio <= 1.22) return null;

    const clipDur = isImage ? 0 : Math.min(meta.duration || maxSec, maxSec);
    const sampleSec = (!isImage && clipDur > 1.5) ? (clipDur * 0.45).toFixed(2) : '0';

    const args = isImage
      ? ['-i', filePath, '-vf', 'cropdetect=limit=14:round=2:reset=0', '-f', 'null', '-']
      : ['-ss', sampleSec, '-i', filePath, '-frames:v', '2', '-vf', 'cropdetect=limit=14:round=2:reset=0', '-an', '-f', 'null', '-'];

    const { stderr } = await execFileAsync('ffmpeg', args, { maxBuffer: 4 * 1024 * 1024, timeout: 10000 });
    const matches = [...String(stderr || '').matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
    if (!matches.length) return null;

    const last = matches[matches.length - 1];
    const w = Number(last[1]);
    const h = Number(last[2]);
    const x = Number(last[3]);
    const y = Number(last[4]);

    if (w < 64 || h < 64) return null;

    const topBar = Math.max(0, y);
    const bottomBar = Math.max(0, meta.height - (y + h));
    const leftBar = Math.max(0, x);
    const rightBar = Math.max(0, meta.width - (x + w));

    const validVertical =
      topBar >= 16 &&
      bottomBar >= 16 &&
      (Math.min(topBar, bottomBar) / Math.max(topBar, bottomBar)) >= 0.50;

    const validHorizontal =
      leftBar >= 16 &&
      rightBar >= 16 &&
      (Math.min(leftBar, rightBar) / Math.max(leftBar, rightBar)) >= 0.50;

    if (!validVertical && !validHorizontal) return null;

    const finalX = validHorizontal ? (leftBar - (leftBar % 2)) : 0;
    const finalY = validVertical ? (topBar - (topBar % 2)) : 0;
    const rawW = validHorizontal ? ((x + w) - finalX) : meta.width;
    const rawH = validVertical ? ((y + h) - finalY) : meta.height;
    const finalW = rawW - (rawW % 2);
    const finalH = rawH - (rawH % 2);

    if (finalW < 64 || finalH < 64) return null;
    if ((finalW * finalH) / (meta.width * meta.height) < 0.20) return null;

    return { filter: `crop=${finalW}:${finalH}:${finalX}:${finalY}`, width: finalW, height: finalH };
  } catch {
    return null;
  }
}

// 🏆 MOTOR PRO CERO MANCHAS (100% cuadros independientes con -vcodec libwebp):
// - NO usa libwebp_anim (adiós parches congelados y siluetas tiesas)
// - NO usa hqdn3d (adiós efecto fantasma)
// - Máxima nitidez 512×512 @ 15fps con ajuste fino solo si supera 950 KB
async function buildAnimatedWebpPureClean(inputPath, outputPath, maxSec = DEFAULT_VIDEO_SEC, actualDuration = 0, cropObj = null, noAlphaSquare = false) {
  const clipSec = actualDuration > 0 ? Math.min(maxSec, actualDuration) : maxSec;

  // Punto de arranque calibrado para salir nítido en 1 sola pasada rápida
  let size = 512;
  let fps = 15;
  let q = clipSec <= 4.5 ? 70 : clipSec <= 6.8 ? 56 : 46;
  let level = 2;

  const cropPart = cropObj?.filter ? `${cropObj.filter},` : '';
  const maxAttempts = 4;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const scaleChain = noAlphaSquare
      ? `scale=${size}:${size}:force_original_aspect_ratio=increase:flags=lanczos,crop=${size}:${size},format=yuv420p`
      : `scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;

    // fps primero para no escalar cuadros que no se usarán
    const vf = `fps=${fps},${cropPart}${scaleChain}`;

    await execFileAsync('ffmpeg', [
      '-y',
      '-threads', '0',
      '-i', inputPath,
      '-t', String(maxSec),
      '-vf', vf,
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-preset', 'default',
      '-q:v', String(q),
      '-compression_level', String(level),
      '-loop', '0',
      '-an',
      outputPath
    ], { timeout: 120000 });

    if (!fs.existsSync(outputPath)) continue;

    const sizeBytes = fs.statSync(outputPath).size;
    if (sizeBytes <= MAX_WEBP_BYTES || attempt === maxAttempts) {
      return size;
    }

    // Cálculo proporcional exacto: mantiene la mejor calidad posible sin romper 950 KB
    const ratio = TARGET_WEBP_BYTES / sizeBytes;

    if (size === 512 && fps === 15) {
      const predictedQ = Math.min(q - 4, Math.round(q * Math.pow(ratio, 1.25)));
      if (predictedQ >= 34) {
        q = predictedQ;
      } else {
        // Baja a 12fps antes que sacrificar nitidez por debajo de q=34
        fps = 12;
        q = Math.max(34, Math.min(50, Math.round(q * Math.pow((TARGET_WEBP_BYTES * 1.25) / sizeBytes, 1.2))));
      }
    } else if (size === 512 && fps === 12) {
      const predictedQ = Math.min(q - 4, Math.round(q * Math.pow(ratio, 1.25)));
      if (predictedQ >= 32 && attempt < maxAttempts - 1) {
        q = predictedQ;
      } else {
        size = 448;
        q = Math.max(34, Math.min(44, Math.round(q * 1.05)));
      }
    } else if (size >= 448) {
      size = 384;
      fps = 12;
      q = 34;
      level = 1;
    } else {
      size = 320;
      fps = 10;
      q = 30;
      level = 1;
    }
  }

  return size;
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
    '-preset', 'picture',
    '-q:v', '84',
    '-compression_level', '2',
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
  desc: 'Sticker con sonido HD puro (cuadros independientes 512×512 @ 15fps, cero manchas y rápido)',

  execute: async ({ sock, msg, remoteJid, sender, args, reply }) => {
    const tempFiles = [];

    try {
      patchProtoForSoundStickers();

      const lowerArgs = args.map(a => a.toLowerCase());
      const useWrapper = lowerArgs.includes('wrap') || lowerArgs.includes('v2');
      const keepBorders = lowerArgs.includes('bordes') || lowerArgs.includes('original');
      const forceFull = lowerArgs.includes('full') || lowerArgs.includes('cuadrado') || lowerArgs.includes('lleno');
      const isFijar = lowerArgs[0] === 'fijar' || lowerArgs[0] === 'audio';

      const secToken = lowerArgs.find(a => /^\d{1,2}s?$/.test(a));
      let targetSec = DEFAULT_VIDEO_SEC;
      if (secToken) {
        const parsedSec = parseInt(secToken.replace('s', ''), 10);
        if (!isNaN(parsedSec) && parsedSec >= 1) {
          targetSec = Math.min(MAX_CUSTOM_SEC, parsedSec);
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
          `🔊 *STICKER CON AUDIO HD PURO (.saudio)* 🔊\n\n` +
          `📹 *Desde un video:*\n` +
          `▪️ *.saudio* _(512×512 @ 15fps hasta 9s, cero manchas + audio completo)_\n` +
          `▪️ *.saudio 10* _(hasta 10s)_\n` +
          `▪️ *.saudio full* _(recorte cuadrado lleno 512×512)_\n` +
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

      // 🎥 CASO B: VIDEO HD PURO (Cuadros independientes, cero manchas, paralelo)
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

        let audioError = null;
        let audioTask = null;

        if (pending) {
          audioBuffer = fs.readFileSync(pending.path);
          audioSeconds = pending.seconds;
          try { fs.unlinkSync(pending.path); } catch {}
          pendingAudios.delete(sender);
        } else {
          if (!probe.hasAudio) {
            return reply('❌ Ese video no tiene sonido. Usa uno con audio o fija uno primero con *.saudio fijar*.');
          }
          // Arranca extracción de audio en paralelo de forma segura
          audioTask = extractFullOggOpus(inputPath, audioOgg).catch(err => { audioError = err; });
        }

        const autoCrop = keepBorders ? null : await detectAutoCropExpress(inputPath, probe, false, targetSec);

        const effW = autoCrop?.width || probe.width;
        const effH = autoCrop?.height || probe.height;
        const effRatio = (effW && effH) ? (effW / effH) : 0;
        const noAlphaSquare = forceFull || (effRatio >= 0.82 && effRatio <= 1.22);

        const [dim] = await Promise.all([
          buildAnimatedWebpPureClean(inputPath, rawWebp, targetSec, probe.duration, autoCrop, noAlphaSquare),
          audioTask || Promise.resolve()
        ]);

        if (audioError) throw audioError;

        if (audioTask) {
          audioBuffer = fs.readFileSync(audioOgg);
          audioSeconds = probe.duration > 0
            ? Math.max(1, Math.round(probe.duration))
            : Math.max(1, Math.round((await probeMedia(audioOgg)).duration || 1));
        }

        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = enforceCleanWebpFrames(fs.readFileSync(finalWebp));

      // 🖼️ CASO C: IMAGEN + AUDIO FIJADO (512×512)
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

        const autoCrop = keepBorders ? null : await detectAutoCropExpress(inputPath, probe, true);
        const effW = autoCrop?.width || probe.width;
        const effH = autoCrop?.height || probe.height;
        const effRatio = (effW && effH) ? (effW / effH) : 0;
        const noAlphaSquare = forceFull || (effRatio >= 0.82 && effRatio <= 1.22);

        const dim = await buildStaticWebp(inputPath, rawWebp, autoCrop, noAlphaSquare);
        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);
      }

      // ☁️ Subir WebP puro + Audio OGG completo a WhatsApp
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
