import { chromium } from 'playwright';
import { formatLocalDate, getAllowedDateSet, parseVisitStart, selectBestSlot } from './slotFilter.js';

export const VRACH42_BASE_URL = 'https://vrach42.ru';
export const VRACH42_URL = `${VRACH42_BASE_URL}/service-free-schedule`;

export class BlockedGateError extends Error {
  constructor(reason) {
    super(`Неожиданная проверка/редирект на странице (${reason}).`);
    this.name = 'BlockedGateError';
    this.gateReason = reason;
  }
}

const CAPTCHA_SELECTORS = [
  'iframe[src*="recaptcha"]',
  'iframe[src*="smartcaptcha"]',
  'iframe[src*="hcaptcha"]',
  'iframe[src*="turnstile"]',
  '.g-recaptcha',
  '.smart-captcha',
  '.h-captcha',
  '[data-sitekey]',
  'img[src*="captcha" i]',
  'input[name*="captcha" i]',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeDateAttr(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // Real vrach42.ru bootstrap-datepicker stores UTC-midnight Unix timestamp in ms (e.g. "1798675200000")
  if (/^\d{12,14}$/.test(s)) {
    const d = new Date(Number(s));
    if (Number.isNaN(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const ru = /^(\d{2})\.(\d{2})\.(\d{4})/.exec(s);
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
  return null;
}

function tokenizeWords(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9]+/i)
    .filter(Boolean);
}

function wordMatchesToken(queryWord, targetToken) {
  if (targetToken === queryWord) return 'exact';
  if (targetToken.includes(queryWord)) return 'substr';
  // Russian stem prefix match (e.g. "хирург" <-> "хирургическая", "стоматолог" <-> "стоматология")
  if (queryWord.length >= 5 && targetToken.length >= 5) {
    const stemLen = Math.min(queryWord.length, targetToken.length, 6);
    if (stemLen >= 5 && targetToken.startsWith(queryWord.slice(0, stemLen))) {
      return 'stem';
    }
  }
  return null;
}

function matchSpecialtyScore(name, query) {
  const n = String(name || '').trim().toLowerCase().replace(/ё/g, 'е');
  const q = String(query || '').trim().toLowerCase().replace(/ё/g, 'е');
  if (!q) return 0;
  if (n === q) return 5;

  const qTokens = tokenizeWords(q);
  const nTokens = tokenizeWords(n);
  if (qTokens.length === 0 || nTokens.length === 0) return 0;

  // Check if every query word matches a token in name in ANY word order
  let allExact = true;
  let allMatched = true;
  for (const qw of qTokens) {
    let bestWordMatch = null;
    for (const nt of nTokens) {
      const m = wordMatchesToken(qw, nt);
      if (m === 'exact') {
        bestWordMatch = 'exact';
        break;
      }
      if (m === 'substr' && bestWordMatch !== 'substr') bestWordMatch = 'substr';
      if (m === 'stem' && !bestWordMatch) bestWordMatch = 'stem';
    }
    if (!bestWordMatch) {
      allMatched = false;
      break;
    }
    if (bestWordMatch !== 'exact') {
      allExact = false;
    }
  }

  if (allMatched && allExact) return 4;
  if (allMatched && qTokens.length > 1) return 3;
  if (allMatched) return 2;
  if (n.includes(q)) return 1;
  return 0;
}

function matchesDoctorQuery(doctorName, doctorQuery) {
  const qTokens = tokenizeWords(doctorQuery);
  if (qTokens.length === 0) return true;
  const hay = String(doctorName || '').toLowerCase().replace(/ё/g, 'е');
  return qTokens.every((w) => hay.includes(w));
}

export async function launchBrowser(userDataDir, { headless = false } = {}) {
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless,
    locale: 'ru-RU',
    viewport: { width: 1280, height: 900 },
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(15000);
  return { context, page };
}

export async function detectUnexpectedGate(page) {
  const url = page.url() || '';
  if (/(?:esia|login)\.gosuslugi\.ru/i.test(url) || /\/esia-auth/i.test(url)) {
    return { blocked: true, reason: 'esia_redirect' };
  }

  for (const sel of CAPTCHA_SELECTORS) {
    const loc = page.locator(sel);
    const count = await loc.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      if (await loc.nth(i).isVisible().catch(() => false)) {
        return { blocked: true, reason: 'captcha' };
      }
    }
  }

  return { blocked: false };
}

export async function openLoginFlow(page, notifier) {
  notifier.log('Открываю страницу входа через Госуслуги (ЕСИА) на vrach42.ru...');
  await page.goto(`${VRACH42_BASE_URL}/esia-auth`, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(async () => {
    await page.goto(VRACH42_BASE_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  });

  notifier.log('Войдите в аккаунт Госуслуг вручную в открытом окне браузера.');
  notifier.log('После возврата на vrach42.ru (или закрытия окна) профиль браузера сохранится (ожидание до 5 минут)...');

  let sawGosuslugi = /gosuslugi\.ru/i.test(page.url());
  const deadline = Date.now() + 5 * 60 * 1000;

  while (Date.now() < deadline) {
    if (page.isClosed()) {
      notifier.log('Окно браузера закрыто пользователем. Профиль сохранён.');
      return;
    }
    const url = page.url();
    if (/gosuslugi\.ru/i.test(url)) {
      sawGosuslugi = true;
    } else if (url.startsWith(VRACH42_BASE_URL) && !url.includes('/esia-auth')) {
      const ready = await page.evaluate(() => document.readyState === 'complete').catch(() => false);
      if (ready) {
        const loginBtnVisible = await page.locator('a.button--auth_login').first().isVisible().catch(() => false);
        const lkVisible = await page
          .locator('a[href*="/lk-"], .button--auth_logout, .user-profile')
          .first()
          .isVisible()
          .catch(() => false);
        if (!loginBtnVisible && (sawGosuslugi || lkVisible)) {
          await sleep(1500);
          notifier.log('Авторизация на vrach42.ru подтверждена! Профиль браузера сохранён.');
          return;
        }
      }
    }
    await sleep(1000);
  }

  notifier.log('Время ожидания входа истекло, но текущее состояние профиля сохранено.');
}

export async function keepAlive(page, notifier) {
  if (page.isClosed()) {
    return { ok: false, reason: 'page_closed' };
  }
  try {
    await page.goto(VRACH42_URL, { waitUntil: 'domcontentloaded', timeout: 25000 });
    const gate = await detectUnexpectedGate(page);
    if (gate.blocked) {
      notifier.log(`Keep-alive обнаружил блокировку/редирект: ${gate.reason}`);
      return { ok: false, reason: gate.reason, blocked: true };
    }
    notifier.log('Keep-alive: страница vrach42.ru активна.');
    return { ok: true };
  } catch (err) {
    notifier.log(`Keep-alive предупреждение: ${err.message}`);
    return { ok: false, reason: err.message };
  }
}

async function safeFill(formLocator, selector, value) {
  if (!value) return;
  const field = formLocator.locator(selector).first();
  if ((await field.count()) === 0) return;
  if (!(await field.isVisible().catch(() => false))) return;
  if (!(await field.isEditable().catch(() => false))) return;

  await field.fill(value);
  await field.dispatchEvent('input').catch(() => {});
  await field.dispatchEvent('change').catch(() => {});
  await field.dispatchEvent('blur').catch(() => {});
}

async function readAndDismissErrorModal(page) {
  const modal = page.locator('#error-modal');
  const visible = await modal.isVisible().catch(() => false);
  if (!visible) return null;

  const text = (await modal.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
  const explicitClose = modal.locator('.modal__close, .js-close-modal, [data-dismiss="modal"]').first();
  if ((await explicitClose.count()) > 0 && (await explicitClose.isVisible().catch(() => false))) {
    await explicitClose.click().catch(() => {});
  } else {
    const anyBtn = modal.locator('button').last();
    if ((await anyBtn.count()) > 0 && (await anyBtn.isVisible().catch(() => false))) {
      await anyBtn.click().catch(() => {});
    } else {
      await page.keyboard.press('Escape').catch(() => {});
    }
  }
  await modal.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
  return text || 'Неизвестная ошибка сайта';
}

export async function fillPatientStep(page, config, notifier) {
  notifier.log(`Открываю ${VRACH42_URL}...`);
  await page.goto(VRACH42_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

  const gate = await detectUnexpectedGate(page);
  if (gate.blocked) {
    throw new BlockedGateError(gate.reason);
  }

  const isAttached = config.mode === 'attached';
  const modeBtnSel = isAttached ? '#largePatientDataFormBtn' : '#smallPatientDataFormBtn';
  const formSel = isAttached ? '#largePatientDataForm' : '#smallPatientDataForm';

  const modeBtn = page.locator(modeBtnSel).first();
  if ((await modeBtn.count()) > 0 && (await modeBtn.isVisible().catch(() => false))) {
    await modeBtn.click();
  }

  const form = page.locator(formSel).first();
  await form.waitFor({ state: 'visible', timeout: 15000 });

  const p = config.patient;
  notifier.log(`Заполняю данные пациента (режим: ${isAttached ? 'По прикреплению' : 'Все медучреждения'})...`);

  await safeFill(form, 'input[name="lastName"]', p.lastName);
  await safeFill(form, 'input[name="firstName"]', p.firstName);
  await safeFill(form, 'input[name="middleName"]', p.middleName);
  await safeFill(form, 'input[name="birthdate"]', p.birthdate);

  if (isAttached && p.gender) {
    const genderLabel = form.locator(p.gender === 'man' ? '.gender-radio--man' : '.gender-radio--woman').first();
    if ((await genderLabel.count()) > 0 && (await genderLabel.isVisible().catch(() => false))) {
      await genderLabel.click();
    }
  }

  if (isAttached) {
    await safeFill(form, 'input[name="snils"]', p.snils);
  }
  await safeFill(form, 'input[name="omsSeries"]', p.omsSeries);
  await safeFill(form, 'input[name="omsNumber"]', p.omsNumber);
  await safeFill(form, 'input[name="phone"]', p.phone);
  await safeFill(form, 'input[name="email"]', p.email);

  const agreement = form.locator('.js-agreement-checkbox').first();
  if ((await agreement.count()) > 0) {
    const checked = await agreement.isChecked().catch(() => false);
    if (!checked) {
      await agreement.check({ force: true });
    }
  }

  const submitBtn = form.locator('.service-form__submit.js-agreement-button').first();
  await submitBtn.waitFor({ state: 'visible', timeout: 5000 });
  if (await submitBtn.isDisabled().catch(() => false)) {
    throw new Error('Кнопка "Далее" осталась неактивной — проверьте формат данных пациента в config.json.');
  }
  await submitBtn.click();

  const clinicsSelector = isAttached
    ? '#attachedLpusOutput .js-choose-lpu'
    : '#lpusOutput .js-choose-lpu';

  await Promise.race([
    page.locator(clinicsSelector).first().waitFor({ state: 'attached', timeout: 20000 }),
    page.locator('#error-modal').waitFor({ state: 'visible', timeout: 20000 }),
  ]).catch(() => {});

  const modalErr = await readAndDismissErrorModal(page);
  if (modalErr) {
    throw new Error(`Ошибка на шаге данных пациента: ${modalErr}`);
  }

  const lpuCount = await page.locator(clinicsSelector).count();
  if (lpuCount === 0) {
    throw new Error('Список медорганизаций не загрузился после отправки данных пациента.');
  }
  notifier.log(`Шаг 1 пройден, найдено медорганизаций: ${lpuCount}.`);
}

function matchesQueryText(haystack, query) {
  const h = haystack.toLowerCase();
  const q = query.toLowerCase();
  if (h.includes(q)) return true;
  const words = q.split(/\s+/).filter(Boolean);
  return words.length > 1 && words.every((w) => h.includes(w));
}

export async function selectClinicStep(page, config, notifier, { waitSpecTimeoutMs = 15000 } = {}) {
  const isAttached = config.mode === 'attached';
  const containerSel = isAttached ? '#attachedLpusOutput' : '#lpusOutput';
  const query = (config.clinicQuery || '').trim();

  const clinicButtons = page.locator(`${containerSel} .js-choose-lpu`);
  const entries = await clinicButtons.evaluateAll((nodes) =>
    nodes.map((btn, index) => {
      const group = btn.closest('.districts-list-item');
      const groupTitle = group?.querySelector('.districts-list-item-header__title')?.textContent || '';
      const cardTitle = btn.closest('.service-mo-1')?.querySelector('.service-mo-1__title')?.textContent || '';
      const name = (btn.getAttribute('data-lpu-name') || cardTitle || btn.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      const address = (btn.getAttribute('data-lpu-address') || '').replace(/\s+/g, ' ').trim();
      return {
        index,
        name,
        address,
        groupTitle: groupTitle.replace(/\s+/g, ' ').trim(),
      };
    })
  );

  if (entries.length === 0) {
    throw new Error('Не найдено ни одной медорганизации для выбора.');
  }

  let chosen = null;
  if (!query) {
    chosen = entries[0];
  } else {
    // Priority 1: match clinic name or address; Priority 2: match accordion category title
    chosen =
      entries.find((e) => matchesQueryText(`${e.name} ${e.address}`, query)) ||
      entries.find((e) => e.groupTitle && matchesQueryText(e.groupTitle, query)) ||
      null;
  }

  if (!chosen) {
    const preview = entries
      .slice(0, 12)
      .map((e) => (e.groupTitle ? `[${e.groupTitle}] ${e.name}` : e.name))
      .join('; ');
    const more = entries.length > 12 ? ` ... (всего ${entries.length})` : '';
    throw new Error(
      `Медорганизация по запросу "${config.clinicQuery}" не найдена. Доступные: ${preview}${more}`
    );
  }

  const label = chosen.groupTitle ? `${chosen.name} (${chosen.groupTitle})` : chosen.name;
  notifier.log(`Выбираю медорганизацию: ${label}`);

  const chosenBtn = clinicButtons.nth(chosen.index);
  if (!(await chosenBtn.isVisible().catch(() => false))) {
    const parentGroup = chosenBtn.locator(
      'xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " districts-list-item ")][1]'
    );
    if ((await parentGroup.count()) > 0) {
      const toggler = parentGroup.locator('.district__toggler').first();
      if ((await toggler.count()) > 0) {
        await toggler.scrollIntoViewIfNeeded().catch(() => {});
        await toggler.click({ timeout: 5000 });
      }
    }
    await chosenBtn.waitFor({ state: 'visible', timeout: 5000 });
  }

  await chosenBtn.scrollIntoViewIfNeeded().catch(() => {});
  await chosenBtn.click({ timeout: 5000 });

  await Promise.race([
    page.locator('#specialitiesOutput .service-speciality').first().waitFor({ state: 'visible', timeout: waitSpecTimeoutMs }),
    page.locator('#error-modal').waitFor({ state: 'visible', timeout: waitSpecTimeoutMs }),
  ]).catch(() => {});

  const modalErr = await readAndDismissErrorModal(page);
  if (modalErr) {
    throw new Error(`Ошибка при выборе медорганизации: ${modalErr}`);
  }

  return chosen.name;
}

async function clickSpecialty(page, specialtyQuery, notifier = null, logAvailable = false) {
  const items = page.locator('#specialitiesOutput .service-speciality');
  const entries = await items.evaluateAll((nodes) =>
    nodes.map((item, index) => {
      const attrName = item.getAttribute('data-speciality-name') || '';
      const titleText = item.querySelector('.service-speciality__title')?.textContent || '';
      const text = item.textContent || '';
      const btn = item.querySelector('.service-speciality__button');
      const disabled = Boolean(btn && btn.disabled);
      const displayName = (attrName || titleText || text).replace(/\s+/g, ' ').trim();
      return { index, attrName, titleText, text, displayName, disabled };
    })
  );

  let best = null;
  let bestScore = 0;

  for (const e of entries) {
    const score = Math.max(
      matchSpecialtyScore(e.attrName, specialtyQuery),
      matchSpecialtyScore(e.titleText, specialtyQuery),
      matchSpecialtyScore(e.text, specialtyQuery)
    );
    if (score > bestScore) {
      bestScore = score;
      best = e;
    }
  }

  if (!best) {
    if (logAvailable && notifier && entries.length > 0) {
      const names = entries.slice(0, 12).map((e) => e.displayName).join(', ');
      notifier.log(`Доступные специальности в этой клинике: ${names}`);
    }
    return null;
  }

  if (best.disabled) {
    return null;
  }

  const target = items.nth(best.index);
  const btn = target.locator('.service-speciality__button').first();
  if ((await btn.count()) > 0) {
    await btn.scrollIntoViewIfNeeded().catch(() => {});
    await btn.click({ timeout: 4000 });
  } else {
    await target.click({ timeout: 4000 });
  }
  return best.displayName;
}

async function readVisibleSlotsInDoctor(doctorCard, doctorMeta) {
  const slotEls = doctorCard.locator('.js-slot');
  const count = await slotEls.count();
  const slots = [];
  for (let i = 0; i < count; i++) {
    const el = slotEls.nth(i);
    if (!(await el.isVisible().catch(() => false))) continue;
    const ticketId = (await el.getAttribute('data-ticket-id')) || '';
    const visitStart = (await el.getAttribute('data-visit-start')) || '';
    const room = (await el.getAttribute('data-room')) || '';
    const address = (await el.getAttribute('data-ticket-address')) || '';
    if (ticketId && visitStart) {
      slots.push({
        ticketId,
        visitStart,
        room,
        address,
        doctorId: doctorMeta.doctorId,
        doctorName: doctorMeta.doctorName,
      });
    }
  }
  return slots;
}

export async function extractDoctorSlotsFromDom(page, doctorCard, config, now, apiSlotsCache = null) {
  const doctorId = (await doctorCard.getAttribute('data-doctor-id')) || '';
  const doctorName = ((await doctorCard.getAttribute('data-doctor-name')) || '').trim();
  const doctorMeta = { doctorId, doctorName };

  const drop = doctorCard.locator('.service-doctor-drop').first();
  const isAlreadyOpen = await drop.isVisible().catch(() => false);
  if (!isAlreadyOpen) {
    if (apiSlotsCache && doctorId) {
      apiSlotsCache.delete(doctorId);
    }
    const toggler = doctorCard.locator('.js-doctor-toggler').first();
    if ((await toggler.count()) > 0) {
      await toggler.click();
    }
    await Promise.race([
      doctorCard.locator('.datepicker-slot').first().waitFor({ state: 'visible', timeout: 2500 }),
      doctorCard.locator('.js-slot').first().waitFor({ state: 'visible', timeout: 2500 }),
      page.locator('#error-modal').waitFor({ state: 'visible', timeout: 2500 }),
    ]).catch(() => {});

    // If opening this doctor showed an error modal (e.g. "Нет свободных талонов"), close it and move on.
    const modalErr = await readAndDismissErrorModal(page);
    if (modalErr) {
      return [];
    }
  }

  const allowedDates = getAllowedDateSet(now, config.maxDaysAhead);
  const allowedMonths = new Set(Array.from(allowedDates).map((d) => d.slice(0, 7)));
  const collected = new Map();

  // Merge API-intercepted slots if available (fastest, avoids missing slow datepicker renders)
  const cachedApi = apiSlotsCache && doctorId ? apiSlotsCache.get(doctorId) : null;
  if (Array.isArray(cachedApi)) {
    for (const raw of cachedApi) {
      const ticketId = String(raw.id ?? raw.ticketId ?? raw.appointmentId ?? '');
      const visitStart = String(raw.visitStart ?? '');
      if (ticketId && visitStart) {
        collected.set(ticketId, {
          ticketId,
          visitStart,
          room: String(raw.room ?? ''),
          address: String(raw.address ?? ''),
          doctorId,
          doctorName,
        });
      }
    }
  }

  async function scanVisibleDatepickerSlots() {
    const dpSlots = doctorCard.locator('.datepicker-slot');
    const dpCount = await dpSlots.count();
    const seenMonths = new Set();

    for (let i = 0; i < dpCount; i++) {
      const dpBtn = dpSlots.nth(i);
      const rawDate = await dpBtn.getAttribute('data-date');
      const normDate = normalizeDateAttr(rawDate);
      if (normDate) seenMonths.add(normDate.slice(0, 7));
      if (normDate && !allowedDates.has(normDate)) continue;

      if (await dpBtn.isVisible().catch(() => false)) {
        await dpBtn.click().catch(() => {});
        await doctorCard.locator('.js-slot').first().waitFor({ state: 'visible', timeout: 400 }).catch(() => {});
        const daySlots = await readVisibleSlotsInDoctor(doctorCard, doctorMeta);
        for (const s of daySlots) {
          collected.set(s.ticketId, s);
        }
      }
    }
    return { dpCount, seenMonths };
  }

  const firstPass = await scanVisibleDatepickerSlots();
  if (firstPass.dpCount > 0) {
    // Handle month boundary (e.g. Dec 31 -> Jan 1): if another allowed month exists, advance calendar once.
    const needsNextMonth = Array.from(allowedMonths).some((m) => !firstPass.seenMonths.has(m));
    if (needsNextMonth) {
      const nextMonthBtn = doctorCard.locator('.js-next-month').first();
      if ((await nextMonthBtn.count()) > 0 && (await nextMonthBtn.isVisible().catch(() => false))) {
        await nextMonthBtn.click().catch(() => {});
        await sleep(150);
        await scanVisibleDatepickerSlots();
      }
    }
  } else {
    const directSlots = await readVisibleSlotsInDoctor(doctorCard, doctorMeta);
    for (const s of directSlots) {
      collected.set(s.ticketId, s);
    }
  }

  return Array.from(collected.values());
}

async function findSlotElementByTicketId(doctorCard, ticketId) {
  const slots = doctorCard.locator('.js-slot');
  const count = await slots.count();
  for (let i = 0; i < count; i++) {
    const el = slots.nth(i);
    if ((await el.getAttribute('data-ticket-id')) === ticketId) {
      return el;
    }
  }
  return null;
}

async function clickDatepickerDay(doctorCard, targetDateStr) {
  async function tryVisibleMonth() {
    const dpSlots = doctorCard.locator('.datepicker-slot');
    const dpCount = await dpSlots.count();
    for (let i = 0; i < dpCount; i++) {
      const dpBtn = dpSlots.nth(i);
      const normDate = normalizeDateAttr(await dpBtn.getAttribute('data-date'));
      if (normDate === targetDateStr) {
        await dpBtn.click().catch(() => {});
        await doctorCard.locator('.js-slot').first().waitFor({ state: 'visible', timeout: 600 }).catch(() => {});
        return true;
      }
    }
    return false;
  }

  if (await tryVisibleMonth()) return true;

  // Try navigating prev/next month in case calendar is showing another month
  for (const navSel of ['.js-prev-month', '.js-next-month', '.js-next-month']) {
    const navBtn = doctorCard.locator(navSel).first();
    if ((await navBtn.count()) > 0 && (await navBtn.isVisible().catch(() => false))) {
      await navBtn.click().catch(() => {});
      await sleep(150);
      if (await tryVisibleMonth()) return true;
    }
  }
  return false;
}

async function clickSlotAndSignUp(page, doctorCard, bestSlot, config, notifier) {
  const parsed = parseVisitStart(bestSlot.visitStart);
  const targetDateStr = parsed ? parsed.dateStr : bestSlot.dateStr;

  await clickDatepickerDay(doctorCard, targetDateStr);

  const slotBtn = await findSlotElementByTicketId(doctorCard, bestSlot.ticketId);
  if (!slotBtn || !(await slotBtn.isVisible().catch(() => false))) {
    return { status: 'retry', reason: `Слот ${bestSlot.ticketId} исчез до клика` };
  }
  await slotBtn.click({ timeout: 3000 });

  if (config.dryRun) {
    await slotBtn
      .evaluate((el) => {
        el.style.outline = '4px solid #ff2d55';
        el.style.boxShadow = '0 0 12px #ff2d55';
      })
      .catch(() => {});
    const shot = await notifier.saveScreenshot(page, 'dry-run-slot');
    notifier.log(
      `[DRY-RUN] Найден подходящий слот: ${bestSlot.doctorName} | ${bestSlot.dateStr} ${bestSlot.timeStr} (ticketId=${bestSlot.ticketId}). Запись НЕ отправлена.`
    );
    return { status: 'dry_run', slot: bestSlot, screenshotPath: shot };
  }

  let signUpBtn = doctorCard.locator('.service-doctor__sign-up').first();
  if ((await signUpBtn.count()) === 0) {
    signUpBtn = page.locator('#setAppointmentButton').first();
  }
  await signUpBtn.waitFor({ state: 'visible', timeout: 3000 });
  if (await signUpBtn.isDisabled().catch(() => false)) {
    return { status: 'retry', reason: 'Кнопка "Записаться" не активировалась' };
  }

  notifier.log(`Отправляю запись: ${bestSlot.doctorName} | ${bestSlot.dateStr} ${bestSlot.timeStr}...`);
  await signUpBtn.click({ timeout: 3000 });

  const outcome = await Promise.race([
    page
      .locator('.js-appointment-info-output')
      .first()
      .waitFor({ state: 'visible', timeout: 12000 })
      .then(() => 'confirmed'),
    page
      .locator('#error-modal')
      .waitFor({ state: 'visible', timeout: 12000 })
      .then(() => 'error_modal'),
  ]).catch(() => 'unknown');

  if (outcome === 'confirmed') {
    const shot = await notifier.saveScreenshot(page, 'booked-ticket');
    notifier.log(`УСПЕХ! Запись подтверждена: ${bestSlot.doctorName} | ${bestSlot.dateStr} ${bestSlot.timeStr}`);
    return { status: 'booked', slot: bestSlot, screenshotPath: shot };
  }

  if (outcome === 'error_modal') {
    const errText = await readAndDismissErrorModal(page);
    notifier.log(`Слот не удалось забрать (${errText}), продолжаю охоту...`);
    return { status: 'retry', reason: errText };
  }

  const gate = await detectUnexpectedGate(page);
  if (gate.blocked) {
    const shot = await notifier.saveScreenshot(page, `blocked-${gate.reason}`);
    return { status: 'blocked', reason: gate.reason, screenshotPath: shot };
  }

  // Final check to avoid accidental double-booking if confirmation arrived right at timeout
  if (await page.locator('.js-appointment-info-output').first().isVisible().catch(() => false)) {
    const shot = await notifier.saveScreenshot(page, 'booked-ticket');
    return { status: 'booked', slot: bestSlot, screenshotPath: shot };
  }

  const shot = await notifier.saveScreenshot(page, 'uncertain-submit');
  return {
    status: 'error',
    reason: 'Отправили запись, но сервер не ответил за 12 сек. Проверьте статус на сайте, чтобы избежать дубля.',
    screenshotPath: shot,
  };
}

async function returnToStep(page, stepNumber) {
  const explicitBtn = page.locator(`.js-service-edits .service-edit__button[data-step="${stepNumber}"]`).first();
  if ((await explicitBtn.count()) > 0 && (await explicitBtn.isVisible().catch(() => false))) {
    await explicitBtn.click().catch(() => {});
    return true;
  }

  const editButtons = page.locator('.js-service-edits .service-edit__button');
  const count = await editButtons.count();
  if (stepNumber === 2 && count >= 1) {
    const firstBtn = editButtons.first();
    if (await firstBtn.isVisible().catch(() => false)) {
      await firstBtn.click().catch(() => {});
      return true;
    }
  }
  if (stepNumber === 3 && count >= 1) {
    const lastBtn = editButtons.last();
    if (await lastBtn.isVisible().catch(() => false)) {
      await lastBtn.click().catch(() => {});
      return true;
    }
  }

  const prevBtn = page.locator('.service-prev').first();
  if ((await prevBtn.count()) > 0 && (await prevBtn.isVisible().catch(() => false))) {
    await prevBtn.click().catch(() => {});
    return true;
  }
  return false;
}

export async function huntAndBook(page, config, notifier, { huntEndAt, nowFn = () => new Date() }) {
  const failedTicketIds = new Set();
  const apiSlotsCache = new Map();
  let attempt = 0;

  // Intercept doctor appointments API responses to grab slots without waiting on slow DOM ticks.
  const onResponse = async (response) => {
    try {
      const url = response.url();
      const match = /\/doctor\/([^/]+)\/appointments(?:\?|$)/i.exec(url);
      if (!match || response.status() !== 200) return;
      const doctorId = decodeURIComponent(match[1]);
      const data = await response.json().catch(() => null);
      if (data && Array.isArray(data.result)) {
        apiSlotsCache.set(doctorId, data.result);
      }
    } catch {
      // Best-effort listener only.
    }
  };
  page.on('response', onResponse);

  const timeSummary = config.timeWindows
    ? config.timeWindows
    : config.timeFrom || config.timeTo
      ? `${config.timeFrom || '00:00'}-${config.timeTo || '23:59'}`
      : 'любое';
  const doctorSummary = config.doctorQuery ? `врач="${config.doctorQuery}"` : 'любой врач';

  notifier.log(
    `Начинаю охоту за талоном: специальность "${config.specialtyQuery}", ${doctorSummary}, время=${timeSummary}, горизонт <= ${config.maxDaysAhead} дн., dryRun=${config.dryRun}`
  );

  try {
    while (nowFn().getTime() < huntEndAt.getTime()) {
      if (page.isClosed()) {
        return { status: 'error', reason: 'Окно браузера было закрыто.' };
      }
      attempt++;

      const gate = await detectUnexpectedGate(page);
      if (gate.blocked) {
        const shot = await notifier.saveScreenshot(page, `blocked-${gate.reason}`);
        notifier.log(`Остановка: обнаружена проверка/редирект (${gate.reason}).`);
        return { status: 'blocked', reason: gate.reason, screenshotPath: shot };
      }

      // Dismiss any stray error modal before interacting.
      await readAndDismissErrorModal(page);

      // Step 2 recovery: if clinic list is active, select clinic to load fresh specialties.
      const clinicSelector = config.mode === 'attached' ? '#attachedLpusOutput .js-choose-lpu' : '#lpusOutput .js-choose-lpu';
      const clinicsVisible = await page.locator(clinicSelector).first().isVisible().catch(() => false);
      if (clinicsVisible) {
        try {
          await selectClinicStep(page, config, notifier, { waitSpecTimeoutMs: 5000 });
        } catch (err) {
          notifier.log(`Попытка #${attempt}: не удалось обновить клинику (${err.message}), повторяю...`);
          await sleep(config.pollIntervalMs);
          continue;
        }
      }

      // Step 3: Select target specialty (or reload via clinic if missing before 08:00).
      const specVisible = await page.locator('#specialitiesOutput .service-speciality').first().isVisible().catch(() => false);
      if (specVisible) {
        const matchedSpec = await clickSpecialty(page, config.specialtyQuery, notifier, attempt === 1);
        if (!matchedSpec) {
          if (attempt === 1 || attempt % 10 === 0) {
            notifier.log(`Попытка #${attempt}: специальность "${config.specialtyQuery}" пока не отображается, обновляю клинику...`);
          }
          const wentBack = await returnToStep(page, 2);
          if (!wentBack) {
            await sleep(config.pollIntervalMs);
          } else {
            await page.locator(clinicSelector).first().waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
          }
          await sleep(config.pollIntervalMs);
          continue;
        }
        await page.locator('#doctorsOutput .js-doctor').first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
      }

      // Step 4: Inspect doctors and try ALL matching slots per doctor before moving on.
      const doctorCards = page.locator('#doctorsOutput .js-doctor');
      const docCount = await doctorCards.count();

      if (docCount > 0) {
        for (let i = 0; i < docCount; i++) {
          if (nowFn().getTime() >= huntEndAt.getTime()) break;

          const card = doctorCards.nth(i);
          const docName = ((await card.getAttribute('data-doctor-name').catch(() => '')) || '').trim();
          if (config.doctorQuery && !matchesDoctorQuery(docName, config.doctorQuery)) {
            continue;
          }

          try {
            const now = nowFn();
            const rawSlots = await extractDoctorSlotsFromDom(page, card, config, now, apiSlotsCache);

            if (attempt === 1) {
              const sortedAll = rawSlots
                .map((s) => ({ ...s, p: parseVisitStart(s.visitStart) }))
                .filter((s) => s.p)
                .sort((a, b) => a.p.date.getTime() - b.p.date.getTime());
              const earliest = sortedAll[0] ? `${sortedAll[0].p.dateStr} ${sortedAll[0].p.timeStr}` : 'нет';
              notifier.log(
                `Врач "${docName}": всего слотов ${rawSlots.length} (ближайший: ${earliest}).`
              );
            }

            // Try remaining valid slots on THIS doctor before moving to the next doctor.
            while (nowFn().getTime() < huntEndAt.getTime()) {
              const availableSlots = rawSlots.filter((s) => !failedTicketIds.has(s.ticketId));
              const best = selectBestSlot(availableSlots, config, nowFn());
              if (!best) break;

              const result = await clickSlotAndSignUp(page, card, best, config, notifier);
              if (
                result.status === 'booked' ||
                result.status === 'dry_run' ||
                result.status === 'blocked' ||
                result.status === 'error'
              ) {
                return result;
              }
              failedTicketIds.add(best.ticketId);
            }
          } catch (err) {
            notifier.log(`Предупреждение при проверке врача "${docName}": ${err.message}`);
            await readAndDismissErrorModal(page);
          }
        }
      }

      if (attempt === 1 || attempt % 10 === 0) {
        const todayStr = formatLocalDate(nowFn());
        notifier.log(`Попытка #${attempt} (${todayStr}): подходящих талонов пока нет, обновляю...`);
      }

      const returned = await returnToStep(page, 3);
      if (!returned && !specVisible && docCount === 0) {
        // Fallback: if neither Step 2, 3, nor 4 is visible, re-enter Step 1->2 cleanly.
        try {
          await fillPatientStep(page, config, notifier);
          await selectClinicStep(page, config, notifier, { waitSpecTimeoutMs: 5000 });
        } catch (err) {
          if (err instanceof BlockedGateError) {
            const shot = await notifier.saveScreenshot(page, `blocked-${err.gateReason}`);
            return { status: 'blocked', reason: err.gateReason, screenshotPath: shot };
          }
          notifier.log(`Попытка #${attempt}: ошибка переинициализации (${err.message})`);
        }
      }
      await sleep(config.pollIntervalMs);
    }

    const shot = await notifier.saveScreenshot(page, 'hunt-timeout');
    notifier.log('Окно охоты завершилось, подходящий талон не найден.');
    return { status: 'timeout', screenshotPath: shot };
  } finally {
    page.off('response', onResponse);
  }
}
