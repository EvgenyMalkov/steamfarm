@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title steamfarm

rem --- Node.js: сначала своя копия рядом с программой, потом установленный в системе, и только потом скачивание ---
set "NODE="
set "NPM="
if exist "node\node.exe" (
  set "NODE=%~dp0node\node.exe"
  set "NPM=%~dp0node\npm.cmd"
)
if not defined NODE (
  where node >nul 2>nul && set "NODE=node" && set "NPM=npm"
)
if not defined NODE (
  echo Скачиваю Node.js, это один раз, около 30 МБ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol='Tls12'; $v='v22.12.0'; Invoke-WebRequest ('https://nodejs.org/dist/'+$v+'/node-'+$v+'-win-x64.zip') -OutFile 'node.zip'; Expand-Archive 'node.zip' -DestinationPath '.' -Force; if (Test-Path 'node') { Remove-Item 'node' -Recurse -Force }; Rename-Item ('node-'+$v+'-win-x64') 'node'; Remove-Item 'node.zip'"
  if exist "node\node.exe" (
    set "NODE=%~dp0node\node.exe"
    set "NPM=%~dp0node\npm.cmd"
  )
)
if not defined NODE (
  echo.
  echo Не получилось скачать Node.js. Проверь интернет и запусти ещё раз.
  echo Либо поставь Node.js с https://nodejs.org и запусти этот файл снова.
  pause
  exit /b 1
)

rem --- библиотеки: в полном архиве уже лежат, из GitHub ставятся один раз ---
if not exist "node_modules\steam-user\package.json" (
  echo Ставлю библиотеки, это один раз, 1-2 минуты. Окно не закрывай...
  call "%NPM%" install --omit=dev --no-audit --no-fund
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
echo Папка программы и данных: %~dp0
echo Это окно не закрывай, пока работаешь. Чтобы работало без окна - install-background.bat
echo.
start "" /b cmd /c "timeout /t 3 /nobreak >nul & start "" http://127.0.0.1:8790"
:run
"%NODE%" app.js
rem код 75 - программа обновилась и просит запустить её заново
if %errorlevel%==75 goto run
echo.
echo Программа остановилась.
pause
