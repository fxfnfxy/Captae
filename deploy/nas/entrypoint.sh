#!/bin/sh
# Captae 无头版入口：准备好目录与引擎，然后起 HTTP API。
# 容器里只有 CLI（没有桌面界面），所有能力都从 HTTP API 或 `docker exec ... captae ...` 拿。
set -eu

: "${CAPTAE_HOME:=/data}"
: "${CAPTAE_OUT:=/downloads}"
: "${API_PORT:=8787}"

mkdir -p "$CAPTAE_HOME" "$CAPTAE_OUT" "$CAPTAE_HOME/logs"
chmod 777 "$CAPTAE_OUT" 2>/dev/null || true

echo "[captae] version: $(captae help 2>/dev/null | head -1)"
echo "[captae] home=$CAPTAE_HOME out=$CAPTAE_OUT port=$API_PORT"

# 引擎自检：读不到 yt-dlp 时只警告不退出（网络问题不该让容器起不来）
captae engine --health >"$CAPTAE_HOME/logs/engine.log" 2>&1 \
  && echo "[captae] engine ok" \
  || { echo "[captae] engine 自检失败，继续启动（见 $CAPTAE_HOME/logs/engine.log）"; tail -n 5 "$CAPTAE_HOME/logs/engine.log" || true; }

exec python3 /opt/captae/usr/lib/Captae/captae-api.py
