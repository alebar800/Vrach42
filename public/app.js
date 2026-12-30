const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';

const form = document.getElementById('config-form');
const attachedFields = document.getElementById('attached-only-fields');
const snilsInput = document.getElementById('snils');
const feedbackEl = document.getElementById('form-feedback');
const statusPill = document.getElementById('status-pill');
const statusText = document.getElementById('status-text');
const logOutput = document.getElementById('log-output');

const btnStart = document.getElementById('btn-start');
const btnDryRun = document.getElementById('btn-dry-run');
const btnLogin = document.getElementById('btn-login');
const btnStop = document.getElementById('btn-stop');
const btnClearLog = document.getElementById('btn-clear-log');

const screenshotCard = document.getElementById('screenshot-card');
const screenshotImg = document.getElementById('screenshot-img');
const screenshotMeta = document.getElementById('screenshot-meta');
const presetButtons = Array.from(document.querySelectorAll('.preset-chip'));

let currentConfig = {};
let lastShotMtime = 0;

function parseWindowsList(text) {
  return String(text || '')
    .split(/[,;]+/)
    .map((p) => p.trim().replace(/\s*[–—-]\s*/g, '-'))
    .filter(Boolean);
}

function syncPresetChips() {
  const active = new Set(parseWindowsList(form.timeWindows.value));
  for (const btn of presetButtons) {
    const preset = btn.dataset.preset;
    const isPressed = preset === 'any' ? active.size === 0 : active.has(preset);
    btn.setAttribute('aria-pressed', isPressed ? 'true' : 'false');
  }
}

function showFeedback(text, isError = false) {
  feedbackEl.textContent = text;
  feedbackEl.className = `feedback ${isError ? 'feedback--err' : 'feedback--ok'}`;
}

function getSelectedRadio(name) {
  return form.querySelector(`input[name="${name}"]:checked`)?.value || '';
}

function setSelectedRadio(name, value) {
  const el = form.querySelector(`input[name="${name}"][value="${value}"]`);
  if (el) el.checked = true;
}

function updateModeVisibility() {
  const isAttached = getSelectedRadio('mode') === 'attached';
  attachedFields.hidden = !isAttached;
  snilsInput.required = isAttached;
  if (!isAttached) {
    snilsInput.setAttribute('aria-invalid', 'false');
  }
}

function populateForm(cfg) {
  currentConfig = cfg || {};
  const p = cfg.patient || {};
  const tg = cfg.telegram || {};

  setSelectedRadio('mode', cfg.mode === 'all' ? 'all' : 'attached');
  form.lastName.value = p.lastName || '';
  form.firstName.value = p.firstName || '';
  form.middleName.value = p.middleName || '';
  form.birthdate.value = p.birthdate || '';
  setSelectedRadio('gender', p.gender === 'man' ? 'man' : 'woman');
  form.snils.value = p.snils || '';
  form.omsSeries.value = p.omsSeries || '';
  form.omsNumber.value = p.omsNumber || '';
  form.phone.value = p.phone || '';
  form.email.value = p.email || '';

  form.specialtyQuery.value = cfg.specialtyQuery || '';
  form.clinicQuery.value = cfg.clinicQuery || '';
  form.doctorQuery.value = cfg.doctorQuery || '';
  form.maxDaysAhead.value = String(cfg.maxDaysAhead ?? 1);
  form.targetTime.value = cfg.targetTime || '08:00:00';
  if (cfg.timeWindows) {
    form.timeWindows.value = cfg.timeWindows;
  } else if (cfg.timeFrom || cfg.timeTo) {
    form.timeWindows.value = `${cfg.timeFrom || '00:00'}-${cfg.timeTo || '23:59'}`;
  } else {
    form.timeWindows.value = '';
  }
  form.dryRun.checked = cfg.dryRun === undefined ? true : Boolean(cfg.dryRun);
  form.tgBotToken.value = tg.botToken || '';
  form.tgChatId.value = tg.chatId || '';

  updateModeVisibility();
  syncPresetChips();
}

function readConfigFromForm() {
  const mode = getSelectedRadio('mode') || 'attached';
  return {
    ...currentConfig,
    mode,
    patient: {
      lastName: form.lastName.value.trim(),
      firstName: form.firstName.value.trim(),
      middleName: form.middleName.value.trim(),
      birthdate: form.birthdate.value.trim(),
      gender: mode === 'attached' ? getSelectedRadio('gender') || 'woman' : '',
      snils: mode === 'attached' ? form.snils.value.trim() : '',
      omsSeries: form.omsSeries.value.trim(),
      omsNumber: form.omsNumber.value.trim(),
      phone: form.phone.value.trim(),
      email: form.email.value.trim(),
    },
    clinicQuery: form.clinicQuery.value.trim(),
    specialtyQuery: form.specialtyQuery.value.trim(),
    doctorQuery: form.doctorQuery.value.trim(),
    maxDaysAhead: Number(form.maxDaysAhead.value),
    timeWindows: form.timeWindows.value.trim(),
    timeFrom: '',
    timeTo: '',
    targetTime: form.targetTime.value.trim(),
    dryRun: Boolean(form.dryRun.checked),
    headless: false,
    telegram: {
      botToken: form.tgBotToken.value.trim(),
      chatId: form.tgChatId.value.trim(),
    },
  };
}

function syncFieldAria(el) {
  if (!el.matches?.('input, select')) return;
  const invalid = el.matches(':user-invalid');
  el.setAttribute('aria-invalid', invalid ? 'true' : 'false');
}

