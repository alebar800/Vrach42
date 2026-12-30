import fs from 'node:fs';
import path from 'node:path';

const BIRTHDATE_RE = /^(\d{2})\.(\d{2})\.(\d{4})$/;
const TARGET_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/;
const HM_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function str(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function strOrNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return str(val);
}

function parseStrictNumber(val, defaultVal, fieldName) {
  if (val === undefined) return defaultVal;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Поле ${fieldName} должно быть числом.`);
  }
  return val;
}

function parseStrictBoolean(val, defaultVal, fieldName) {
  if (val === undefined) return defaultVal;
  if (typeof val !== 'boolean') {
    throw new Error(`Поле ${fieldName} должно быть true или false (без кавычек).`);
  }
  return val;
}

function isValidCalendarDate(day, month, year) {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2100) {
    return false;
  }
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day;
}

export function parseCliArgs(argv) {
  const result = {
    configPath: 'config.json',
    dryRun: undefined,
    now: false,
    login: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      result.dryRun = true;
    } else if (arg === '--live') {
      result.dryRun = false;
    } else if (arg === '--now') {
      result.now = true;
    } else if (arg === '--login') {
      result.login = true;
    } else if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--config') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Для флага --config нужно указать путь к JSON-файлу.');
      }
      result.configPath = argv[++i];
    } else {
      throw new Error(`Неизвестный флаг: "${arg}". Запустите с --help для списка флагов.`);
    }
  }

  return result;
}

export function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Конфиг должен быть JSON-объектом.');
  }

  const mode = raw.mode === 'all' ? 'all' : raw.mode === undefined || raw.mode === 'attached' ? 'attached' : null;
  if (!mode) {
    throw new Error('Поле mode должно быть "attached" ("По прикреплению") или "all" ("Все медучреждения").');
  }

  const p = raw.patient && typeof raw.patient === 'object' ? raw.patient : {};
  const patient = {
    lastName: str(p.lastName),
    firstName: str(p.firstName),
    middleName: str(p.middleName),
    birthdate: str(p.birthdate),
    gender: str(p.gender).toLowerCase(),
    snils: str(p.snils),
    omsSeries: str(p.omsSeries),
    omsNumber: strOrNumber(p.omsNumber),
    phone: str(p.phone),
    email: str(p.email),
  };

  if (!patient.lastName) throw new Error('Не указана фамилия пациента (patient.lastName).');
  if (!patient.firstName) throw new Error('Не указано имя пациента (patient.firstName).');

  const bMatch = BIRTHDATE_RE.exec(patient.birthdate);
  if (!bMatch || !isValidCalendarDate(Number(bMatch[1]), Number(bMatch[2]), Number(bMatch[3]))) {
    throw new Error('Дата рождения (patient.birthdate) должна быть в формате ДД.ММ.ГГГГ (например, 15.04.1998).');
  }

  if (!patient.omsNumber) {
    throw new Error('Не указан номер полиса ОМС (patient.omsNumber).');
  }

  if (mode === 'attached') {
    if (!patient.snils) {
      throw new Error('Для режима "attached" ("По прикреплению") обязателен СНИЛС (patient.snils).');
    }
    if (patient.gender !== 'man' && patient.gender !== 'woman') {
      throw new Error('Для режима "attached" укажите пол (patient.gender): "man" или "woman".');
    }
  } else if (patient.gender && patient.gender !== 'man' && patient.gender !== 'woman') {
    throw new Error('Поле patient.gender должно быть "man", "woman" или пустым.');
  }

  const specialtyQuery = str(raw.specialtyQuery);
  if (!specialtyQuery) {
    throw new Error('Не указана специальность врача (specialtyQuery), например "Терапевт".');
  }

  const targetTime = raw.targetTime === undefined ? '08:00:00' : str(raw.targetTime);
  if (!TARGET_TIME_RE.test(targetTime)) {
    throw new Error('Поле targetTime должно быть в формате ЧЧ:ММ:СС (например, "08:00:00").');
  }

  const timeFrom = str(raw.timeFrom);
  if (timeFrom && !HM_TIME_RE.test(timeFrom)) {
    throw new Error('Поле timeFrom должно быть в формате ЧЧ:ММ (например, "08:00") или пустым.');
  }

  const timeTo = str(raw.timeTo);
  if (timeTo && !HM_TIME_RE.test(timeTo)) {
    throw new Error('Поле timeTo должно быть в формате ЧЧ:ММ (например, "18:00") или пустым.');
  }

  if (timeFrom && timeTo && timeFrom > timeTo) {
    throw new Error(`Поле timeFrom (${timeFrom}) не может быть позже timeTo (${timeTo}).`);
  }

  let timeWindows = '';
  const rawWindows = str(raw.timeWindows);
  if (rawWindows) {
    const parts = rawWindows
      .split(/[,;]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    const normalized = [];
    for (const part of parts) {
      const m = /^([01]\d|2[0-3]):([0-5]\d)\s*[-–—]\s*([01]\d|2[0-3]):([0-5]\d)$/.exec(part);
      if (!m) {
        throw new Error(
          `Некорректный формат интервала времени в timeWindows: "${part}". Используйте вид "12:00-14:00" (через запятую для нескольких).`
        );
      }
      const from = `${m[1]}:${m[2]}`;
      const to = `${m[3]}:${m[4]}`;
      if (from > to) {
        throw new Error(`Некорректный диапазон в timeWindows: "${from}-${to}" (начало позже конца).`);
      }
      normalized.push(`${from}-${to}`);
    }
    timeWindows = normalized.join(', ');
  }

  const maxDaysAhead = parseStrictNumber(raw.maxDaysAhead, 1, 'maxDaysAhead');
  if (!Number.isInteger(maxDaysAhead) || maxDaysAhead < 0 || maxDaysAhead > 60) {
    throw new Error('Поле maxDaysAhead должно быть целым числом от 0 до 60 (1 = сегодня и завтра).');
  }

  const prepareLeadSeconds = parseStrictNumber(raw.prepareLeadSeconds, 30, 'prepareLeadSeconds');
  const huntStartLeadSeconds = parseStrictNumber(raw.huntStartLeadSeconds, 3, 'huntStartLeadSeconds');
  const huntDurationMinutes = parseStrictNumber(raw.huntDurationMinutes, 5, 'huntDurationMinutes');
  const pollIntervalMs = parseStrictNumber(raw.pollIntervalMs, 500, 'pollIntervalMs');
  const keepAliveIntervalMinutes = parseStrictNumber(raw.keepAliveIntervalMinutes, 10, 'keepAliveIntervalMinutes');

  if (prepareLeadSeconds < 0) {
    throw new Error('prepareLeadSeconds должно быть неотрицательным числом.');
  }
  if (huntStartLeadSeconds < 0) {
    throw new Error('huntStartLeadSeconds должно быть неотрицательным числом.');
  }
  if (huntStartLeadSeconds > prepareLeadSeconds) {
    throw new Error('huntStartLeadSeconds не может быть больше prepareLeadSeconds.');
  }
  if (huntDurationMinutes <= 0) {
    throw new Error('huntDurationMinutes должно быть положительным числом.');
  }
  if (pollIntervalMs < 150) {
    throw new Error('pollIntervalMs должно быть не меньше 150 мс.');
  }
  if (keepAliveIntervalMinutes <= 0) {
    throw new Error('keepAliveIntervalMinutes должно быть положительным числом.');
  }

  const dryRun = parseStrictBoolean(raw.dryRun, true, 'dryRun');
  const headless = parseStrictBoolean(raw.headless, false, 'headless');

  const tg = raw.telegram && typeof raw.telegram === 'object' ? raw.telegram : {};

  return {
    mode,
    patient,
    clinicQuery: str(raw.clinicQuery),
    specialtyQuery,
    doctorQuery: str(raw.doctorQuery),
    maxDaysAhead,
    timeWindows,
    timeFrom,
    timeTo,
    targetTime,
    prepareLeadSeconds,
    huntStartLeadSeconds,
    huntDurationMinutes,
    pollIntervalMs,
    keepAliveIntervalMinutes,
    dryRun,
    headless,
    telegram: {
      botToken: str(tg.botToken),
      chatId: strOrNumber(tg.chatId),
    },
  };
}

export function loadConfig(configPath, cliOverrides = {}) {
  const absPath = path.resolve(configPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(
      `Файл конфига не найден: ${absPath}. Скопируйте config.example.json в config.json и заполните данные пациента.`
    );
  }
  let raw;
  try {
    const text = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`Ошибка чтения JSON в ${absPath}: ${err.message}`);
  }
  const merged = { ...raw };
  if (cliOverrides.dryRun !== undefined) {
    merged.dryRun = cliOverrides.dryRun;
  }
  return validateConfig(merged);
}
