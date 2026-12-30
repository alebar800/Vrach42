import fs from 'node:fs';
import path from 'node:path';
import { formatLocalDate } from './slotFilter.js';

function formatTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  );
}

function safeFilenamePart(label) {
  return String(label || 'shot').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
}

function redactToken(text, token) {
  if (!token) return String(text);
  return String(text).split(token).join('[REDACTED]');
}

export function createNotifier({
  logsDir,
  telegram = {},
  fetchImpl = globalThis.fetch,
  silent = false,
  telegramTimeoutMs = 10_000,
} = {}) {
  const resolvedLogsDir = path.resolve(logsDir || 'logs');
  fs.mkdirSync(resolvedLogsDir, { recursive: true });

  function log(message) {
    const now = new Date();
    const line = `[${formatTimestamp(now)}] ${message}`;
    if (!silent) {
      console.log(line);
    }
    try {
      const logFile = path.join(resolvedLogsDir, `run-${formatLocalDate(now)}.log`);
      fs.appendFileSync(logFile, `${line}\n`, 'utf8');
    } catch {
      // Never crash booking flow due to log write issues.
    }
  }

  async function saveScreenshot(page, label = 'screenshot') {
    if (!page) return null;
    const now = new Date();
    const stamp = formatTimestamp(now).replace(/[: ]/g, '-');
    const filePath = path.join(resolvedLogsDir, `${stamp}_${safeFilenamePart(label)}.png`);
    try {
      await page.screenshot({ path: filePath, fullPage: true });
      log(`Скриншот сохранён: ${filePath}`);
      return filePath;
    } catch (err) {
      log(`Не удалось сохранить скриншот (${label}): ${err.message}`);
      return null;
    }
  }

  async function notify(message, screenshotPath = null) {
    const botToken = (telegram?.botToken || '').trim();
    const chatId = String(telegram?.chatId ?? '').trim();
    if (!botToken || !chatId) {
      return { sent: false, reason: 'not_configured' };
    }

    const baseUrl = `https://api.telegram.org/bot${botToken}`;
    const signal = AbortSignal.timeout(telegramTimeoutMs);

    try {
      let response;
      if (screenshotPath && fs.existsSync(screenshotPath)) {
        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('caption', String(message).slice(0, 1024));
        const bytes = fs.readFileSync(screenshotPath);
        form.append('photo', new Blob([bytes], { type: 'image/png' }), path.basename(screenshotPath));
        response = await fetchImpl(`${baseUrl}/sendPhoto`, {
          method: 'POST',
          body: form,
          signal,
        });
      } else {
        response = await fetchImpl(`${baseUrl}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: String(message).slice(0, 4096),
          }),
          signal,
        });
      }

      const bodyText = await response.text().catch(() => '');
      if (!response.ok) {
        const reason = redactToken(`Telegram HTTP ${response.status}: ${bodyText.slice(0, 200)}`, botToken);
        log(`Ошибка отправки в Telegram: ${reason}`);
        return { sent: false, reason };
      }

      try {
        const parsed = JSON.parse(bodyText);
        if (parsed && parsed.ok === false) {
          const reason = redactToken(`Telegram API error: ${parsed.description || 'ok=false'}`, botToken);
          log(`Ошибка отправки в Telegram: ${reason}`);
          return { sent: false, reason };
        }
      } catch {
        // Non-JSON 200 response from custom/mock fetch is treated as ok.
      }

      return { sent: true };
    } catch (err) {
      const reason = redactToken(err?.message || String(err), botToken);
      log(`Ошибка отправки в Telegram: ${reason}`);
      return { sent: false, reason };
    }
  }

  return { log, saveScreenshot, notify };
}
