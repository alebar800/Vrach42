import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs, validateConfig, loadConfig } from '../src/config.js';

const validAttachedRaw = () => ({
  mode: 'attached',
  patient: {
    lastName: '  Иванова ',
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
});

test('parseCliArgs parses flags and config path', () => {
  assert.deepEqual(parseCliArgs(['--dry-run', '--now', '--config', 'custom.json']), {
    configPath: 'custom.json',
    dryRun: true,
    now: true,
    login: false,
    help: false,
  });
});

test('parseCliArgs parses --login and defaults', () => {
  assert.deepEqual(parseCliArgs(['--login']), {
    configPath: 'config.json',
    dryRun: undefined,
    now: false,
    login: true,
    help: false,
  });
});

test('validateConfig normalizes valid attached config and applies defaults', () => {
  const cfg = validateConfig(validAttachedRaw());
  assert.equal(cfg.mode, 'attached');
  assert.equal(cfg.patient.lastName, 'Иванова');
  assert.equal(cfg.maxDaysAhead, 1);
  assert.equal(cfg.targetTime, '08:00:00');
  assert.equal(cfg.prepareLeadSeconds, 30);
  assert.equal(cfg.huntStartLeadSeconds, 3);
  assert.equal(cfg.huntDurationMinutes, 5);
  assert.equal(cfg.pollIntervalMs, 500);
  assert.equal(cfg.keepAliveIntervalMinutes, 10);
  assert.equal(cfg.dryRun, true);
  assert.equal(cfg.headless, false);
  assert.deepEqual(cfg.telegram, { botToken: '', chatId: '' });
});

test('validateConfig accepts all mode without snils or gender', () => {
  const raw = validAttachedRaw();
  raw.mode = 'all';
  delete raw.patient.snils;
  delete raw.patient.gender;
  const cfg = validateConfig(raw);
  assert.equal(cfg.mode, 'all');
  assert.equal(cfg.patient.snils, '');
  assert.equal(cfg.patient.gender, '');
});

test('validateConfig rejects missing required fields and bad formats', () => {
  const missingSnils = validAttachedRaw();
  missingSnils.patient.snils = '';
  assert.throws(() => validateConfig(missingSnils), /СНИЛС|snils/i);

  const missingOms = validAttachedRaw();
  missingOms.patient.omsNumber = '';
  assert.throws(() => validateConfig(missingOms), /ОМС|omsNumber/i);

  const missingSpec = validAttachedRaw();
  missingSpec.specialtyQuery = '   ';
  assert.throws(() => validateConfig(missingSpec), /specialtyQuery|специальност/i);

  const badBirthdate = validAttachedRaw();
  badBirthdate.patient.birthdate = '1998-04-15';
  assert.throws(() => validateConfig(badBirthdate), /ДД\.ММ\.ГГГГ|birthdate/i);

  const badTargetTime = validAttachedRaw();
  badTargetTime.targetTime = '8:00';
  assert.throws(() => validateConfig(badTargetTime), /targetTime|ЧЧ:ММ:СС/i);

  const badTimeFrom = validAttachedRaw();
  badTimeFrom.timeFrom = '99:99';
  assert.throws(() => validateConfig(badTimeFrom), /timeFrom|ЧЧ:ММ/i);
});

test('loadConfig reads JSON file and applies CLI dryRun override', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-cfg-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  const raw = { ...validAttachedRaw(), dryRun: false };
  fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2), 'utf8');

  try {
    const loaded = loadConfig(cfgPath, { dryRun: true });
    assert.equal(loaded.dryRun, true);
    assert.equal(loaded.specialtyQuery, 'Терапевт');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseCliArgs rejects unknown flags and missing --config value', () => {
  assert.throws(() => parseCliArgs(['--dryrun']), /Неизвестный флаг|--dryrun/i);
  assert.throws(() => parseCliArgs(['--config']), /--config/i);
});

test('validateConfig accepts numeric telegram.chatId and rejects bad booleans/ranges/null numbers', () => {
  const withNumericChat = {
    ...validAttachedRaw(),
    telegram: { botToken: '123:ABC', chatId: 987654321 },
  };
  const cfg = validateConfig(withNumericChat);
  assert.equal(cfg.telegram.chatId, '987654321');

  assert.throws(() => validateConfig({ ...validAttachedRaw(), dryRun: 'false' }), /dryRun/i);
  assert.throws(() => validateConfig({ ...validAttachedRaw(), maxDaysAhead: null }), /maxDaysAhead/i);
  assert.throws(
    () => validateConfig({ ...validAttachedRaw(), timeFrom: '18:00', timeTo: '09:00' }),
    /timeFrom|timeTo/i
  );
  assert.throws(
    () => validateConfig({ ...validAttachedRaw(), prepareLeadSeconds: 5, huntStartLeadSeconds: 10 }),
    /huntStartLeadSeconds|prepareLeadSeconds/i
  );
});

test('loadConfig handles UTF-8 BOM saved by Windows Notepad', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-bom-'));
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, '\uFEFF' + JSON.stringify(validAttachedRaw()), 'utf8');
  try {
    const loaded = loadConfig(cfgPath);
    assert.equal(loaded.patient.lastName, 'Иванова');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateConfig normalizes and validates timeWindows ranges', () => {
  const cfg = validateConfig({
    ...validAttachedRaw(),
    timeWindows: '12:00–14:00; 17:00 - 19:00',
  });
  assert.equal(cfg.timeWindows, '12:00-14:00, 17:00-19:00');

  assert.throws(
    () => validateConfig({ ...validAttachedRaw(), timeWindows: '15:00-12:00' }),
    /timeWindows|диапазон/i
  );
  assert.throws(
    () => validateConfig({ ...validAttachedRaw(), timeWindows: '12:00-25:00' }),
    /timeWindows|формат/i
  );
});
