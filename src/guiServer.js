import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { validateConfig } from './config.js';

const MAX_LOG_LINES = 400;
const MAX_BODY_BYTES = 256 * 1024;

const ACTION_LABELS = {
  start: 'Охота к 08:00',
  'dry-run': 'Тестовый прогон (без записи)',
  login: 'Вход через Госуслуги',
};

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function findLatestScreenshot(logsDir) {
  if (!fs.existsSync(logsDir)) return null;
  try {
    const files = fs
      .readdirSync(logsDir)
      .filter((f) => f.toLowerCase().endsWith('.png'))
      .map((name) => {
        const fullPath = path.join(logsDir, name);
        const stat = fs.statSync(fullPath);
        return { name, fullPath, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    return files[0] || null;
  } catch {
    return null;
  }
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Слишком большой запрос.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function defaultSpawnAction(action, projectRoot) {
  const env = { ...process.env, FORCE_COLOR: '0' };
  if (action === 'login') {
    return spawn(process.execPath, [path.join(projectRoot, 'src', 'index.js'), '--login'], {
      cwd: projectRoot,
      env,
      windowsHide: true,
    });
  }
  if (action === 'dry-run') {
    return spawn(process.execPath, [path.join(projectRoot, 'src', 'index.js'), '--dry-run', '--now'], {
      cwd: projectRoot,
      env,
      windowsHide: true,
    });
  }
  // action === 'start': use PowerShell keep-awake wrapper on Windows
  if (process.platform === 'win32') {
    return spawn(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(projectRoot, 'scripts', 'keep-awake.ps1')],
      {
        cwd: projectRoot,
        env,
        windowsHide: true,
      }
    );
  }
  return spawn(process.execPath, [path.join(projectRoot, 'src', 'index.js')], {
    cwd: projectRoot,
    env,
  });
}

function defaultStopProcess(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {
      proc.kill();
    });
  } else {
    proc.kill('SIGTERM');
  }
}

export function createGuiServer({
  projectRoot,
  publicDir,
  port = 4242,
  spawnAction = defaultSpawnAction,
  stopProcess = defaultStopProcess,
} = {}) {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedPublic = path.resolve(publicDir || path.join(resolvedRoot, 'public'));
  const configPath = path.join(resolvedRoot, 'config.json');
  const exampleConfigPath = path.join(resolvedRoot, 'config.example.json');
  const logsDir = path.join(resolvedRoot, 'logs');
  const csrfToken = crypto.randomBytes(24).toString('hex');

  let activeProc = null;
  let activeAction = null;
  let lastExitCode = null;
  const logs = [];
  const sseClients = new Set();

  function pushLog(line) {
    const clean = String(line).replace(/\r$/, '');
    if (!clean) return;
    logs.push(clean);
    if (logs.length > MAX_LOG_LINES) {
      logs.splice(0, logs.length - MAX_LOG_LINES);
    }
    broadcast('log', { line: clean });
  }

  function getStatusPayload() {
    const latest = findLatestScreenshot(logsDir);
    return {
      status: activeProc ? 'running' : 'idle',
      action: activeAction,
      actionLabel: activeAction ? ACTION_LABELS[activeAction] || activeAction : '',
      lastExitCode,
      latestScreenshot: latest ? { name: latest.name, mtimeMs: latest.mtimeMs } : null,
    };
  }

  function broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function loadCurrentConfig() {
    const exists = fs.existsSync(configPath);
    const config = readJsonSafe(configPath) || readJsonSafe(exampleConfigPath) || {};
    return { config, configExists: exists };
  }

  function saveConfigObject(raw) {
    const validated = validateConfig(raw);
    fs.writeFileSync(configPath, JSON.stringify(validated, null, 2) + '\n', 'utf8');
    return validated;
  }

  function checkCsrfAndOrigin(req, boundPort) {
    const token = req.headers['x-csrf-token'];
    if (token !== csrfToken) return false;
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${boundPort}` && origin !== `http://localhost:${boundPort}`) {
      return false;
    }
    return true;
  }

  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
    const pathname = urlObj.pathname;

    try {
      // Static assets
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const htmlPath = path.join(resolvedPublic, 'index.html');
        if (!fs.existsSync(htmlPath)) {
          res.writeHead(404);
          res.end('UI not found');
          return;
        }
        const html = fs
          .readFileSync(htmlPath, 'utf8')
          .replace('__CSRF_TOKEN__', csrfToken);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && (pathname === '/styles.css' || pathname === '/app.js')) {
        const assetPath = path.join(resolvedPublic, pathname.slice(1));
        if (!fs.existsSync(assetPath)) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const contentType = pathname.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : 'application/javascript; charset=utf-8';
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(assetPath));
        return;
      }

      // API: GET /api/state
      if (req.method === 'GET' && pathname === '/api/state') {
        const { config, configExists } = loadCurrentConfig();
        sendJson(res, 200, {
          ...getStatusPayload(),
          config,
          configExists,
          logs,
        });
        return;
      }

      // API: GET /api/events (SSE)
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: status\ndata: ${JSON.stringify(getStatusPayload())}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // API: GET /api/screenshot/latest
      if (req.method === 'GET' && pathname === '/api/screenshot/latest') {
        const latest = findLatestScreenshot(logsDir);
        if (!latest) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Скриншотов пока нет');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'no-store',
        });
        res.end(fs.readFileSync(latest.fullPath));
        return;
      }

      // Mutating routes require CSRF token
      if (req.method === 'POST') {
        if (!checkCsrfAndOrigin(req, boundPort)) {
          sendJson(res, 403, { error: 'Недействительный токен сессии. Обновите страницу.' });
          return;
        }
      }

      // API: POST /api/config
      if (req.method === 'POST' && pathname === '/api/config') {
        const bodyText = await readRequestBody(req);
        let parsed;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          sendJson(res, 400, { error: 'Некорректный JSON.' });
          return;
        }
        try {
          const saved = saveConfigObject(parsed);
          sendJson(res, 200, { ok: true, config: saved });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }

      // API: POST /api/run
      if (req.method === 'POST' && pathname === '/api/run') {
        if (activeProc) {
          sendJson(res, 409, { error: 'Бот уже запущен. Сначала нажмите «Остановить».' });
          return;
        }

        const bodyText = await readRequestBody(req);
        let payload;
        try {
          payload = bodyText ? JSON.parse(bodyText) : {};
        } catch {
          sendJson(res, 400, { error: 'Некорректный JSON.' });
          return;
        }

        const action = payload.action;
        if (!['start', 'dry-run', 'login'].includes(action)) {
          sendJson(res, 400, { error: 'Неизвестное действие запуска.' });
          return;
        }

        // Auto-save config before start / dry-run if sent from UI
        if (action !== 'login' && payload.config) {
          try {
            saveConfigObject(payload.config);
          } catch (err) {
            sendJson(res, 400, { error: err.message });
            return;
          }
        }

        logs.length = 0;
        lastExitCode = null;
        activeAction = action;
        pushLog(`=== Запуск: ${ACTION_LABELS[action]} ===`);

        const proc = spawnAction(action, resolvedRoot);
        activeProc = proc;
        broadcast('status', getStatusPayload());

        let stdoutBuf = '';
        let stderrBuf = '';

        const flushBuffer = (buf, prefix = '') => {
          const parts = buf.split(/\r?\n/);
          const remainder = parts.pop();
          for (const line of parts) {
            if (line.trim()) pushLog(prefix + line);
          }
          return remainder;
        };

        proc.stdout?.on('data', (chunk) => {
          stdoutBuf = flushBuffer(stdoutBuf + chunk.toString('utf8'));
          broadcast('status', getStatusPayload());
        });

        proc.stderr?.on('data', (chunk) => {
          stderrBuf = flushBuffer(stderrBuf + chunk.toString('utf8'), '[stderr] ');
        });

        proc.on('error', (err) => {
          pushLog(`[Ошибка запуска] ${err.message}`);
          activeProc = null;
          activeAction = null;
          lastExitCode = 1;
          broadcast('status', getStatusPayload());
        });

        proc.on('exit', (code) => {
          if (stdoutBuf.trim()) pushLog(stdoutBuf);
          if (stderrBuf.trim()) pushLog(`[stderr] ${stderrBuf}`);
          pushLog(`=== Завершено (код: ${code ?? 0}) ===`);
          activeProc = null;
          activeAction = null;
          lastExitCode = code ?? 0;
          broadcast('status', getStatusPayload());
        });

        sendJson(res, 200, { ok: true, ...getStatusPayload() });
        return;
      }

      // API: POST /api/stop
      if (req.method === 'POST' && pathname === '/api/stop') {
        if (!activeProc) {
          sendJson(res, 200, { ok: true, ...getStatusPayload() });
          return;
        }
        pushLog('=== Остановка по запросу пользователя... ===');
        const procToStop = activeProc;
        stopProcess(procToStop);
        sendJson(res, 200, { ok: true, stopping: true });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Внутренняя ошибка сервера' });
    }
  });

  function listenOn(tryPort) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(tryPort, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : tryPort;
        resolve({ port: boundPort, url: `http://127.0.0.1:${boundPort}`, csrfToken });
      });
    });
  }

  async function start() {
    try {
      return await listenOn(port);
    } catch (err) {
      if (err && err.code === 'EADDRINUSE' && port !== 0) {
        return listenOn(0);
      }
      throw err;
    }
  }

  function close() {
    if (activeProc) {
      try {
        stopProcess(activeProc);
      } catch {
        // ignore
      }
      activeProc = null;
    }
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
    });
  }

  return { server, start, close, csrfToken };
}
