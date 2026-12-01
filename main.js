'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const pino = require('pino');
const chalk = require('chalk');
const qrcode = require('qrcode-terminal');
const { Boom } = require('@hapi/boom');
const baileys = require('@whiskeysockets/baileys');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  Browsers
} = baileys;

const config = require('./config');
const {
  messageHandler,
  dispatchGroupUpdate,
  setActiveSocket,
  attachSendLogger
} = require('./handler');

const BOOT_TIME_SEC = Math.floor(Date.now() / 1000);
const WA_VERSION_CACHE_PATH = path.resolve(process.cwd(), 'wa_connection_fix.json');
const KNOWN_FALLBACK_VERSION = [2, 3000, 1056540418];

const BROWSER_PROFILES = [
  { name: 'macOS Safari', value: Browsers.macOS('Safari') },
  { name: 'Windows Chrome', value: ['Windows', 'Chrome', '145.0.0'] },
  { name: 'Ubuntu Chrome', value: Browsers.ubuntu('Chrome') }
];

let browserProfileIdx = 0;
let cachedResolvedVersion = null;
let lastStartOpts = { method: 'saved', phone: null };

function httpsGetText(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
      }
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpsGetText(res.headers.location, timeoutMs).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let data = '';
      res.on('data', c => {
        data += c;
        if (data.length > 1024 * 1024) req.destroy();
      });
      res.on('end', () => resolve(data));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('TIMEOUT')));
    req.on('error', reject);
  });
}

