import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright';
import { createGuiServer } from '../src/guiServer.js';

function createFakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.pid = 42420;
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    proc.emit('exit', 0, 'SIGTERM');
    return true;
  };
  return proc;
}

const sampleValidConfig = () => ({
  mode: 'attached',
  patient: {
    lastName: 'Иванова',
    firstName: 'Анна',
    middleName: 'Сергеевна',
    birthdate: '15.04.1998',
    gender: 'woman',
    snils: '123-456-789 00',
    omsSeries: '',
    omsNumber: '4200000000000000',
    phone: '+79001234567',
    email: 'anna@example.com',
  },
  clinicQuery: 'Поликлиника №5',
  specialtyQuery: 'Терапевт',
  doctorQuery: '',
  maxDaysAhead: 1,
  timeFrom: '',
  timeTo: '',
  targetTime: '08:00:00',
  dryRun: true,
  headless: false,
  telegram: { botToken: '', chatId: '' },
});

test('GUI server serves state, protects POST with CSRF token, validates and saves config', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-gui-'));
  fs.writeFileSync(
    path.join(tmpRoot, 'config.example.json'),
    JSON.stringify(sampleValidConfig(), null, 2),
    'utf8'
  );

  const server = createGuiServer({
    projectRoot: tmpRoot,
    publicDir: path.resolve('public'),
    port: 0,
  });

  try {
    const { url, csrfToken } = await server.start();

    const stateRes = await fetch(`${url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.status, 'idle');
    assert.equal(state.configExists, false);
    assert.equal(state.config.specialtyQuery, 'Терапевт');

    // Missing CSRF token -> 403
    const noCsrf = await fetch(`${url}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sampleValidConfig()),
    });
    assert.equal(noCsrf.status, 403);

    // Invalid config -> 400 with Russian error
    const badCfg = sampleValidConfig();
    badCfg.patient.omsNumber = '';
    const badRes = await fetch(`${url}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(badCfg),
    });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.match(badBody.error, /ОМС/i);

    // Valid config -> 200 and writes config.json
    const updated = sampleValidConfig();
    updated.specialtyQuery = 'Невролог';
    const okRes = await fetch(`${url}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify(updated),
    });
    assert.equal(okRes.status, 200);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8'));
    assert.equal(saved.specialtyQuery, 'Невролог');
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('GUI server manages run/stop lifecycle, streams logs, prevents concurrent runs, and serves latest screenshot', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-gui-run-'));
  fs.writeFileSync(
    path.join(tmpRoot, 'config.json'),
    JSON.stringify(sampleValidConfig(), null, 2),
    'utf8'
  );
  const logsDir = path.join(tmpRoot, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  let spawnedProc = null;
  let lastSpawnArgs = null;
  const server = createGuiServer({
    projectRoot: tmpRoot,
    publicDir: path.resolve('public'),
    port: 0,
    spawnAction: (action) => {
      lastSpawnArgs = action;
      spawnedProc = createFakeProcess();
      return spawnedProc;
    },
    stopProcess: (proc) => {
      proc.kill();
    },
  });

  try {
    const { url, csrfToken } = await server.start();

    // No screenshot yet -> 404
    const noShot = await fetch(`${url}/api/screenshot/latest`);
    assert.equal(noShot.status, 404);

    // Start dry-run
    const runRes = await fetch(`${url}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ action: 'dry-run', config: sampleValidConfig() }),
    });
    assert.equal(runRes.status, 200);
    assert.equal(lastSpawnArgs, 'dry-run');

    // Second concurrent run -> 409
    const dupRes = await fetch(`${url}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
      body: JSON.stringify({ action: 'start' }),
    });
    assert.equal(dupRes.status, 409);

    // Emit log line & create screenshot
    spawnedProc.stdout.emit('data', Buffer.from('[test] Найден талон!\n'));
    const shotPath = path.join(logsDir, '2026-12-30-08-00-01_booked-ticket.png');
    fs.writeFileSync(shotPath, Buffer.from([137, 80, 78, 71]));

    const runningState = await (await fetch(`${url}/api/state`)).json();
    assert.equal(runningState.status, 'running');
    assert.ok(runningState.logs.some((l) => l.includes('Найден талон!')));

    const shotRes = await fetch(`${url}/api/screenshot/latest`);
    assert.equal(shotRes.status, 200);
    assert.equal(shotRes.headers.get('content-type'), 'image/png');

    // Stop process -> returns to idle
    const stopRes = await fetch(`${url}/api/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    });
    assert.equal(stopRes.status, 200);
    assert.equal(spawnedProc.killed, true);

    const afterState = await (await fetch(`${url}/api/state`)).json();
    assert.equal(afterState.status, 'idle');
  } finally {
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('GUI web page renders cleanly in Chromium, validates/saves form, and streams SSE logs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-gui-e2e-'));
  fs.writeFileSync(
    path.join(tmpRoot, 'config.example.json'),
    JSON.stringify(sampleValidConfig(), null, 2),
    'utf8'
  );

  let spawnedProc = null;
  const server = createGuiServer({
    projectRoot: tmpRoot,
    publicDir: path.resolve('public'),
    port: 0,
    spawnAction: () => {
      spawnedProc = createFakeProcess();
      setTimeout(() => {
        spawnedProc.stdout.emit('data', Buffer.from('[E2E] Проверка подключения к vrach42.ru\n'));
      }, 80);
      return spawnedProc;
    },
    stopProcess: (proc) => proc.kill(),
  });

  const browser = await chromium.launch({ headless: true });
  try {
    const { url } = await server.start();
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.goto(url, { waitUntil: 'networkidle' });

    // Switch mode radio to "all" -> hides SNILS/gender section, then switch back
    await page.locator('label[for="mode-all"]').click();
    assert.equal(await page.locator('#attached-only-fields').isHidden(), true);
    await page.locator('label[for="mode-attached"]').click();
    assert.equal(await page.locator('#attached-only-fields').isVisible(), true);

    // Edit specialty, doctor, and click two time preset buttons on main screen (without opening <details>)
    assert.equal(await page.locator('#doctorQuery').isVisible(), true);
    assert.equal(await page.locator('#timeWindows').isVisible(), true);
    await page.locator('#specialtyQuery').fill('Стоматолог');
    await page.locator('#doctorQuery').fill('Петрова');
    await page.locator('button[data-preset="12:00-14:00"]').click();
    await page.locator('button[data-preset="18:00-20:00"]').click();
    assert.equal(await page.locator('#timeWindows').inputValue(), '12:00-14:00, 18:00-20:00');
    await page.locator('#save-btn').click();
    await page.locator('#form-feedback').waitFor({ state: 'visible' });
    await page.waitForFunction(() =>
      document.getElementById('form-feedback').textContent.includes('сохранены')
    );

    const saved = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'config.json'), 'utf8'));
    assert.equal(saved.specialtyQuery, 'Стоматолог');
    assert.equal(saved.doctorQuery, 'Петрова');
    assert.equal(saved.timeWindows, '12:00-14:00, 18:00-20:00');

    // Trigger dry-run and verify live SSE log appears
    await page.locator('#btn-dry-run').click();
    await page.waitForFunction(() =>
      document.getElementById('log-output').textContent.includes('Проверка подключения к vrach42.ru')
    );
    assert.equal(await page.locator('#btn-stop').isVisible(), true);

    // Stop via UI button
    await page.locator('#btn-stop').click();
    await page.waitForFunction(() =>
      document.getElementById('status-text').textContent.includes('Готов')
    );

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
