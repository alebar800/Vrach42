import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCliArgs, loadConfig } from './config.js';
import { computeScheduleTimes } from './slotFilter.js';
import { createNotifier } from './notify.js';
import {
  BlockedGateError,
  launchBrowser,
  openLoginFlow,
  keepAlive,
  fillPatientStep,
  selectClinicStep,
  huntAndBook,
} from './vrach42.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmtDateTime(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function printHelp() {
  console.log(`Vrach42Bot — автозапись к врачу на vrach42.ru

Использование:
  node src/index.js [флаги]

Флаги:
  --login            Открыть браузер для ручного входа через Госуслуги (сохраняет профиль)
  --dry-run          Тестовый режим: находит талон и делает скриншот, НЕ записывается
  --live             Боевой режим: реально отправляет запись (перекрывает dryRun в конфиге)
  --now              Начать охоту прямо сейчас, не дожидаясь targetTime (08:00:00)
  --config <путь>    Указать альтернативный JSON-файл конфига (по умолчанию config.json)
  --help, -h         Показать эту справку
`);
}

async function waitUntilWithKeepAlive(page, targetDate, keepAliveIntervalMinutes, notifier) {
  const keepAliveMs = keepAliveIntervalMinutes * 60 * 1000;
  let lastKeepAlive = Date.now();

  while (Date.now() < targetDate.getTime()) {
    if (page.isClosed()) {
      throw new Error('Окно браузера было закрыто во время ожидания.');
    }

    const remainingMs = targetDate.getTime() - Date.now();
    if (remainingMs <= 0) break;

    if (Date.now() - lastKeepAlive >= keepAliveMs && remainingMs > 45_000) {
      const ka = await keepAlive(page, notifier);
      if (ka.blocked) {
        throw new BlockedGateError(ka.reason);
      }
      if (ka.reason === 'page_closed') {
        throw new Error('Окно браузера было закрыто во время ожидания.');
      }
      lastKeepAlive = Date.now();
      const minsLeft = Math.ceil((targetDate.getTime() - Date.now()) / 60_000);
      notifier.log(`До подготовки осталось ~${minsLeft} мин. (старт подготовки в ${fmtDateTime(targetDate)})`);
    }

    const chunk = Math.min(remainingMs, 10_000);
    await sleep(chunk);
  }
}