// 🔎 Obtiene siempre la versión real más reciente de WhatsApp Web (evita 405 Connection Failure)
async function resolveLiveWaVersion(forceRefresh = false) {
  if (!forceRefresh && cachedResolvedVersion) return cachedResolvedVersion;

  // 1) Caché verificado por diagnostico.js (válido 24h)
  if (!forceRefresh && fs.existsSync(WA_VERSION_CACHE_PATH)) {
    try {
      const saved = JSON.parse(fs.readFileSync(WA_VERSION_CACHE_PATH, 'utf8'));
      if (Array.isArray(saved.version) && saved.version.length === 3 && Date.now() - (saved.verifiedAt || 0) < 24 * 60 * 60 * 1000) {
        cachedResolvedVersion = {
          version: saved.version,
          browser: Array.isArray(saved.browser) ? saved.browser : null,
          source: `cache (${saved.source || 'diagnostico'})`
        };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 2) fetchLatestWaWebVersion() verificando isLatest === true
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const res = await fetchLatestWaWebVersion({});
      if (res?.isLatest && Array.isArray(res.version)) {
        cachedResolvedVersion = { version: res.version, browser: null, source: 'fetchLatestWaWebVersion' };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 3) Lectura directa de client_revision en web.whatsapp.com
  for (const url of ['https://web.whatsapp.com/sw.js', 'https://web.whatsapp.com/']) {
    try {
      const text = await httpsGetText(url, 7000);
      const m = text.match(/"client_revision"\s*:\s*(\d{8,12})/) || text.match(/2\.3000\.(\d{8,12})/);
      if (m) {
        cachedResolvedVersion = { version: [2, 3000, Number(m[1])], browser: null, source: 'web.whatsapp.com' };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 4) Registro público wppconnect.io
  try {
    const html = await httpsGetText('https://wppconnect.io/whatsapp-versions/', 7000);
    const nums = [...html.matchAll(/2\.3000\.(\d{8,12})/g)].map(m => Number(m[1]));
    if (nums.length) {
      cachedResolvedVersion = { version: [2, 3000, Math.max(...nums)], browser: null, source: 'wppconnect.io' };
      return cachedResolvedVersion;
    }
  } catch {}

  // 5) fetchLatestBaileysVersion() solo si reporta isLatest === true
  if (typeof fetchLatestBaileysVersion === 'function') {
    try {
      const res = await fetchLatestBaileysVersion();
      if (res?.isLatest && Array.isArray(res.version)) {
        cachedResolvedVersion = { version: res.version, browser: null, source: 'fetchLatestBaileysVersion' };
        return cachedResolvedVersion;
      }
    } catch {}
  }

  // 6) Respaldo actualizado Nov 2026
  cachedResolvedVersion = { version: KNOWN_FALLBACK_VERSION, browser: null, source: 'fallback-nov2026' };
  return cachedResolvedVersion;
}

function createSimpleCache(ttlMs = 10 * 60 * 1000) {
  const store = new Map();
  return {
    get(key) {
      const item = store.get(key);
      if (!item) return undefined;
      if (Date.now() > item.exp) {
        store.delete(key);
        return undefined;
      }
      return item.val;
    },
    set(key, val) {
      store.set(key, { val, exp: Date.now() + ttlMs });
      if (store.size > 3000) store.delete(store.keys().next().value);
    },
    del(key) { store.delete(key); },
    flushAll() { store.clear(); }
  };
}

const msgRetryCounterCache = createSimpleCache(10 * 60 * 1000);

const messageStore = new Map();
function saveMsgToStore(msg) {
  const id = msg?.key?.id;
  if (!id || !msg?.message) return;
  messageStore.set(id, msg.message);
  if (messageStore.size > 1500) messageStore.delete(messageStore.keys().next().value);
}

const groupMetaCache = new Map();
const inFlightGroupMeta = new Map();
const GROUP_CACHE_TTL = 10 * 60 * 1000;

const processedIds = new Set();
const incomingQueue = [];
let activeWorkers = 0;
const MAX_CONCURRENT_WORKERS = 3;
const stats = { received: 0, processed: 0, skippedOld: 0, duplicates: 0, reconnects: 0 };

function markProcessed(id) {
  if (!id || processedIds.has(id)) return false;
  processedIds.add(id);
  if (processedIds.size > 5000) processedIds.delete(processedIds.values().next().value);
  return true;
}

function getMsgTimestampSec(msg) {
  const raw = msg?.messageTimestamp;
  if (!raw) return Math.floor(Date.now() / 1000);
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'object' && typeof raw.low === 'number') return raw.low;
  return Number(raw) || Math.floor(Date.now() / 1000);
}

function enqueueIncoming(sock, msg) {
  const id = msg?.key?.id;
  const jid = msg?.key?.remoteJid;
  if (!id || !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter')) return;

  if (!markProcessed(id)) {
    stats.duplicates++;
    return;
  }

  const ts = getMsgTimestampSec(msg);
  if (ts < BOOT_TIME_SEC - 3) {
    stats.skippedOld++;
    return;
  }

  stats.received++;
  incomingQueue.push({ sock, msg });
  drainIncomingQueue();
}

function drainIncomingQueue() {
  while (activeWorkers < MAX_CONCURRENT_WORKERS && incomingQueue.length > 0) {
    const item = incomingQueue.shift();
    activeWorkers++;
    Promise.resolve()
      .then(() => messageHandler(item.sock, item.msg, { stats }))
      .catch(err => {
        const msgErr = String(err?.message || err);
        if (!/Connection Closed|Timed Out/i.test(msgErr)) {
          console.log(chalk.red('❌ Error procesando mensaje en cola:'), msgErr);
        }
      })
      .finally(() => {
        stats.processed++;
        activeWorkers--;
        drainIncomingQueue();
      });
  }
}

function cleanCorruptedSignalSessions() {
  const sessionDir = path.resolve(process.cwd(), config.sessionPath);
  if (!fs.existsSync(sessionDir)) return 0;

  let removed = 0;
  for (const file of fs.readdirSync(sessionDir)) {
    if (file.startsWith('session-')) {
      try {
        fs.unlinkSync(path.join(sessionDir, file));
        removed++;
      } catch {}
    }
  }
  return removed;
}

let currentSock = null;
let watchdogTimer = null;
let reconnectTimer = null;
let stableTimer = null;
let reconnectAttempts = 0;
let isReconnecting = false;
let ackErrorTimes = [];

function isSocketOpen(sock) {
  if (!sock?.ws) return false;
  if (typeof sock.ws.isOpen === 'boolean') return sock.ws.isOpen;
  if (sock.ws.socket && typeof sock.ws.socket.readyState === 'number') return sock.ws.socket.readyState === 1;
  if (typeof sock.ws.readyState === 'number') return sock.ws.readyState === 1;
  return true;
}

function destroySocket(sock) {
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  if (stableTimer) {
    clearTimeout(stableTimer);
    stableTimer = null;
  }
  if (!sock) return;
  try { sock.ev.removeAllListeners(); } catch {}
  try { sock.ws?.close(); } catch {}
  try { sock.end?.(); } catch {}
}

function restartProcessCleanly(reason) {
  console.log(chalk.bgYellow.black('\n 🔄 AUTO-REINICIO LIMPIO ') + chalk.yellow(` Motivo: ${reason}. Reiniciando proceso en 3s...`));
  const old = currentSock;
  currentSock = null;
  setActiveSocket(null);
  destroySocket(old);

  setTimeout(() => {
    const entry = path.join(process.cwd(), 'index.js');
    const child = spawn(process.execPath, [entry], {
      cwd: process.cwd(),
      detached: true,
      stdio: 'inherit',
      env: process.env
    });
    child.unref();
    process.exit(0);
  }, 3000);
}

function scheduleReconnect(reason = 'desconexión', customDelayMs = null, statusCode = null) {
  if (!config.autoReconnect || isReconnecting) return;

  if (/Stream Errored \(ack\)/i.test(reason)) {
    const now = Date.now();
    ackErrorTimes = ackErrorTimes.filter(t => now - t < 2 * 60 * 1000);
    ackErrorTimes.push(now);
    if (ackErrorTimes.length >= 4) {
      isReconnecting = true;
      return restartProcessCleanly('bucle Stream Errored (ack)');
    }
  }

  // Si hay error 405 (versión o navegador rechazado), rota perfil y refresca versión en vivo
  const forceVersionRefresh = statusCode === 405 || /Connection Failure/i.test(reason);
  if (forceVersionRefresh) {
    cachedResolvedVersion = null;
    browserProfileIdx = (browserProfileIdx + 1) % BROWSER_PROFILES.length;
    if (reconnectAttempts >= 3) {
      console.log(chalk.bgRed.white('\n ⚠️ ERROR 405 REPETIDO ') + chalk.yellow(' Ejecuta "node diagnostico.js" para revisar versión de Baileys o red.'));
    }
  }

  isReconnecting = true;
  reconnectAttempts++;
  stats.reconnects++;

  const oldSock = currentSock;
  currentSock = null;
  setActiveSocket(null);
  destroySocket(oldSock);

  const delay = customDelayMs ?? Math.min(45000, 4000 * Math.pow(1.6, Math.min(reconnectAttempts - 1, 5)));
  const codeLabel = statusCode ? ` [Código ${statusCode}]` : '';
  console.log(chalk.yellow(`\n⚠️ Reconexión programada (${reason}${codeLabel}). Reintentando en ${(delay / 1000).toFixed(1)}s (intento #${reconnectAttempts})...`));

  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    isReconnecting = false;
    // Conserva method y phone si todavía estaba en proceso de vinculación
    startBot({ ...lastStartOpts, forceVersionRefresh });
  }, delay);
}

function startWatchdog(sock) {
  if (watchdogTimer) clearInterval(watchdogTimer);
  let missedPings = 0;

  watchdogTimer = setInterval(async () => {
    if (sock !== currentSock) {
      clearInterval(watchdogTimer);
      return;
    }

    if (!isSocketOpen(sock)) {
      missedPings++;
      if (missedPings >= 2) {
        console.log(chalk.red('\n🔌 [WATCHDOG] WebSocket cerrado. Reconectando...'));
        scheduleReconnect('socket cerrado', 3500);
      }
      return;
    }

    const pingPromise = sock.query({
      tag: 'iq',
      attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' },
      content: [{ tag: 'ping', attrs: {} }]
    }).then(() => true).catch(() => false);

    const ok = await Promise.race([
      pingPromise,
      new Promise(res => setTimeout(() => res(false), 18000))
    ]);

    if (ok) {
      missedPings = 0;
    } else {
      missedPings++;
      console.log(chalk.yellow(`⚠️ [WATCHDOG] Latido sin respuesta (${missedPings}/3)...`));
      if (missedPings >= 3) {
        console.log(chalk.red('\n💀 [WATCHDOG] Conexión congelada tras reposo. Reiniciando socket...'));
        scheduleReconnect('conexión congelada', 3500);
      }
    }
  }, 90000);
}

async function startBot({ method = 'saved', phone = null, forceVersionRefresh = false } = {}) {
  lastStartOpts = { method, phone };

  if (currentSock) {
    setActiveSocket(null);
    destroySocket(currentSock);
    currentSock = null;
  }

  const sessionDir = path.resolve(process.cwd(), config.sessionPath);
  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);

  const resolved = await resolveLiveWaVersion(forceVersionRefresh);
  const profile = BROWSER_PROFILES[browserProfileIdx];
  const browserToUse = (!forceVersionRefresh && resolved.browser) ? resolved.browser : profile.value;

  console.log(chalk.gray(`🌐 Conectando con WA Web ${resolved.version.join('.')} (${resolved.source}) | Perfil: ${profile.name}`));

  const logger = pino({ level: 'silent' });

  const sock = makeWASocket({
    version: resolved.version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: browserToUse,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    fireInitQueries: true,
    generateHighQualityLinkPreview: false,
    defaultQueryTimeoutMs: 45000,
    keepAliveIntervalMs: 25000,
    connectTimeoutMs: 45000,
    retryRequestDelayMs: 600,
    msgRetryCounterCache,
    getMessage: async (key) => messageStore.get(key?.id) || { conversation: '' }
  });

  currentSock = sock;
  attachSendLogger(sock);

  sock.getCachedGroupMetadata = async (jid, force = false) => {
    const cached = groupMetaCache.get(jid);
    if (!force && cached && Date.now() < cached.exp) return cached.data;
    if (inFlightGroupMeta.has(jid)) return inFlightGroupMeta.get(jid);

    const rawFetch = sock.groupMetadata(jid).catch(() => null);
    const fetchPromise = Promise.race([
      rawFetch,
      new Promise(res => setTimeout(() => res(null), 6000))
    ])
      .then(data => {
        if (data) groupMetaCache.set(jid, { data, exp: Date.now() + GROUP_CACHE_TTL });
        return data || cached?.data || null;
      })
      .finally(() => inFlightGroupMeta.delete(jid));

    inFlightGroupMeta.set(jid, fetchPromise);
    return fetchPromise;
  };

  sock.botStats = stats;
  sock.cleanSignalAndReconnect = () => {
    const removed = cleanCorruptedSignalSessions();
    scheduleReconnect('limpieza manual Owner', 2500);
    return removed;
  };

  let pairingCodeRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    if (sock !== currentSock) return;
    const { connection, lastDisconnect, qr } = update;

    // 🔑 Pide el Pairing Code únicamente cuando el servidor ya aceptó el handshake (llegó QR)
    if (qr && method === 'code' && phone && !sock.authState.creds.registered && !pairingCodeRequested) {
      pairingCodeRequested = true;
      try {
        const cleanPhone = String(phone).replace(/\D/g, '');
        const code = await sock.requestPairingCode(cleanPhone);
        const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
        console.log(chalk.bgCyan.black('\n 🔑 CÓDIGO DE VINCULACIÓN ') + chalk.cyan.bold(`  ${formatted}\n`));
        console.log(chalk.gray('  Ve a WhatsApp → Dispositivos vinculados → Vincular con número de teléfono.\n'));
      } catch (err) {
        pairingCodeRequested = false;
        console.log(chalk.red('❌ Error pidiendo código de emparejamiento:'), err?.message || err);
        console.log(chalk.yellow('💡 Si el código de 8 dígitos falla en esta versión de WhatsApp, prueba la opción [1] Código QR.'));
      }
      return;
    }

    if (qr && method !== 'code') {
      console.log(chalk.cyan('\n📱 Escanea este Código QR con el número del BOT:\n'));
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isReconnecting = false;
      lastStartOpts = { method: 'saved', phone: null };
      setActiveSocket(sock);
      startWatchdog(sock);

      if (stableTimer) clearTimeout(stableTimer);
      stableTimer = setTimeout(() => {
        if (sock === currentSock) {
          reconnectAttempts = 0;
          ackErrorTimes = [];
        }
      }, 45000);

      const myId = (sock.user?.id || '').split(':')[0];
      console.log(chalk.bgGreen.black('\n ✅ CONECTADO ') + chalk.green.bold(` ${config.botName} activo como +${myId}`));
      console.log(chalk.gray(` 🛡️ WA ${resolved.version.join('.')} | Anti-Ban + Watchdog Estable activos\n`));
    }

    if (connection === 'close') {
      setActiveSocket(null);
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const reasonText = lastDisconnect?.error?.message || `código ${statusCode}`;

      if (statusCode === DisconnectReason.loggedOut) {
        destroySocket(sock);
        currentSock = null;
        console.log(chalk.bgRed.white('\n 🚫 SESIÓN CERRADA ') + chalk.red(' WhatsApp desvinculó el dispositivo. Borra "session" y vuelve a vincular.\n'));
        return;
      }

      const customDelay = statusCode === DisconnectReason.connectionReplaced ? 10000 : null;
      scheduleReconnect(reasonText, customDelay, statusCode);
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (sock !== currentSock) return;
    if ((type !== 'notify' && type !== 'append') || !Array.isArray(messages)) return;

    for (const msg of messages) {
      if (type === 'append') {
        const ts = getMsgTimestampSec(msg);
        if (ts < BOOT_TIME_SEC - 3) {
          stats.skippedOld++;
          continue;
        }
      }
      saveMsgToStore(msg);
      enqueueIncoming(sock, msg);
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    if (sock !== currentSock) return;
    try {
      if (!update?.id) return;
      groupMetaCache.delete(update.id);
      if (update.action === 'add' || update.action === 'remove') {
        await dispatchGroupUpdate(sock, update.id, update.participants || [], update.action);
      }
    } catch (e) {
      console.log(chalk.red('❌ Error en evento de grupo:'), e?.message || e);
    }
  });

  sock.ev.on('groups.update', (updates) => {
    for (const u of updates || []) {
      if (u?.id) groupMetaCache.delete(u.id);
    }
  });

  return sock;
}

module.exports = { startBot, cleanCorruptedSignalSessions };
