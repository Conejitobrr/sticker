'use strict';

const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const https = require('https');
const pino = require('pino');
const chalk = require('chalk');
const { Boom } = require('@hapi/boom');
const baileys = require('@whiskeysockets/baileys');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers
} = baileys;

const KNOWN_LIVE_FALLBACK = [2, 3000, 1056540418]; // Versión activa Nov 2026
const CACHE_FILE = path.resolve(process.cwd(), 'wa_connection_fix.json');
const TEMP_AUTH_DIR = path.resolve(process.cwd(), 'temp', '_diag_probe_session');

function httpsGetText(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        'Accept': 'text/html,application/xhtml+xml,*/*'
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
      res.on('data', chunk => {
        data += chunk;
        if (data.length > 1024 * 1024) req.destroy();
      });
      res.on('end', () => resolve(data));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('TIMEOUT'));
    });
    req.on('error', reject);
  });
}

async function fetchVersionFromWaWebDirect() {
  const urls = ['https://web.whatsapp.com/sw.js', 'https://web.whatsapp.com/'];
  for (const url of urls) {
    try {
      const text = await httpsGetText(url, 8000);
      const revMatch = text.match(/"client_revision"\s*:\s*(\d{8,12})/) || text.match(/2\.3000\.(\d{8,12})/);
      if (revMatch) return [2, 3000, Number(revMatch[1])];
    } catch {}
  }
  return null;
}

async function fetchVersionFromWppConnect() {
  try {
    const html = await httpsGetText('https://wppconnect.io/whatsapp-versions/', 8000);
    const matches = [...html.matchAll(/2\.3000\.(\d{8,12})/g)].map(m => Number(m[1]));
    if (!matches.length) return null;
    const newest = Math.max(...matches);
    return [2, 3000, newest];
  } catch {
    return null;
  }
}

function fmtVer(v) {
  return Array.isArray(v) ? v.join('.') : String(v || 'N/A');
}

function uniqueVersions(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item?.version || !Array.isArray(item.version)) continue;
    const key = fmtVer(item.version);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function probeConnection(version, browser, label) {
  return new Promise(async (resolve) => {
    fs.rmSync(TEMP_AUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEMP_AUTH_DIR, { recursive: true });

    let done = false;
    let sock = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock?.ev?.removeAllListeners(); } catch {}
      try { sock?.ws?.close(); } catch {}
      try { sock?.end?.(); } catch {}
      try { fs.rmSync(TEMP_AUTH_DIR, { recursive: true, force: true }); } catch {}
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, code: 'TIMEOUT', reason: 'Sin respuesta en 14s', version, browser, label });
    }, 14000);

    try {
      const { state } = await useMultiFileAuthState(TEMP_AUTH_DIR);
      sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        browser,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        connectTimeoutMs: 12000
      });

      sock.ev.on('connection.update', (u) => {
        if (u.qr) {
          return finish({ ok: true, code: 200, reason: 'Handshake aceptado (QR recibido)', version, browser, label });
        }
        if (u.connection === 'open') {
          return finish({ ok: true, code: 200, reason: 'Conexión abierta', version, browser, label });
        }
        if (u.connection === 'close') {
          const code = new Boom(u.lastDisconnect?.error)?.output?.statusCode || 'UNKNOWN';
          const reason = u.lastDisconnect?.error?.message || String(code);
          return finish({ ok: false, code, reason, version, browser, label });
        }
      });
    } catch (err) {
      finish({ ok: false, code: 'EXCEPTION', reason: err?.message || String(err), version, browser, label });
    }
  });
}

function explainFailure(results) {
  const codes = results.map(r => r.code);
  console.log(chalk.bgRed.white('\n ❌ DIAGNÓSTICO DE FALLO '));

  if (codes.includes(405)) {
    console.log(chalk.yellow('• Código 405 (Connection Failure): WhatsApp rechazó el protocolo o la versión de cliente.'));
    console.log(chalk.white('  Solución 1: Actualiza Baileys en Termux -> ') + chalk.cyan('npm install @whiskeysockets/baileys@latest'));
    console.log(chalk.white('  Solución 2: Si sigues en Baileys v6.7.x y WhatsApp cambió el handshake, prueba:'));
    console.log(chalk.cyan('  npm install @whiskeysockets/baileys@7.0.0-rc.9') + chalk.gray(' (o la última versión estable disponible en npm).'));
  } else if (codes.includes(428)) {
    console.log(chalk.yellow('• Código 428: WhatsApp cerró la conexión por versión desactualizada o corte de red.'));
  } else if (codes.includes(403) || codes.includes(401)) {
    console.log(chalk.yellow('• Código 401/403: Sesión rechazada o número con restricción temporal.'));
    console.log(chalk.white('  Solución: Borra la carpeta session (rm -rf session) y espera 15 min antes de volver a vincular.'));
  } else if (codes.every(c => c === 'TIMEOUT')) {
    console.log(chalk.yellow('• Timeout en todos los intentos: Tu red Wi-Fi/datos o DNS está bloqueando web.whatsapp.com.'));
    console.log(chalk.white('  Solución: Cambia entre Wi-Fi y datos móviles (o activa DNS 1.1.1.1) y vuelve a ejecutar node diagnostico.js.'));
  } else {
    console.log(chalk.yellow(`• Códigos detectados: ${[...new Set(codes)].join(', ')}`));
  }
}

