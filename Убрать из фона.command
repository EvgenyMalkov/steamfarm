#!/bin/bash
# Останавливает фоновую службу steamfarm. Программа и данные в ~/steamfarm остаются на месте.
LABEL="ru.steamfarm.panel"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || launchctl unload "$PLIST" 2>/dev/null
rm -f "$PLIST"
echo
echo "Фоновая служба остановлена и больше не запускается сама."
echo "Программа и данные остались в $HOME/steamfarm. Вернуть в фон — «Установить в фон.command»."
echo
read -r -p "Нажми Enter, чтобы закрыть окно. " _
