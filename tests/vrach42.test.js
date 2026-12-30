import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createNotifier } from '../src/notify.js';
import {
  detectUnexpectedGate,
  fillPatientStep,
  selectClinicStep,
  huntAndBook,
} from '../src/vrach42.js';

function buildMockVrach42Html({ stealFirstDoctor = false } = {}) {
  return `<!DOCTYPE html>
<html lang="ru">
<head><meta charset="UTF-8"><title>Запись к врачу</title></head>
<body>
  <div class="js-service-edits">
    <button type="button" class="service-edit__button" data-step="2">Изменить медучреждение</button>
    <button type="button" class="service-edit__button" data-step="3">Изменить специальность</button>
  </div>

  <div class="service-tabs">
    <!-- Step 1 -->
    <div id="step1" class="service-tabs__item service-tabs__item--1 is-active">
      <button type="button" id="largePatientDataFormBtn">По прикреплению</button>
      <button type="button" id="smallPatientDataFormBtn">Все медучреждения</button>

      <form id="largePatientDataForm">
        <input name="lastName" />
        <input name="firstName" />
        <input name="middleName" />
        <input name="birthdate" />
        <label class="gender-radio--man"><input type="radio" name="gender" value="1" /> М</label>
        <label class="gender-radio--woman"><input type="radio" name="gender" value="2" /> Ж</label>
        <input name="snils" />
        <input name="omsSeries" />
        <input name="omsNumber" />
        <input name="phone" />
        <input name="email" />
        <input type="checkbox" name="agreement" class="js-agreement-checkbox" />
        <button type="submit" class="service-form__submit js-agreement-button" disabled>Далее</button>
      </form>
    </div>

    <!-- Step 2 -->
    <div id="step2" class="service-tabs__item" style="display:none">
      <div id="attachedLpusOutput"></div>
    </div>

    <!-- Step 3 -->
    <div id="step3" class="service-tabs__item" style="display:none">
      <div id="specialitiesOutput"></div>
    </div>

    <!-- Step 4 -->
    <div id="step4" class="service-tabs__item" style="display:none">
      <div id="doctorsOutput"></div>
    </div>

    <!-- Step 6 -->
    <div id="step6" class="service-tabs__item" style="display:none">
      <div class="js-appointment-info-output"></div>
    </div>
  </div>

  <div id="error-modal" style="display:none">
    <div class="modal__text"></div>
    <button type="button" class="modal__close">Закрыть</button>
  </div>

  <script>
    const stealFirstDoctor = ${JSON.stringify(stealFirstDoctor)};
    let submittedTicketId = null;

    function showStep(n) {
      document.querySelectorAll('.service-tabs__item').forEach((el) => {
        el.style.display = 'none';
        el.classList.remove('is-active');
      });
      const target = document.getElementById('step' + n);
      if (target) {
        target.style.display = 'block';
        target.classList.add('is-active');
      }
    }

    const largeForm = document.getElementById('largePatientDataForm');
    const agreeCb = largeForm.querySelector('.js-agreement-checkbox');
    const nextBtn = largeForm.querySelector('.js-agreement-button');
    agreeCb.addEventListener('change', () => {
      nextBtn.disabled = !agreeCb.checked;
    });

    largeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      document.getElementById('attachedLpusOutput').innerHTML = \`
        <button type="button" class="js-choose-lpu" data-lpu-id="101" data-lpu-name="ГАУЗ Поликлиника №5">ГАУЗ Поликлиника №5</button>
      \`;
      document.querySelector('.js-choose-lpu').addEventListener('click', () => {
        renderSpecialities();
        showStep(3);
      });
      showStep(2);
    });

    function renderSpecialities() {
      document.getElementById('specialitiesOutput').innerHTML = \`
        <div class="service-speciality" data-speciality-id="1" data-speciality-name="Терапевт">
          <button type="button" class="service-speciality__button">Терапевт</button>
        </div>
        <div class="service-speciality" data-speciality-id="2" data-speciality-name="Хирург">
          <button type="button" class="service-speciality__button">Хирург</button>
        </div>
      \`;
      document.querySelectorAll('.service-speciality__button').forEach((btn) => {
        btn.addEventListener('click', () => {
          renderDoctors();
          showStep(4);
        });
      });
    }

    function renderDoctors() {
      const doctorsData = [
        {
          id: 'doc-1',
          name: 'Иванова Мария Петровна',
          dates: {
            '2026-12-30': [],
            '2026-12-31': [
              { ticketId: 'T-100', visitStart: '2026-12-31T09:00:00', room: '204' },
            ],
          },
        },
        {
          id: 'doc-2',
          name: 'Петров Олег Иванович',
          dates: {
            '2026-12-31': [
              { ticketId: 'T-200', visitStart: '2026-12-31T10:30:00', room: '305' },
            ],
          },
        },
      ];

      const container = document.getElementById('doctorsOutput');
      container.innerHTML = doctorsData.map((doc) => \`
        <div class="js-doctor service-doctor" data-doctor-id="\${doc.id}" data-doctor-name="\${doc.name}">
          <button type="button" class="js-doctor-toggler">\${doc.name}</button>
          <div class="service-doctor-drop" style="display:none">
            <div class="date-picker"></div>
            <div class="js-slots"></div>
            <button type="button" class="service-doctor__sign-up" disabled>Записаться</button>
          </div>
        </div>
      \`).join('');

      doctorsData.forEach((doc) => {
        const card = container.querySelector(\`[data-doctor-id="\${doc.id}"]\`);
        const toggler = card.querySelector('.js-doctor-toggler');
        const drop = card.querySelector('.service-doctor-drop');
        const dp = card.querySelector('.date-picker');
        const slotsEl = card.querySelector('.js-slots');
        const signUpBtn = card.querySelector('.service-doctor__sign-up');
        let selectedTicket = null;

        function renderSlotsForDate(dateKey) {
          const list = doc.dates[dateKey] || [];
          slotsEl.innerHTML = list.map((s) => \`
            <button type="button" class="js-slot" data-ticket-id="\${s.ticketId}" data-visit-start="\${s.visitStart}" data-room="\${s.room}">
              \${s.visitStart.slice(11, 16)}
            </button>
          \`).join('');
          slotsEl.querySelectorAll('.js-slot').forEach((sb) => {
            sb.addEventListener('click', () => {
              selectedTicket = sb.dataset.ticketId;
              signUpBtn.disabled = false;
            });
          });
        }

        toggler.addEventListener('click', () => {
          drop.style.display = 'block';
          const dateKeys = Object.keys(doc.dates);
          dp.innerHTML = dateKeys.map((dk) => \`
            <button type="button" class="datepicker-slot" data-date="\${dk}">\${dk}</button>
          \`).join('');
          dp.querySelectorAll('.datepicker-slot').forEach((db) => {
            db.addEventListener('click', () => renderSlotsForDate(db.dataset.date));
          });
          if (dateKeys.length > 0) renderSlotsForDate(dateKeys[0]);
        });

        signUpBtn.addEventListener('click', () => {
          if (stealFirstDoctor && doc.id === 'doc-1') {
            doc.dates['2026-12-31'] = [];
            const modal = document.getElementById('error-modal');
            modal.querySelector('.modal__text').textContent = 'Талон уже занят другим пациентом';
            modal.style.display = 'block';
            return;
          }
          submittedTicketId = selectedTicket;
          window.__bookedTicket = { doctorName: doc.name, ticketId: selectedTicket };
          document.querySelector('.js-appointment-info-output').textContent =
            'Вы успешно записаны к ' + doc.name + ' (талон ' + selectedTicket + ')';
          showStep(6);
        });
      });
    }

    document.querySelector('#error-modal .modal__close').addEventListener('click', () => {
      document.getElementById('error-modal').style.display = 'none';
    });

    document.querySelector('[data-step="3"]').addEventListener('click', () => {
      renderSpecialities();
      showStep(3);
    });
  </script>
</body>
</html>`;
}

