import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNotifier } from '../src/notify.js';

test('log writes timestamped lines to daily log file', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-logs-'));
  try {
    const notifier = createNotifier({ logsDir, telegram: { botToken: '', chatId: '' }, silent: true });
    notifier.log('Тестовое событие');
    const files = fs.readdirSync(logsDir).filter((f) => f.endsWith('.log'));
    assert.equal(files.length, 1);
    const content = fs.readFileSync(path.join(logsDir, files[0]), 'utf8');
    assert.match(content, /Тестовое событие/);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('notify returns not_configured when telegram credentials are empty', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-logs-'));
  try {
    const notifier = createNotifier({ logsDir, telegram: { botToken: '', chatId: '' }, silent: true });
    const res = await notifier.notify('Запись выполнена');
    assert.deepEqual(res, { sent: false, reason: 'not_configured' });
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('notify sends text via sendMessage and photo via sendPhoto when screenshot exists', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-logs-'));
  const pngPath = path.join(logsDir, 'ticket.png');
  fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71])); // minimal PNG header bytes

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };

  try {
    const notifier = createNotifier({
      logsDir,
      telegram: { botToken: '123:ABC', chatId: '999' },
      fetchImpl: fakeFetch,
      silent: true,
    });

    const textRes = await notifier.notify('Привет');
    assert.equal(textRes.sent, true);
    assert.match(calls[0].url, /\/bot123:ABC\/sendMessage$/);

    const photoRes = await notifier.notify('Талон пойман', pngPath);
    assert.equal(photoRes.sent, true);
    assert.match(calls[1].url, /\/bot123:ABC\/sendPhoto$/);
    assert.ok(calls[1].init.body instanceof FormData);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('notify catches network and HTTP errors without throwing', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-logs-'));
  try {
    const failingFetch = async () => {
      throw new Error('ECONNRESET');
    };
    const notifier1 = createNotifier({
      logsDir,
      telegram: { botToken: '123:ABC', chatId: '999' },
      fetchImpl: failingFetch,
      silent: true,
    });
    const res1 = await notifier1.notify('Проверка ошибки сети');
    assert.equal(res1.sent, false);
    assert.match(res1.reason, /ECONNRESET/);

    const status500Fetch = async () => ({ ok: false, status: 500, text: async () => 'Internal Error' });
    const notifier2 = createNotifier({
      logsDir,
      telegram: { botToken: '123:ABC', chatId: '999' },
      fetchImpl: status500Fetch,
      silent: true,
    });
    const res2 = await notifier2.notify('Проверка 500');
    assert.equal(res2.sent, false);
    assert.match(res2.reason, /500/);

    let receivedSignal = null;
    const okFalseFetch = async (_url, init) => {
      receivedSignal = init.signal;
      return { ok: true, status: 200, text: async () => '{"ok":false,"description":"Bad Request"}' };
    };
    const notifier3 = createNotifier({
      logsDir,
      telegram: { botToken: '123:SECRET_TOKEN', chatId: '999' },
      fetchImpl: okFalseFetch,
      silent: true,
    });
    const res3 = await notifier3.notify('Проверка ok:false');
    assert.equal(res3.sent, false);
    assert.ok(receivedSignal, 'fetch should receive an AbortSignal timeout');

    const leakingFetch = async (url) => {
      throw new Error(`request to ${url} failed`);
    };
    const notifier4 = createNotifier({
      logsDir,
      telegram: { botToken: '123:SECRET_TOKEN', chatId: '999' },
      fetchImpl: leakingFetch,
      silent: true,
    });
    const res4 = await notifier4.notify('Проверка редакции токена');
    assert.equal(res4.sent, false);
    assert.doesNotMatch(res4.reason, /SECRET_TOKEN/);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});
