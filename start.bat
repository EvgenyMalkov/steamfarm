@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title steamfarm

rem --- Node.js: своя копия рядом с программой, ставить в систему ничего не нужно ---
if not exist "node\node.exe" (
  echo Скачиваю Node.js, это один раз, около 30 МБ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; $v='v22.12.0'; Invoke-WebRequest ('https://nodejs.org/dist/'+$v+'/node-'+$v+'-win-x64.zip') -OutFile 'node.zip'; Expand-Archive 'node.zip' -DestinationPath '.' -Force; if (Test-Path 'node') { Remove-Item 'node' -Recurse -Force }; Rename-Item ('node-'+$v+'-win-x64') 'node'; Remove-Item 'node.zip'"
)
if not exist "node\node.exe" (
  echo.
  echo Не получилось скачать Node.js. Проверь интернет и запусти ещё раз.
  echo Либо скачай вручную https://nodejs.org/dist/v22.12.0/node-v22.12.0-win-x64.zip
  echo и распакуй так, чтобы появился файл node\node.exe рядом с этим файлом.
  pause
  exit /b 1
)

rem --- библиотеки: обычно уже лежат в архиве ---
if not exist "node_modules\steam-user\package.json" (
  echo Ставлю библиотеки, это один раз...
  call "node\npm.cmd" install --omit=dev --no-audit --no-fund
)
if not exist "node_modules\steam-user\package.json" (
  echo.
  echo Не получилось поставить библиотеки. Проверь интернет и запусти ещё раз.
  pause
  exit /b 1
)

if /i "%~1"=="setup" exit /b 0

echo.
echo steamfarm запускается. Панель: http://127.0.0.1:8790
echo Это окно не закрывай, пока работаешь. Чтобы работало без окна — install-background.bat
echo.
start "" /b cmd /c "timeout /t 3 /nobreak >nul & start "" http://127.0.0.1:8790"
:run
"node\node.exe" app.js
rem код 75 - программа обновилась и просит запустить её заново
if %errorlevel%==75 goto run
echo.
echo Программа остановилась.
pause
