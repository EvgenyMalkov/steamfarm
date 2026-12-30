#!/bin/bash
# Ставит steamfarm как фоновую службу macOS: работает без окна Терминала и сама запускается после входа в систему.
# Этим же файлом программа обновляется: запусти его ещё раз после того, как в этой папке появилась новая версия.
cd "$(dirname "$0")" || exit 1
SRC="$(pwd)"
DST="$HOME/steamfarm"            # вне «Загрузок»: к ним у фоновых служб macOS нет доступа
LABEL="ru.steamfarm.panel"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PORT=8790
say() { printf '\n%s\n' "$1"; }
stop_and_wait() { echo; read -r -p "Нажми Enter, чтобы закрыть окно. " _; exit "${1:-0}"; }

NODE=""
for c in "$SRC/node/bin/node" "$DST/node/bin/node" "$HOME/Downloads/cards_profit/node-v22.12.0-darwin-arm64/bin/node" "$(command -v node 2>/dev/null)"; do
  if [ -n "$c" ] && [ -x "$c" ]; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then say "Не нашёл Node.js. Сначала один раз запусти «Запустить.command» — он его скачает."; stop_and_wait 1; fi
if [ ! -d "$SRC/node_modules" ]; then say "Нет папки node_modules. Сначала один раз запусти «Запустить.command»."; stop_and_wait 1; fi

say "1. Останавливаю прежнюю копию, если она работает…"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
launchctl unload "$PLIST" 2>/dev/null
PIDS="$(lsof -ti "tcp:$PORT" 2>/dev/null)"
[ -n "$PIDS" ] && kill $PIDS 2>/dev/null && sleep 2

say "2. Копирую программу в $DST…"
mkdir -p "$DST" "$HOME/Library/LaunchAgents"
rsync -a --delete --exclude 'data' --exclude 'public' --exclude 'import' --exclude 'farm.config.json' --exclude 'config.json' --exclude 'node' --exclude '*.zip' --exclude '*.tgz' "$SRC/" "$DST/" || { say "Не получилось скопировать файлы."; stop_and_wait 1; }
# данные, настройки и импорт переносятся только при первой установке — потом живут в $DST и не затираются
for item in data public import farm.config.json config.json; do
  if [ -e "$SRC/$item" ] && [ ! -e "$DST/$item" ]; then cp -R "$SRC/$item" "$DST/$item"; fi
done
mkdir -p "$DST/data" "$DST/import/maFiles"
chmod 700 "$DST" "$DST/data" "$DST/import"
# свой Node кладём рядом, чтобы служба не зависела от «Загрузок»
case "$NODE" in
  "$DST"/*) ;;
  "$HOME/Downloads"/*|"$SRC"/*) rm -rf "$DST/node"; cp -R "$(dirname "$(dirname "$NODE")")" "$DST/node"; NODE="$DST/node/bin/node" ;;
esac

say "3. Включаю фоновую службу…"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/usr/bin/caffeinate</string><string>-i</string><string>$NODE</string><string>app.js</string></array>
  <key>WorkingDirectory</key><string>$DST</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>$DST/data/service.log</string>
  <key>StandardErrorPath</key><string>$DST/data/service.log</string>
</dict></plist>
PL
launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"

OK=""
for i in 1 2 3 4 5 6 7 8 9 10; do
  sleep 1
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/api/status"; then OK=1; break; fi
done
if [ -n "$OK" ]; then
  say "Готово. Программа работает в фоне: http://127.0.0.1:$PORT"
  echo "Окно Терминала больше не нужно. После перезагрузки она запустится сама."
  echo "Данные и настройки теперь лежат в $DST — добавляй аккаунты через панель."
  open "http://127.0.0.1:$PORT"
else
  say "Служба включена, но панель не ответила за 10 секунд. Последние строки журнала:"
  tail -n 15 "$DST/data/service.log" 2>/dev/null
fi
stop_and_wait 0
