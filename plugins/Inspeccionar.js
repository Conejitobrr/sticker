'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { downloadContentFromMessage, proto } = require('@whiskeysockets/baileys');

let protobufMinimal = null;
try {
  protobufMinimal = require('protobufjs/minimal');
} catch {
  try { protobufMinimal = require('protobufjs'); } catch {}
}

const execFileAsync = promisify(execFile);
const TEMP_DIR = path.join(process.cwd(), 'temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

// Asegura lectura de campo 26 (audioMessage en StickerMessage) y campo 134 (audioStickerMessage)
function patchProtoReadSoundStickers() {
  const Message = proto.Message;
  const StickerMessage = proto.Message?.StickerMessage;
  const AudioMessage = proto.Message?.AudioMessage;
  const FutureProofMessage = proto.Message?.FutureProofMessage;

  if (StickerMessage && AudioMessage && !StickerMessage._inspectDecodePatched) {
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
    StickerMessage._inspectDecodePatched = true;
  }

  if (Message && FutureProofMessage && !Message._inspectWrapDecodePatched) {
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
    Message._inspectWrapDecodePatched = true;
  }
}

patchProtoReadSoundStickers();

function unwrapMessage(message = {}) {
  if (!message || typeof message !== 'object') return {};
  if (message.audioStickerMessage?.message) return unwrapMessage(message.audioStickerMessage.message);
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.documentWithCaptionMessage?.message) return unwrapMessage(message.documentWithCaptionMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension?.message) return unwrapMessage(message.viewOnceMessageV2Extension.message);
  return message;
}

function getQuotedMessage(msg) {
  const m = unwrapMessage(msg.message);
  const key = Object.keys(m).find(k => m[k]?.contextInfo?.quotedMessage);
  return key ? unwrapMessage(m[key].contextInfo.quotedMessage) : null;
}

function cleanForLog(obj) {
  return JSON.stringify(obj, (key, val) => {
    if (val && typeof val === 'object') {
      if (Buffer.isBuffer(val) || val instanceof Uint8Array) return `<Buffer ${val.length}b>`;
      if (val.type === 'Buffer' && Array.isArray(val.data)) return `<Buffer ${val.data.length}b>`;
    }
    return val;
  }, 2);
}

async function downloadBuf(mediaObj, types) {
  for (const t of types) {
    try {
      const stream = await downloadContentFromMessage(mediaObj, t);
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      const buf = Buffer.concat(chunks);
      if (buf.length > 0) return { buffer: buf, usedType: t };
    } catch {}
  }
  return { buffer: null, usedType: null };
}

// 🔬 Analizador binario exacto de WebP (VP8X, VP8, VP8L, ANMF, EXIF)
function parseWebpBinary(buf) {
  if (!buf || buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }

  let offset = 12;
  let canvasW = 0;
  let canvasH = 0;
  let frames = 0;
  let totalMs = 0;
  let minFrameMs = Infinity;
  let maxFrameMs = 0;
  let hasAlpha = false;
  let hasLossy = false;
  let hasLossless = false;
  let exifJson = null;
  const chunkCounts = {};

  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;

    chunkCounts[id] = (chunkCounts[id] || 0) + 1;

    if (id === 'VP8X' && payloadStart + 10 <= buf.length) {
      const flags = buf[payloadStart];
      hasAlpha = Boolean(flags & 0x10);
      canvasW = 1 + (buf[payloadStart + 4] | (buf[payloadStart + 5] << 8) | (buf[payloadStart + 6] << 16));
      canvasH = 1 + (buf[payloadStart + 7] | (buf[payloadStart + 8] << 8) | (buf[payloadStart + 9] << 16));
    } else if (id === 'VP8 ' && payloadStart + 10 <= buf.length) {
      hasLossy = true;
      if (!canvasW) {
        canvasW = buf.readUInt16LE(payloadStart + 6) & 0x3FFF;
        canvasH = buf.readUInt16LE(payloadStart + 8) & 0x3FFF;
      }
    } else if (id === 'VP8L' && payloadStart + 5 <= buf.length) {
      hasLossless = true;
      if (!canvasW) {
        const bits = buf.readUInt32LE(payloadStart + 1);
        canvasW = (bits & 0x3FFF) + 1;
        canvasH = ((bits >> 14) & 0x3FFF) + 1;
      }
    } else if (id === 'ANMF' && payloadStart + 16 <= buf.length) {
      const durMs = buf[payloadStart + 12] | (buf[payloadStart + 13] << 8) | (buf[payloadStart + 14] << 16);
      frames++;
      totalMs += durMs;
      if (durMs > 0) {
        if (durMs < minFrameMs) minFrameMs = durMs;
        if (durMs > maxFrameMs) maxFrameMs = durMs;
      }
      // Detectar códec interno del frame (VP8 / VP8L)
      const subTag = buf.toString('ascii', payloadStart + 16, Math.min(payloadStart + 24, buf.length));
      if (subTag.includes('VP8L')) hasLossless = true;
      else if (subTag.includes('VP8 ')) hasLossy = true;
    } else if (id === 'EXIF' && payloadStart + size <= buf.length) {
      try {
        const rawExif = buf.subarray(payloadStart, payloadStart + size).toString('utf8');
        const jsonStart = rawExif.indexOf('{');
        const jsonEnd = rawExif.lastIndexOf('}');
        if (jsonStart !== -1 && jsonEnd > jsonStart) {
          exifJson = JSON.parse(rawExif.slice(jsonStart, jsonEnd + 1));
        }
      } catch {}
    }

    offset = payloadStart + size + (size % 2);
  }

  const durationSec = totalMs / 1000;
  const avgFps = durationSec > 0 ? frames / durationSec : 0;
  const codec = hasLossy && hasLossless ? 'Mixto (VP8+VP8L)' : hasLossless ? 'VP8L (Lossless)' : hasLossy ? 'VP8 (Lossy)' : 'Desconocido';

  return {
    canvasW,
    canvasH,
    frames,
    totalMs,
    durationSec,
    avgFps,
    minFrameMs: minFrameMs === Infinity ? 0 : minFrameMs,
    maxFrameMs,
    hasAlpha,
    codec,
    exifJson,
    chunkSummary: Object.entries(chunkCounts).map(([k, v]) => `${k}×${v}`).join(', ')
  };
}

