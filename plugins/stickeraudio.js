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
const MAX_VIDEO_SEC = 6; // Máximo estable para animación WebP en WhatsApp

// Memoria temporal para combinar cualquier audio + sticker/foto/video (.saudio fijar)
const pendingAudios = new Map();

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
        // Campo 26 (oneof audio) -> (26 << 3) | 2 = 210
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
            if (tag === 210) {
              res.audioMessage = AudioMessage.decode(scan, scan.uint32());
            } else {
              scan.skipType(tag & 7);
            }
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
        // Campo 134 (FutureProofMessage) -> (134 << 3) | 2 = 1074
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
            if (tag === 1074) {
              res.audioStickerMessage = FutureProofMessage.decode(scan, scan.uint32());
            } else {
              scan.skipType(tag & 7);
            }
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
    'sticker-pack-id': 'com.siriusbot.soundsticker',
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

// 🖤 Detector automático de rayas negras (multipunto rápido para videos y directo para fotos)
async function detectAutoCropFilter(filePath, meta = {}, isImage = false, maxSec = MAX_VIDEO_SEC) {
  try {
    const clipDur = isImage ? 0 : Math.min(meta.duration || maxSec, maxSec);
    const samplePoints = (!isImage && clipDur > 2.2)
      ? [clipDur * 0.15, clipDur * 0.50, clipDur * 0.80]
      : [0];

    let minX = Infinity;
    let minY = Infinity;
    let maxRight = 0;
    let maxBottom = 0;
    let foundAny = false;

    for (const sec of samplePoints) {
      const args = isImage
        ? ['-i', filePath, '-vf', 'cropdetect=limit=28:round=2:reset=0', '-f', 'null', '-']
        : ['-ss', sec.toFixed(2), '-i', filePath, '-t', '0.6', '-vf', 'cropdetect=limit=28:round=2:reset=0', '-an', '-f', 'null', '-'];

      try {
        const { stderr } = await execFileAsync('ffmpeg', args, { maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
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

    // Validar que realmente existan barras negras (>= 8px) y no sea una pantalla totalmente negra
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

async function buildAnimatedWebp(inputPath, outputPath, maxSec = MAX_VIDEO_SEC, cropFilter = null) {
  const presets = [
    { size: 320, fps: 12, q: 52 },
    { size: 256, fps: 10, q: 45 },
    { size: 240, fps: 9, q: 38 },
    { size: 200, fps: 8, q: 30 },
    { size: 180, fps: 7, q: 25 }
  ];

  const cropPrefix = cropFilter ? `${cropFilter},` : '';

  for (const p of presets) {
    await execFileAsync('ffmpeg', [
      '-y', '-i', inputPath,
      '-t', String(maxSec),
      '-vf', `${cropPrefix}scale=${p.size}:${p.size}:force_original_aspect_ratio=decrease:flags=lanczos,fps=${p.fps},format=rgba,pad=${p.size}:${p.size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
      '-vcodec', 'libwebp',
      '-q:v', String(p.q),
      '-compression_level', '4',
      '-loop', '0',
      '-an',
      outputPath
    ], { timeout: 90000 });

    if (fs.existsSync(outputPath) && fs.statSync(outputPath).size <= 490 * 1024) {
      return p.size;
    }
  }
  return 180;
}

async function buildStaticWebp(inputPath, outputPath, cropFilter = null) {
  const cropPrefix = cropFilter ? `${cropFilter},` : '';
  await execFileAsync('ffmpeg', [
    '-y', '-i', inputPath,
    '-vf', `${cropPrefix}scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
    '-vcodec', 'libwebp',
    '-q:v', '65',
    '-preset', 'picture',
    '-loop', '0',
    outputPath
  ], { timeout: 60000 });
  return 512;
}

// 🎵 Extrae el audio COMPLETO desde cualquier formato (MP3, OGG, M4A, WAV, MP4, etc.)
async function extractFullOggOpus(inputPath, outputPath) {
  await execFileAsync('ffmpeg', [
    '-y', '-i', inputPath,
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
  desc: 'Convierte video/foto sin bordes negros en sticker con audio o cambia el audio directo a otro sticker',

  execute: async ({ sock, msg, remoteJid, sender, args, reply }) => {
    const tempFiles = [];

    try {
      patchProtoForSoundStickers();

      const lowerArgs = args.map(a => a.toLowerCase());
      const useWrapper = lowerArgs.includes('wrap') || lowerArgs.includes('v2');
      const keepBorders = lowerArgs.includes('bordes') || lowerArgs.includes('original');
      const isFijar = lowerArgs[0] === 'fijar' || lowerArgs[0] === 'audio';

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
          `🔊 *STICKER NATIVO CON AUDIO (SIN BORDES AUTO)* 🔊\n\n` +
          `📹 *Desde un video:*\nEnvía o responde a un video con *.saudio* _(quita rayas negras automáticamente + animación 6s + audio completo)_.\n\n` +
          `🎙️ *Fijar cualquier sonido y aplicarlo directo:*\n` +
          `1. Responde a un *video*, *MP3*, *nota de voz* o *sticker con sonido* con *.saudio fijar*\n` +
          `2. Responde a otro *sticker*, *foto* o *video* con *.saudio*\n\n` +
          `💡 _Si quieres conservar las barras negras usa *.saudio bordes*._`
        );
      }

      // Revisar si el usuario tiene un audio fijado vigente
      let pending = pendingAudios.get(sender);
      if (pending && (Date.now() > pending.expiresAt || !fs.existsSync(pending.path))) {
        pendingAudios.delete(sender);
        pending = null;
      }

      const id = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
      let webpBuffer = null;
      let audioBuffer = null;
      let audioSeconds = MAX_VIDEO_SEC;
      let isAnimated = false;
      let width = 512;
      let height = 512;

      // 🧩 CASO A: STICKER EXISTENTE + AUDIO FIJADO (Directo, sin reconvertir a video)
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

      // 🎥 CASO B: VIDEO (Con .sinbordes automático + audio propio o fijado)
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

        if (pending) {
          audioBuffer = fs.readFileSync(pending.path);
          audioSeconds = pending.seconds;
          try { fs.unlinkSync(pending.path); } catch {}
          pendingAudios.delete(sender);
        } else {
          if (!probe.hasAudio) {
            return reply('❌ Ese video no tiene sonido. Usa uno con audio o fija uno primero con *.saudio fijar*.');
          }
          await extractFullOggOpus(inputPath, audioOgg);
          audioBuffer = fs.readFileSync(audioOgg);
          const audProbe = await probeMedia(audioOgg);
          audioSeconds = Math.max(1, Math.round(audProbe.duration || 1));
        }

        const autoCrop = keepBorders ? null : await detectAutoCropFilter(inputPath, probe, false, MAX_VIDEO_SEC);
        const dim = await buildAnimatedWebp(inputPath, rawWebp, MAX_VIDEO_SEC, autoCrop);
        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);

      // 🖼️ CASO C: IMAGEN + AUDIO FIJADO (Con .sinbordes automático)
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

        const autoCrop = keepBorders ? null : await detectAutoCropFilter(inputPath, probe, true);
        const dim = await buildStaticWebp(inputPath, rawWebp, autoCrop);
        width = dim;
        height = dim;

        fs.writeFileSync(exifPath, createExif());
        await execFileAsync('webpmux', ['-set', 'exif', exifPath, rawWebp, '-o', finalWebp]);
        webpBuffer = fs.readFileSync(finalWebp);
      }

      // ☁️ Subir WebP + Audio OGG completo a WhatsApp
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