function validateFormVisually() {
  let firstInvalid = null;
  for (const el of form.querySelectorAll('input, select')) {
    if (el.closest('[hidden]')) continue;
    const valid = el.checkValidity();
    el.setAttribute('aria-invalid', valid ? 'false' : 'true');
    if (!valid && !firstInvalid) {
      firstInvalid = el;
    }
  }
  if (firstInvalid) {
    firstInvalid.focus();
    showFeedback('Проверьте подсвеченные поля перед запуском.', true);
    return false;
  }
  return true;
}

async function apiPost(endpoint, body) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Ошибка HTTP ${res.status}`);
  }
  return data;
}

function applyStatus(state) {
  const running = state.status === 'running';
  btnStart.disabled = running;
  btnDryRun.disabled = running;
  btnLogin.disabled = running;
  btnStop.hidden = !running;

  statusPill.classList.remove('status-pill--idle', 'status-pill--running', 'status-pill--error');
  if (running) {
    statusPill.classList.add('status-pill--running');
    statusText.textContent = `Работает: ${state.actionLabel || state.action}`;
  } else if (state.lastExitCode !== null && state.lastExitCode !== undefined && state.lastExitCode !== 0) {
    statusPill.classList.add('status-pill--error');
    statusText.textContent = 'Завершено с ошибкой';
  } else {
    statusPill.classList.add('status-pill--idle');
    statusText.textContent = 'Готов к запуску';
  }

  if (state.latestScreenshot && state.latestScreenshot.mtimeMs !== lastShotMtime) {
    lastShotMtime = state.latestScreenshot.mtimeMs;
    screenshotCard.hidden = false;
    screenshotMeta.textContent = state.latestScreenshot.name;
    screenshotImg.src = `/api/screenshot/latest?t=${Math.floor(lastShotMtime)}`;
  }
}

function appendLogLine(line) {
  if (logOutput.dataset.empty === 'true') {
    logOutput.textContent = '';
    logOutput.dataset.empty = 'false';
  }
  logOutput.textContent += (logOutput.textContent ? '\n' : '') + line;
  logOutput.scrollTop = logOutput.scrollHeight;
}

// Event bindings
form.addEventListener('change', (e) => {
  if (e.target.name === 'mode') {
    updateModeVisibility();
  }
  syncFieldAria(e.target);
});

form.addEventListener('blur', (e) => syncFieldAria(e.target), true);
form.addEventListener('input', (e) => {
  if (e.target === form.timeWindows) {
    syncPresetChips();
  }
  if (e.target.getAttribute('aria-invalid') === 'true') {
    e.target.setAttribute('aria-invalid', e.target.checkValidity() ? 'false' : 'true');
  }
});

for (const btn of presetButtons) {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset;
    if (preset === 'any') {
      form.timeWindows.value = '';
    } else {
      const list = parseWindowsList(form.timeWindows.value);
      const idx = list.indexOf(preset);
      if (idx >= 0) {
        list.splice(idx, 1);
      } else {
        list.push(preset);
      }
      form.timeWindows.value = list.join(', ');
    }
    syncPresetChips();
  });
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!validateFormVisually()) return;
  try {
    const cfg = readConfigFromForm();
    const res = await apiPost('/api/config', cfg);
    currentConfig = res.config;
    showFeedback('Настройки сохранены в config.json.');
  } catch (err) {
    showFeedback(err.message, true);
  }
});

async function triggerRun(action) {
  if (action !== 'login' && !validateFormVisually()) return;
  showFeedback('');
  try {
    const payload = action === 'login' ? { action } : { action, config: readConfigFromForm() };
    logOutput.textContent = '';
    logOutput.dataset.empty = 'false';
    const state = await apiPost('/api/run', payload);
    applyStatus(state);
    if (action !== 'login') {
      showFeedback('Настройки сохранены, бот запущен.');
    }
  } catch (err) {
    showFeedback(err.message, true);
  }
}

btnStart.addEventListener('click', () => triggerRun('start'));
btnDryRun.addEventListener('click', () => triggerRun('dry-run'));
btnLogin.addEventListener('click', () => triggerRun('login'));
btnStop.addEventListener('click', async () => {
  try {
    await apiPost('/api/stop', {});
    showFeedback('Отправлен сигнал остановки...');
  } catch (err) {
    showFeedback(err.message, true);
  }
});

btnClearLog.addEventListener('click', () => {
  logOutput.textContent = '';
  logOutput.dataset.empty = 'true';
});

async function init() {
  try {
    const res = await fetch('/api/state');
    const state = await res.json();
    populateForm(state.config || {});
    applyStatus(state);
    if (Array.isArray(state.logs) && state.logs.length > 0) {
      logOutput.textContent = state.logs.join('\n');
      logOutput.dataset.empty = 'false';
      logOutput.scrollTop = logOutput.scrollHeight;
    } else {
      logOutput.dataset.empty = 'true';
    }
    if (!state.configExists) {
      showFeedback('Заполните данные пациента и нажмите «Тест сейчас» для проверки.');
    }
  } catch (err) {
    showFeedback(`Не удалось загрузить состояние: ${err.message}`, true);
  }

  const es = new EventSource('/api/events');
  es.addEventListener('log', (e) => {
    const data = JSON.parse(e.data);
    appendLogLine(data.line);
  });
  es.addEventListener('status', (e) => {
    applyStatus(JSON.parse(e.data));
  });
}

init();