async function runFfprobe(filePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=format_name,duration,bit_rate,size:stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels,bit_rate',
      '-of', 'json',
      filePath
    ], { timeout: 20000 });
    return JSON.parse(stdout || '{}');
  } catch {
    return null;
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

module.exports = {
  name: 'inspeccionar',
  aliases: ['inspect', 'debugstk', 'infostk', 'infoarchivo'],
  category: 'owner',
  desc: 'Analiza cualquier archivo (sticker, video, foto, audio o documento): duración real, FPS, peso, códecs y Protobuf',

  execute: async ({ msg, isOwner, reply }) => {
    if (!isOwner) return reply('❌ Solo un Owner puede usar *.inspeccionar*.');

    const tempFiles = [];
    try {
      const target = getQuotedMessage(msg) || unwrapMessage(msg.message);
      const keys = Object.keys(target).filter(k => k !== 'messageContextInfo');

      const mediaKeyName = keys.find(k =>
        target[k] && typeof target[k] === 'object' &&
        (target[k].mediaKey || target[k].url || target[k].directPath)
      );

      if (!mediaKeyName && !getQuotedMessage(msg)) {
        return reply('❌ Responde a un *sticker*, *video*, *foto*, *audio* o *documento* con *.inspeccionar* (o ponlo en su descripción).');
      }

      let baileysVer = 'desconocida';
      try {
        const pkg = require(path.join(process.cwd(), 'node_modules', '@whiskeysockets', 'baileys', 'package.json'));
        baileysVer = pkg.version;
      } catch {}

      const lines = [
        `🔍 *DIAGNÓSTICO DE ARCHIVO*`,
        ``,
        `📦 *Baileys:* v${baileysVer}`,
        `🔑 *Tipo WA:* ${keys.join(', ')}`
      ];

      if (mediaKeyName) {
        const mediaObj = target[mediaKeyName];
        const baseType = mediaKeyName.replace(/Message$/i, '').toLowerCase();
        const tryTypes = [...new Set([baseType, 'sticker', 'video', 'image', 'audio', 'document'])];

        const { buffer, usedType } = await downloadBuf(mediaObj, tryTypes);

        if (buffer) {
          const magicAscii = buffer.subarray(0, 12).toString('ascii').replace(/[^\x20-\x7E]/g, '.');
          const webp = parseWebpBinary(buffer);

          lines.push(``);
          lines.push(`📁 *Archivo principal:*`);
          lines.push(`• Descargado como: *${usedType}* (${mediaObj.mimetype || 'sin mime'})`);
          if (mediaObj.fileName) lines.push(`• Nombre: *${mediaObj.fileName}*`);
          lines.push(`• Peso exacto: *${formatBytes(buffer.length)}* (${buffer.length} bytes)`);
          lines.push(`• Cabecera: \`${magicAscii}\``);

          if (webp) {
            const pct500 = ((buffer.length / (500 * 1024)) * 100).toFixed(1);
            lines.push(`• Límite WA 500 KB: *${pct500}%*`);
            lines.push(`• Resolución real: *${webp.canvasW || '?'}×${webp.canvasH || '?'}* (Alpha: ${webp.hasAlpha ? 'Sí' : 'No'})`);
            lines.push(`• Códec WebP: *${webp.codec}*`);
            lines.push(`• Animado: *${webp.frames > 1 ? 'Sí' : 'No'}* (${webp.frames} frames)`);

            if (webp.frames > 1) {
              const kbPerSec = webp.durationSec > 0 ? ((buffer.length / 1024) / webp.durationSec).toFixed(1) : '?';
              lines.push(`• ⏱️ *Duración real:* *${webp.durationSec.toFixed(2)} seg* (${webp.totalMs} ms)`);
              lines.push(`• 🎞️ *FPS reales:* *${webp.avgFps.toFixed(1)} fps* (frame: ${webp.minFrameMs}–${webp.maxFrameMs} ms)`);
              lines.push(`• 📊 *Tasa:* *${kbPerSec} KB/seg*`);
            }

            lines.push(`• Bloques RIFF: ${webp.chunkSummary}`);

            if (webp.exifJson) {
              const pack = webp.exifJson['sticker-pack-name'] || '(vacío)';
              const pub = webp.exifJson['sticker-pack-publisher'] || '(vacío)';
              lines.push(`• EXIF Pack: *${pack}* | Autor: *${pub}*`);
            }
          } else {
            const tmpPath = path.join(TEMP_DIR, `insp_${Date.now()}.bin`);
            tempFiles.push(tmpPath);
            fs.writeFileSync(tmpPath, buffer);

            const probe = await runFfprobe(tmpPath);
            if (probe) {
              const fmt = probe.format || {};
              const dur = parseFloat(fmt.duration || '0');
              const br = fmt.bit_rate ? `${Math.round(Number(fmt.bit_rate) / 1000)} kbps` : 'N/A';
              lines.push(`• Contenedor: *${fmt.format_name || 'desconocido'}*`);
              if (dur > 0) lines.push(`• ⏱️ *Duración:* *${dur.toFixed(2)} seg* | Bitrate: *${br}*`);

              for (const s of probe.streams || []) {
                if (s.codec_type === 'video') {
                  let fpsStr = '';
                  if (s.r_frame_rate && s.r_frame_rate.includes('/')) {
                    const [a, b] = s.r_frame_rate.split('/').map(Number);
                    if (a && b) fpsStr = ` @ ${(a / b).toFixed(1)} fps`;
                  }
                  lines.push(`• 🎥 Video: *${s.codec_name}* ${s.width || '?'}×${s.height || '?'}${fpsStr}`);
                } else if (s.codec_type === 'audio') {
                  const abr = s.bit_rate ? ` ${Math.round(Number(s.bit_rate) / 1000)}k` : '';
                  lines.push(`• 🔊 Audio: *${s.codec_name}* ${s.sample_rate || '?'}Hz ${s.channels || '?'}ch${abr}`);
                }
              }
            }
          }

          // 🔊 Si es un sticker con sonido nativo, inspeccionar también su audio adjunto
          if (mediaKeyName === 'stickerMessage' && mediaObj.audioMessage) {
            const aud = mediaObj.audioMessage;
            lines.push(``);
            lines.push(`🔊 *Audio incrustado en Sticker:*`);
            lines.push(`• Mime: *${aud.mimetype || 'desconocido'}* | Segundos (proto): *${aud.seconds ?? '?'}s*`);

            if (aud.mediaKey || aud.url) {
              const { buffer: audBuf } = await downloadBuf(aud, ['audio', 'document']);
              if (audBuf) {
                const audPath = path.join(TEMP_DIR, `insp_aud_${Date.now()}.ogg`);
                tempFiles.push(audPath);
                fs.writeFileSync(audPath, audBuf);
                const audProbe = await runFfprobe(audPath);
                const realDur = parseFloat(audProbe?.format?.duration || '0');
                const codec = audProbe?.streams?.find(s => s.codec_type === 'audio')?.codec_name || '?';
                lines.push(`• Peso audio: *${formatBytes(audBuf.length)}* | Códec: *${codec}*${realDur > 0 ? ` | Duración real: *${realDur.toFixed(2)}s*` : ''}`);
              }
            }
          }
        }
      }

      const protoStr = cleanForLog(target);
      lines.push(``);
      lines.push(`📄 *Protobuf:*`);
      lines.push('```' + protoStr.slice(0, 1700) + '```');

      const report = lines.join('\n');
      console.log('\n===== INSPECCIONAR =====\n' + report + '\n========================\n');
      return reply(report);

    } catch (err) {
      console.log('❌ Error en inspeccionar.js:', err);
      return reply(`❌ Error al inspeccionar: ${err?.message || err}`);
    } finally {
      tempFiles.forEach(f => { try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {} });
    }
  }
};
