@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title steamfarm - установка в фон

call "%~dp0start.bat" setup
if errorlevel 1 exit /b 1

echo.
echo 1. Останавливаю прежнюю копию, если она работает...
schtasks /end /tn "steamfarm" >nul 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":8790 .*LISTENING"') do taskkill /PID %%p /F >nul 2>nul

echo 2. Добавляю задачу в планировщик Windows...
schtasks /create /tn "steamfarm" /tr "wscript.exe \"%~dp0run-hidden.vbs\"" /sc onlogon /rl limited /f
if errorlevel 1 (
  echo.
  echo Не получилось создать задачу. Запусти этот файл правой кнопкой - "Запуск от имени администратора".
  pause
  exit /b 1
)

echo 3. Запускаю...
schtasks /run /tn "steamfarm" >nul
timeout /t 5 /nobreak >nul

powershell -NoProfile -Command "try { $r = Invoke-WebRequest 'http://127.0.0.1:8790/api/status' -UseBasicParsing -TimeoutSec 5; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  echo.
  echo Задача создана, но панель пока не ответила. Подожди минуту и открой http://127.0.0.1:8790
  echo Если не откроется - посмотри конец файла data\service.log
) else (
  echo.
  echo Готово. Программа работает в фоне: http://127.0.0.1:8790
  echo Окно можно закрыть. Она будет запускаться сама при входе в систему.
  echo Сеанс RDP не завершай через "Выйти" - просто закрывай окно подключения, тогда программа продолжит работать.
  start "" http://127.0.0.1:8790
)
echo.
pause