async function run() {
  console.log(chalk.cyan.bold('\n🩺 IDENTIFICADOR DE PROBLEMAS DE CONEXIÓN WHATSAPP (BAILEYS)\n'));

  // 1. Entorno
  let baileysVer = 'desconocida';
  try {
    baileysVer = require(path.resolve(process.cwd(), 'node_modules/@whiskeysockets/baileys/package.json')).version;
  } catch {}
  console.log(chalk.white(`1) Entorno: Node ${process.version} | Baileys v${baileysVer}`));

  // 2. Red y DNS
  try {
    const res = await dns.lookup('web.whatsapp.com');
    console.log(chalk.green(`2) DNS OK: web.whatsapp.com → ${res.address}`));
  } catch (err) {
    console.log(chalk.red(`2) ❌ ERROR DE RED/DNS: No se puede resolver web.whatsapp.com (${err.message})`));
    console.log(chalk.yellow('   Revisa tu internet o cambia de Wi-Fi a datos móviles y repite la prueba.'));
    process.exit(1);
  }

  // 3. Revisión de carpeta session/
  const sessionDir = path.resolve(process.cwd(), 'session');
  const credsPath = path.join(sessionDir, 'creds.json');
  if (fs.existsSync(credsPath)) {
    try {
      const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
      console.log(chalk.white(`3) Sesión local: existe creds.json (registered: ${Boolean(creds.registered)})`));
      if (!creds.registered) {
        console.log(chalk.yellow('   ⚠️ Hay una sesión a medio vincular (registered: false). Conviene borrarla con: rm -rf session'));
      }
    } catch {
      console.log(chalk.red('3) ⚠️ session/creds.json está dañado. Bórralo con: rm -rf session'));
    }
  } else {
    console.log(chalk.white('3) Sesión local: limpia (sin creds.json, lista para nueva vinculación).'));
  }

  // 4. Recolectar versiones en vivo
  console.log(chalk.cyan('\n4) Buscando versiones de WhatsApp Web en vivo...'));
  const found = [];

  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const r = await fetchLatestWaWebVersion({});
      console.log(chalk.gray(`   • fetchLatestWaWebVersion() : ${fmtVer(r.version)} (isLatest: ${r.isLatest})`));
      if (r?.version) found.push({ source: 'fetchLatestWaWebVersion', version: r.version, priority: r.isLatest ? 1 : 5 });
    } catch {}
  }

  const directVer = await fetchVersionFromWaWebDirect();
  console.log(chalk.gray(`   • web.whatsapp.com directo  : ${directVer ? fmtVer(directVer) : 'no disponible'}`));
  if (directVer) found.push({ source: 'web.whatsapp.com', version: directVer, priority: 1 });

  const wppVer = await fetchVersionFromWppConnect();
  console.log(chalk.gray(`   • wppconnect.io registry    : ${wppVer ? fmtVer(wppVer) : 'no disponible'}`));
  if (wppVer) found.push({ source: 'wppconnect.io', version: wppVer, priority: 2 });

  if (typeof fetchLatestBaileysVersion === 'function') {
    try {
      const r = await fetchLatestBaileysVersion();
      console.log(chalk.gray(`   • fetchLatestBaileysVersion : ${fmtVer(r.version)} (isLatest: ${r.isLatest})`));
      if (r?.version) found.push({ source: 'fetchLatestBaileysVersion', version: r.version, priority: 4 });
    } catch {}
  }

  found.push({ source: 'fallback-nov2026', version: KNOWN_LIVE_FALLBACK, priority: 3 });
  found.sort((a, b) => a.priority - b.priority);

  const candidates = uniqueVersions(found);
  const browsers = [
    { name: 'macOS Safari', value: Browsers.macOS('Safari') },
    { name: 'Windows Chrome', value: ['Windows', 'Chrome', '145.0.0'] },
    { name: 'Ubuntu Chrome', value: Browsers.ubuntu('Chrome') }
  ];

  // 5. Probar combinaciones reales contra WhatsApp
  console.log(chalk.cyan('\n5) Probando conexión real contra los servidores de WhatsApp...'));
  const results = [];
  let winner = null;

  outer:
  for (const cand of candidates.slice(0, 3)) {
    for (const br of browsers) {
      const label = `${fmtVer(cand.version)} [${cand.source}] + ${br.name}`;
      process.stdout.write(chalk.gray(`   → Probando ${label}... `));
      const res = await probeConnection(cand.version, br.value, label);
      results.push(res);

      if (res.ok) {
        console.log(chalk.green.bold('✅ CONECTÓ'));
        winner = {
          version: cand.version,
          browser: br.value,
          browserName: br.name,
          source: cand.source,
          verifiedAt: Date.now()
        };
        break outer;
      } else {
        console.log(chalk.red(`❌ (${res.code}) ${res.reason}`));
      }
    }
  }

  if (winner) {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(winner, null, 2), 'utf8');
    console.log(chalk.bgGreen.black('\n ✅ SOLUCIÓN ENCONTRADA Y GUARDADA '));
    console.log(chalk.green(`• Versión funcional : [${winner.version.join(', ')}] (${winner.source})`));
    console.log(chalk.green(`• Navegador         : ${winner.browserName}`));
    console.log(chalk.green(`• Guardado en       : ${path.basename(CACHE_FILE)}`));
    console.log(chalk.white('\nAhora inicia tu bot normalmente con: ') + chalk.cyan.bold('npm start\n'));
  } else {
    explainFailure(results);
  }
}

run().catch(err => {
  console.error(chalk.red('❌ Error inesperado en diagnóstico:'), err);
  process.exit(1);
});
