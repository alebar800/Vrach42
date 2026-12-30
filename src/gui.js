import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createGuiServer } from './guiServer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function findAppModeBrowser() {
  if (process.platform !== 'win32') return null;
  const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env['LOCALAPPDATA'] || '';

  const candidates = [
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
  ].filter(Boolean);

  return candidates.find((p) => fs.existsSync(p)) || null;
}

function openGuiWindow(url) {
  if (process.argv.includes('--no-open')) return;

  const browserExe = findAppModeBrowser();
  if (browserExe) {
    const child = spawn(browserExe, [`--app=${url}`, '--window-size=1180,820'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return;
  }

  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  }
}

async function main() {
  const gui = createGuiServer({
    projectRoot: PROJECT_ROOT,
    publicDir: path.join(PROJECT_ROOT, 'public'),
    port: 4242,
  });

  const { url } = await gui.start();
  console.log(`Vrach42Bot GUI запущен: ${url}`);
  console.log('Не закрывайте это окно, пока работает панель управления (можно свернуть).');
  openGuiWindow(url);

  const shutdown = async () => {
    console.log('\nОстанавливаю Vrach42Bot GUI...');
    await gui.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Ошибка запуска GUI:', err.message || err);
  process.exitCode = 1;
});