const sampleConfig = (overrides = {}) => ({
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
  pollIntervalMs: 150,
  dryRun: true,
  ...overrides,
});

test('detectUnexpectedGate detects ESIA redirect and CAPTCHA widgets', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<html><body><form id="largePatientDataForm"></form></body></html>');
    assert.deepEqual(await detectUnexpectedGate(page), { blocked: false });

    await page.setContent('<html><body><iframe src="https://smartcaptcha.yandexcloud.net/checkbox"></iframe></body></html>');
    const capRes = await detectUnexpectedGate(page);
    assert.equal(capRes.blocked, true);
    assert.equal(capRes.reason, 'captcha');

    // Simulate ESIA URL via route interception
    await page.route('https://esia.gosuslugi.ru/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>ESIA</body></html>' })
    );
    await page.goto('https://esia.gosuslugi.ru/login');
    const esiaRes = await detectUnexpectedGate(page);
    assert.equal(esiaRes.blocked, true);
    assert.equal(esiaRes.reason, 'esia_redirect');
  } finally {
    await browser.close();
  }
});

test('full flow in dryRun selects tomorrow slot without submitting booking', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-dry-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://vrach42.ru/service-free-schedule', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: buildMockVrach42Html() })
    );
    const notifier = createNotifier({ logsDir, silent: true });
    const cfg = sampleConfig({ dryRun: true });

    await fillPatientStep(page, cfg, notifier);
    const clinic = await selectClinicStep(page, cfg, notifier);
    assert.match(clinic, /Поликлиника №5/);

    const fixedNow = () => new Date(2026, 11, 30, 8, 0, 5);
    const res = await huntAndBook(page, cfg, notifier, {
      huntEndAt: new Date(2026, 11, 30, 8, 5, 0),
      nowFn: fixedNow,
    });

    assert.equal(res.status, 'dry_run');
    assert.equal(res.slot.ticketId, 'T-100');
    assert.ok(res.screenshotPath && fs.existsSync(res.screenshotPath));
    assert.equal(await page.evaluate(() => window.__bookedTicket ?? null), null);
  } finally {
    await browser.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('full flow in live mode recovers when first doctor slot is stolen mid-click and books second doctor', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-live-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('https://vrach42.ru/service-free-schedule', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: buildMockVrach42Html({ stealFirstDoctor: true }),
      })
    );
    const notifier = createNotifier({ logsDir, silent: true });
    const cfg = sampleConfig({ dryRun: false });

    await fillPatientStep(page, cfg, notifier);
    await selectClinicStep(page, cfg, notifier);

    const fixedNow = () => new Date(2026, 11, 30, 8, 0, 5);
    const res = await huntAndBook(page, cfg, notifier, {
      huntEndAt: new Date(2026, 11, 30, 8, 5, 0),
      nowFn: fixedNow,
    });

    assert.equal(res.status, 'booked');
    assert.equal(res.slot.ticketId, 'T-200');
    assert.equal(await page.evaluate(() => window.__bookedTicket?.ticketId), 'T-200');
    assert.ok(res.screenshotPath && fs.existsSync(res.screenshotPath));
  } finally {
    await browser.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('detectUnexpectedGate ignores hidden captcha placeholders and detects login.gosuslugi.ru', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<html><body><div class="g-recaptcha" style="display:none"></div></body></html>');
    assert.deepEqual(await detectUnexpectedGate(page), { blocked: false });

    await page.route('https://login.gosuslugi.ru/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Login</body></html>' })
    );
    await page.goto('https://login.gosuslugi.ru/');
    assert.deepEqual(await detectUnexpectedGate(page), { blocked: true, reason: 'esia_redirect' });
  } finally {
    await browser.close();
  }
});