async function prepareWithRetries(page, config, notifier, maxAttempts = 3) {
  let lastErr;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      await fillPatientStep(page, config, notifier);
      const clinicName = await selectClinicStep(page, config, notifier, { waitSpecTimeoutMs: 10000 });
      return clinicName;
    } catch (err) {
      if (err instanceof BlockedGateError) {
        throw err;
      }
      lastErr = err;
      notifier.log(`Ошибка подготовки (попытка ${i}/${maxAttempts}): ${err.message}`);
      if (i < maxAttempts) {
        await sleep(1500);
      }
    }
  }
  throw lastErr;
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    printHelp();
    return;
  }

  const userDataDir = path.join(PROJECT_ROOT, 'user-data');
  const logsDir = path.join(PROJECT_ROOT, 'logs');

  if (cli.login) {
    const notifier = createNotifier({ logsDir });
    const { context, page } = await launchBrowser(userDataDir, { headless: false });
    try {
      await openLoginFlow(page, notifier);
    } finally {
      await context.close().catch(() => {});
    }
    return;
  }

  const configPath = path.isAbsolute(cli.configPath)
    ? cli.configPath
    : path.join(PROJECT_ROOT, cli.configPath);

  const config = loadConfig(configPath, { dryRun: cli.dryRun });
  const notifier = createNotifier({ logsDir, telegram: config.telegram });

  notifier.log(
    `Старт Vrach42Bot | режим=${config.mode} | специальность="${config.specialtyQuery}" | горизонт=${config.maxDaysAhead} дн. | dryRun=${config.dryRun}`
  );

  const { context, page } = await launchBrowser(userDataDir, { headless: config.headless });
  let exitCode = 0;

  const handleSignal = async (sig) => {
    notifier.log(`Получен сигнал ${sig}, закрываю браузер...`);
    await context.close().catch(() => {});
    process.exit(130);
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  try {
    const now = new Date();
    let prepareAt;
    let huntStartAt;
    let huntEndAt;

    if (cli.now) {
      prepareAt = now;
      huntStartAt = now;
      huntEndAt = new Date(now.getTime() + config.huntDurationMinutes * 60 * 1000);
      notifier.log(`Флаг --now: начинаю сразу, окно охоты до ${fmtDateTime(huntEndAt)}.`);
    } else {
      const sched = computeScheduleTimes(config.targetTime, now, {
        prepareLeadSeconds: config.prepareLeadSeconds,
        huntStartLeadSeconds: config.huntStartLeadSeconds,
        huntDurationMinutes: config.huntDurationMinutes,
      });
      prepareAt = sched.prepareAt;
      huntStartAt = sched.huntStartAt;
      huntEndAt = sched.huntEndAt;
      notifier.log(
        `Расписание: подготовка ${fmtDateTime(prepareAt)} | старт охоты ${fmtDateTime(huntStartAt)} | цель ${fmtDateTime(sched.targetAt)} | конец окна ${fmtDateTime(huntEndAt)}`
      );

      if (Date.now() < prepareAt.getTime()) {
        const ka = await keepAlive(page, notifier);
        if (ka.blocked) {
          throw new BlockedGateError(ka.reason);
        }
        await waitUntilWithKeepAlive(page, prepareAt, config.keepAliveIntervalMinutes, notifier);
      }
    }

    const clinicName = await prepareWithRetries(page, config, notifier, 3);
    notifier.log(`Подготовка завершена (клиника: "${clinicName}").`);

    if (Date.now() < huntStartAt.getTime()) {
      const waitMs = huntStartAt.getTime() - Date.now();
      notifier.log(`Жду ${Math.ceil(waitMs / 1000)} сек. до старта охоты (${fmtDateTime(huntStartAt)})...`);
      await sleep(waitMs);
    }

    const result = await huntAndBook(page, config, notifier, { huntEndAt });

    if (result.status === 'booked') {
      const msg =
        `✅ Запись на vrach42.ru выполнена!\n` +
        `Поликлиника: ${clinicName}\n` +
        `Специальность: ${config.specialtyQuery}\n` +
        `Врач: ${result.slot.doctorName}\n` +
        `Дата и время: ${result.slot.dateStr} ${result.slot.timeStr}` +
        (result.slot.room ? `\nКабинет: ${result.slot.room}` : '');
      await notifier.notify(msg, result.screenshotPath);
      if (!config.headless) {
        notifier.log('Окно браузера закроется через 10 секунд...');
        await sleep(10_000);
      }
      exitCode = 0;
    } else if (result.status === 'dry_run') {
      const msg =
        `🧪 [DRY-RUN] Найден подходящий талон на vrach42.ru (запись НЕ отправлена):\n` +
        `Поликлиника: ${clinicName}\n` +
        `Врач: ${result.slot.doctorName}\n` +
        `Дата и время: ${result.slot.dateStr} ${result.slot.timeStr}`;
      await notifier.notify(msg, result.screenshotPath);
      if (!config.headless) {
        notifier.log('Окно браузера закроется через 8 секунд...');
        await sleep(8_000);
      }
      exitCode = 0;
    } else if (result.status === 'blocked') {
      const msg = `⚠️ Vrach42Bot остановлен: обнаружена проверка/редирект (${result.reason}).`;
      await notifier.notify(msg, result.screenshotPath);
      exitCode = 1;
    } else if (result.status === 'error') {
      const msg = `⚠️ Vrach42Bot завершён с предупреждением: ${result.reason}`;
      await notifier.notify(msg, result.screenshotPath);
      exitCode = 1;
    } else {
      const msg =
        `⏱️ Vrach42Bot: за отведённое окно подходящих талонов по специальности "${config.specialtyQuery}" (горизонт <= ${config.maxDaysAhead} дн.) не появилось.`;
      await notifier.notify(msg, result.screenshotPath);
      exitCode = 1;
    }
  } catch (err) {
    if (err instanceof BlockedGateError) {
      notifier.log(`Остановка: ${err.message}`);
      const shot = await notifier.saveScreenshot(page, `blocked-${err.gateReason}`);
      await notifier.notify(`⚠️ Vrach42Bot остановлен: обнаружена проверка/редирект (${err.gateReason}).`, shot);
    } else {
      notifier.log(`Критическая ошибка: ${err.message}`);
      const shot = await notifier.saveScreenshot(page, 'fatal-error');
      await notifier.notify(`❌ Vrach42Bot ошибка: ${err.message}`, shot);
    }
    exitCode = 1;
  } finally {
    await context.close().catch(() => {});
  }

  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
