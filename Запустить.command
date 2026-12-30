#!/bin/bash
# Запуск steamfarm двойным щелчком (macOS и Linux)
cd "$(dirname "$0")" || exit 1
NODE=""
command -v node >/dev/null 2>&1 && NODE="node"
for d in "./node/bin" "$HOME/Downloads/cards_profit/node-v22.12.0-darwin-arm64/bin"; do
  if [ -z "$NODE" ] && [ -x "$d/node" ]; then NODE="$d/node"; export PATH="$(cd "$d" && pwd):$PATH"; fi
done
if [ -z "$NODE" ]; then
  OS=$(uname -s | tr 'A-Z' 'a-z'); case "$(uname -m)" in arm64|aarch64) A=arm64 ;; *) A=x64 ;; esac
  echo "Node.js не найден — скачиваю (около 45 МБ)…"
  mkdir -p node && curl -L "https://nodejs.org/dist/v22.12.0/node-v22.12.0-$OS-$A.tar.gz" | tar xz --strip-components=1 -C node \
    || { echo "Не удалось скачать Node.js. Нажми Enter."; read -r; exit 1; }
  NODE="./node/bin/node"; export PATH="$PWD/node/bin:$PATH"
fi
if [ ! -d node_modules ]; then
  echo "Ставлю библиотеки (один раз)…"
  npm install || { echo "Не удалось поставить библиотеки. Нажми Enter."; read -r; exit 1; }
fi
( sleep 2; open "http://127.0.0.1:8790" 2>/dev/null || xdg-open "http://127.0.0.1:8790" 2>/dev/null ) &
echo "steamfarm работает. Панель: http://127.0.0.1:8790   Чтобы остановить — закрой это окно."
# код 75 — программа обновилась и просит запустить её заново
while :; do
  "$NODE" app.js
  [ $? -eq 75 ] || break
done
