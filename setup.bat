@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo === Установка Vrach42Bot ===
where node >nul 2>nul
if errorlevel 1 (
    echo [ОШИБКА] Node.js не найден. Установите Node.js LTS с https://nodejs.org/
    pause
    exit /b 1
)

echo Устанавливаю зависимости npm...
call npm install
if errorlevel 1 (
    echo [ОШИБКА] Не удалось выполнить npm install.
    pause
    exit /b 1
)

echo Устанавливаю браузер Chromium для Playwright...
call npx playwright install chromium
if errorlevel 1 (
    echo [ОШИБКА] Не удалось установить Chromium.
    pause
    exit /b 1
)

if not exist "config.json" (
    copy "config.example.json" "config.json" >nul
    echo Создан файл config.json — откройте его в Блокноте и заполните данные пациента!
) else (
    echo Файл config.json уже существует, не перезаписываю.
)

echo.
echo Готово! Дальше:
echo 1. Запустите Vrach42Bot.bat — откроется удобное окно управления
echo 2. Заполните данные пациента и нажмите «Тест сейчас»
echo 3. Когда всё ок, снимите галочку «Тестовый режим» и жмите «Запустить охоту к 08:00»
pause
exit /b 0
