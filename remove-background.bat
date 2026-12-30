@echo off
chcp 65001 >nul
setlocal
schtasks /end /tn "steamfarm" >nul 2>nul
schtasks /delete /tn "steamfarm" /f >nul 2>nul
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":8790 .*LISTENING"') do taskkill /PID %%p /F >nul 2>nul
echo.
echo Фоновая работа выключена, программа остановлена.
echo Данные остались в папке data. Вернуть в фон - install-background.bat
echo.
pause