test('huntAndBook refreshes clinic when specialty is missing before 08:00 and books once it appears', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-delayed-spec-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const delayedHtml = `<!DOCTYPE html>
<html lang="ru"><body>
  <div class="js-service-edits">
    <button type="button" class="service-edit__button" data-step="2">Изменить медучреждение</button>
  </div>
  <div id="step2" class="service-tabs__item" style="display:none">
    <div id="attachedLpusOutput">
      <button type="button" class="js-choose-lpu" data-lpu-id="101" data-lpu-name="ГАУЗ Поликлиника №5">ГАУЗ Поликлиника №5</button>
    </div>
  </div>
  <div id="step3" class="service-tabs__item">
    <div id="specialitiesOutput">
      <div class="service-speciality" data-speciality-name="Физиотерапевт">
        <button type="button" class="service-speciality__button">Физиотерапевт</button>
      </div>
    </div>
  </div>
  <div id="step4" class="service-tabs__item" style="display:none">
    <div id="doctorsOutput"></div>
  </div>
  <div id="step6" class="service-tabs__item" style="display:none">
    <div class="js-appointment-info-output"></div>
  </div>
  <script>
    let clinicClicks = 0;
    function show(id) {
      ['step2','step3','step4','step6'].forEach(s => document.getElementById(s).style.display = s === id ? 'block' : 'none');
    }
    document.querySelector('[data-step="2"]').addEventListener('click', () => show('step2'));
    document.querySelector('.js-choose-lpu').addEventListener('click', () => {
      clinicClicks++;
      const out = document.getElementById('specialitiesOutput');
      if (clinicClicks >= 1) {
        out.innerHTML = \`
          <div class="service-speciality" data-speciality-name="Физиотерапевт">
            <button type="button" class="service-speciality__button">Физиотерапевт</button>
          </div>
          <div class="service-speciality" data-speciality-name="Терапевт">
            <button type="button" class="service-speciality__button">Терапевт</button>
          </div>\`;
        out.querySelectorAll('.service-speciality__button').forEach((btn) => {
          btn.addEventListener('click', () => {
            const specName = btn.textContent.trim();
            document.getElementById('doctorsOutput').innerHTML = specName === 'Терапевт' ? \`
              <div class="js-doctor service-doctor" data-doctor-id="d9" data-doctor-name="Сидорова Т.А.">
                <button type="button" class="js-doctor-toggler">Сидорова Т.А.</button>
                <div class="service-doctor-drop" style="display:none">
                  <div class="js-slots">
                    <button type="button" class="js-slot" data-ticket-id="T-999" data-visit-start="2026-12-30T11:00:00">11:00</button>
                  </div>
                  <button type="button" class="service-doctor__sign-up">Записаться</button>
                </div>
              </div>\` : '';
            const card = document.querySelector('.js-doctor');
            if (card) {
              card.querySelector('.js-doctor-toggler').addEventListener('click', () => {
                card.querySelector('.service-doctor-drop').style.display = 'block';
              });
              card.querySelector('.service-doctor__sign-up').addEventListener('click', () => {
                document.querySelector('.js-appointment-info-output').textContent = 'Записано T-999';
                show('step6');
              });
            }
            show('step4');
          });
        });
      }
      show('step3');
    });
  </script>
</body></html>`;

    await page.setContent(delayedHtml);
    const notifier = createNotifier({ logsDir, silent: true });
    const cfg = sampleConfig({ dryRun: false, specialtyQuery: 'Терапевт' });

    const started = Date.now();
    const res = await huntAndBook(page, cfg, notifier, {
      huntEndAt: new Date(2026, 11, 30, 8, 0, 10),
      nowFn: () => new Date(new Date(2026, 11, 30, 8, 0, 5).getTime() + (Date.now() - started)),
    });

    assert.equal(res.status, 'booked');
    assert.equal(res.slot.ticketId, 'T-999');
  } finally {
    await browser.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('huntAndBook tries second slot on same doctor if first slot fails mid-click', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-same-doc-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const html = `<!DOCTYPE html>
<html lang="ru"><body>
  <div id="step4" class="service-tabs__item">
    <div id="doctorsOutput">
      <div class="js-doctor service-doctor" data-doctor-id="d1" data-doctor-name="Один Врач">
        <button type="button" class="js-doctor-toggler">Один Врач</button>
        <div class="service-doctor-drop">
          <div class="js-slots">
            <button type="button" class="js-slot" data-ticket-id="S-1" data-visit-start="2026-12-30T09:00:00">09:00</button>
            <button type="button" class="js-slot" data-ticket-id="S-2" data-visit-start="2026-12-30T09:30:00">09:30</button>
          </div>
          <button type="button" class="service-doctor__sign-up">Записаться</button>
        </div>
      </div>
    </div>
  </div>
  <div id="step6" class="service-tabs__item" style="display:none">
    <div class="js-appointment-info-output"></div>
  </div>
  <div id="error-modal" style="display:none">
    <div class="modal__text">Талон занят</div>
    <button type="button" class="action-btn">Войти</button>
    <button type="button" class="modal__close">Закрыть</button>
  </div>
  <script>
    let chosen = null;
    document.querySelectorAll('.js-slot').forEach(b => b.addEventListener('click', () => { chosen = b.dataset.ticketId; }));
    document.querySelector('.service-doctor__sign-up').addEventListener('click', () => {
      if (chosen === 'S-1') {
        document.getElementById('error-modal').style.display = 'block';
        return;
      }
      window.__booked = chosen;
      document.getElementById('step4').style.display = 'none';
      document.getElementById('step6').style.display = 'block';
      document.querySelector('.js-appointment-info-output').textContent = 'OK ' + chosen;
    });
    document.querySelector('#error-modal .modal__close').addEventListener('click', () => {
      document.getElementById('error-modal').style.display = 'none';
    });
  </script>
</body></html>`;
    await page.setContent(html);
    const notifier = createNotifier({ logsDir, silent: true });
    const cfg = sampleConfig({ dryRun: false });

    const started = Date.now();
    const res = await huntAndBook(page, cfg, notifier, {
      huntEndAt: new Date(2026, 11, 30, 8, 0, 10),
      nowFn: () => new Date(new Date(2026, 11, 30, 8, 0, 5).getTime() + (Date.now() - started)),
    });

    assert.equal(res.status, 'booked');
    assert.equal(res.slot.ticketId, 'S-2');
    assert.equal(await page.evaluate(() => window.__booked), 'S-2');
  } finally {
    await browser.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('selectClinicStep expands collapsed attached LPU accordion matching clinic or category and handles cleanOtherDistricts', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-acc-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const accordionHtml = `<!DOCTYPE html>
<html lang="ru">
<head><style>
  .districts-list-item .district-lpus-list { display: none; }
  .districts-list-item.is-district-opened .district-lpus-list { display: block; }
</style></head>
<body>
  <div id="attachedLpusOutput">
    <div class="districts-list">
      <div class="districts-list-item">
        <div class="districts-list-item-header">
          <div class="districts-list-item-header__title">Инфекционная служба</div>
          <button type="button" class="toggler-button district__toggler">Показать</button>
        </div>
        <div class="district-lpus-list">
          <div class="service-mo-1">
            <button type="button" class="js-choose-lpu" data-lpu-id="1" data-lpu-name="Инфекционная больница №1">Выбрать</button>
          </div>
        </div>
      </div>
      <div class="districts-list-item">
        <div class="districts-list-item-header">
          <div class="districts-list-item-header__title">Стоматологическая поликлиника детская</div>
          <button type="button" class="toggler-button district__toggler">Показать</button>
        </div>
        <div class="district-lpus-list">
          <div class="service-mo-1">
            <button type="button" class="js-choose-lpu" data-lpu-id="641" data-lpu-address="пр-кт Кузнецкстроевский 20" data-lpu-name="Стоматологическая поликлиника №5, ГАУЗ «НГКСП»">Выбрать</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <div id="specialitiesOutput" style="display:none">
    <div class="service-speciality" data-speciality-name="Стоматология хирургическая">
      <button type="button" class="service-speciality__button">Стоматология хирургическая</button>
    </div>
  </div>
  <script>
    // Mirror real vrach42.ru cleanOtherDistricts behavior: opening one closes siblings!
    document.querySelectorAll('.district__toggler').forEach((btn) => {
      btn.addEventListener('click', () => {
        const item = btn.closest('.districts-list-item');
        const wasOpen = item.classList.contains('is-district-opened');
        document.querySelectorAll('.districts-list-item.is-district-opened').forEach((el) => {
          el.classList.remove('is-district-opened');
        });
        if (!wasOpen) item.classList.add('is-district-opened');
      });
    });
    document.querySelectorAll('.js-choose-lpu').forEach((btn) => {
      btn.addEventListener('click', () => {
        window.__chosenLpuId = btn.dataset.lpuId;
        document.getElementById('specialitiesOutput').style.display = 'block';
      });
    });
  </script>
</body></html>`;

    const notifier = createNotifier({ logsDir, silent: true });

    // 1. Match by clinic name inside collapsed attached accordion
    await page.setContent(accordionHtml);
    const name1 = await selectClinicStep(
      page,
      sampleConfig({ mode: 'attached', clinicQuery: 'Стоматологическая поликлиника №5' }),
      notifier,
      { waitSpecTimeoutMs: 2000 }
    );
    assert.match(name1, /Стоматологическая поликлиника №5/);
    assert.equal(await page.evaluate(() => window.__chosenLpuId), '641');

    // 2. Match by category title ("Стоматологическая поликлиника детская")
    await page.setContent(accordionHtml);
    const name2 = await selectClinicStep(
      page,
      sampleConfig({ mode: 'attached', clinicQuery: 'Стоматологическая поликлиника детская' }),
      notifier,
      { waitSpecTimeoutMs: 2000 }
    );
    assert.match(name2, /Стоматологическая поликлиника №5/);
    assert.equal(await page.evaluate(() => window.__chosenLpuId), '641');

    // 3. Unmatched query throws helpful list of available clinics
    await page.setContent(accordionHtml);
    await assert.rejects(
      () =>
        selectClinicStep(
          page,
          sampleConfig({ mode: 'attached', clinicQuery: 'Несуществующая больница' }),
          notifier,
          { waitSpecTimeoutMs: 1000 }
        ),
      /Стоматологическая поликлиника №5/
    );
  } finally {
    await browser.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('huntAndBook handles bootstrap-datepicker UTC-ms data-date and reversed specialty/doctor word order', async () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vrach42-ms-date-'));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const dec30Ms = Date.UTC(2026, 11, 30); // 2026-12-30 UTC midnight ms (real bootstrap-datepicker format)
    const dec31Ms = Date.UTC(2026, 11, 31); // 2026-12-31 UTC midnight ms

    const html = `<!DOCTYPE html>
<html lang="ru"><body>
  <div id="step3" class="service-tabs__item">
    <div id="specialitiesOutput">
      <div class="service-speciality" data-speciality-name="Стоматология терапевтическая">
        <button type="button" class="service-speciality__button">Стоматология терапевтическая</button>
      </div>
      <div class="service-speciality" data-speciality-name="Стоматология хирургическая">
        <button type="button" class="service-speciality__button">Стоматология хирургическая</button>
      </div>
    </div>
  </div>
  <div id="step4" class="service-tabs__item" style="display:none">
    <div id="doctorsOutput"></div>
  </div>
  <div id="step6" class="service-tabs__item" style="display:none">
    <div class="js-appointment-info-output"></div>
  </div>
  <script>
    const slotsByMs = {
      '${dec30Ms}': [],
      '${dec31Ms}': [
        { ticketId: 'MS-777', visitStart: '2026-12-31T13:00:00', room: '12' }
      ]
    };
    document.querySelectorAll('.service-speciality__button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const spec = btn.closest('.service-speciality').dataset.specialityName;
        if (spec !== 'Стоматология хирургическая') return;
        document.getElementById('step3').style.display = 'none';
        document.getElementById('step4').style.display = 'block';
        document.getElementById('doctorsOutput').innerHTML = \`
          <div class="js-doctor service-doctor" data-doctor-id="d42" data-doctor-name="Смирнова Елена Викторовна">
            <button type="button" class="js-doctor-toggler">Смирнова Елена Викторовна</button>
            <div class="service-doctor-drop" style="display:none">
              <div class="date-picker">
                <table><tbody><tr>
                  <td class="datepicker-slot active" data-date="${dec30Ms}"><div>30</div></td>
                  <td class="datepicker-slot" data-date="${dec31Ms}"><div>31</div></td>
                </tr></tbody></table>
              </div>
              <div class="js-slots"></div>
              <button type="button" class="service-doctor__sign-up" disabled>Записаться</button>
            </div>
          </div>\`;

        const card = document.querySelector('.js-doctor');
        const drop = card.querySelector('.service-doctor-drop');
        const slotsEl = card.querySelector('.js-slots');
        const signUp = card.querySelector('.service-doctor__sign-up');

        function renderDay(msKey) {
          const list = slotsByMs[msKey] || [];
          slotsEl.innerHTML = list.map((s) => \`
            <button type="button" class="js-slot" data-ticket-id="\${s.ticketId}" data-visit-start="\${s.visitStart}" data-room="\${s.room}">
              \${s.visitStart.slice(11, 16)}
            </button>\`).join('');
          slotsEl.querySelectorAll('.js-slot').forEach((b) => {
            b.addEventListener('click', () => {
              card.dataset.ticketId = b.dataset.ticketId;
              signUp.disabled = false;
            });
          });
        }

        card.querySelector('.js-doctor-toggler').addEventListener('click', () => {
          drop.style.display = 'block';
          // Initially opens on Dec 30 (empty) while Dec 31 has MS-777!
          renderDay('${dec30Ms}');
        });

        card.querySelectorAll('.datepicker-slot').forEach((td) => {
          td.addEventListener('click', () => renderDay(td.dataset.date));
        });

        signUp.addEventListener('click', () => {
          window.__booked = card.dataset.ticketId;
          document.getElementById('step4').style.display = 'none';
          document.getElementById('step6').style.display = 'block';
          document.querySelector('.js-appointment-info-output').textContent = 'OK ' + card.dataset.ticketId;
        });
      });
    });
  </script>
</body></html>`;

    await page.setContent(html);
    const notifier = createNotifier({ logsDir, silent: true });
    // Reversed word order for BOTH specialty and doctor!
    const cfg = sampleConfig({
      dryRun: false,
      specialtyQuery: 'хирургическая стоматология',
      doctorQuery: 'Елена Смирнова',
      timeWindows: '12:00-14:00',
    });

    const started = Date.now();
    const res = await huntAndBook(page, cfg, notifier, {
      huntEndAt: new Date(2026, 11, 30, 8, 0, 8),
      nowFn: () => new Date(new Date(2026, 11, 30, 8, 0, 5).getTime() + (Date.now() - started)),
    });

    assert.equal(res.status, 'booked');
    assert.equal(res.slot.ticketId, 'MS-777');
    assert.equal(await page.evaluate(() => window.__booked), 'MS-777');
  } finally {
    await browser.close();
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});
