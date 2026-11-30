#!/bin/bash
# Captae NAS 一键安装：在 NAS 上（本目录里）执行
#   bash install.sh            # 构建镜像并起容器
#   bash install.sh --no-build # 已有镜像，只起容器
#   bash install.sh --dir /share/CACHEDEV1_DATA/Container/captae --out /share/CACHEDEV1_DATA/Download/captae
#
# 做的事：生成 .env（随机 API_TOKEN）→ 建目录 → docker build → compose up → 等健康检查 → 打印地址。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

BUILD=1
DATA_DIR=""
OUT_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0; shift ;;
    --dir) DATA_DIR="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "未知参数: $1"; exit 2 ;;
  esac
done

# LF：从 Windows 拷过来的脚本可能是 CRLF，bash 会报 $'\r': command not found
sed -i 's/\r$//' *.sh 2>/dev/null || true

# QNAP 的 docker 不在 PATH 里（在 Container Station 的 .qpkg 目录下），先补进来
if ! command -v docker >/dev/null 2>&1; then
  for p in /usr/local/bin/docker /share/CACHEDEV1_DATA/.qpkg/container-station/bin/docker /opt/bin/docker; do
    if [ -x "$p" ]; then PATH="$(dirname "$p"):$PATH"; export PATH; echo "找到 docker：$p"; break; fi
  done
fi

need() { command -v "$1" >/dev/null 2>&1 || { echo "缺少 $1：$2"; exit 1; }; }
need docker "在 Container Station 里装好 Docker，并把当前用户加进 docker 组（或 sudo 执行本脚本）"
DOCKER="docker"
docker info >/dev/null 2>&1 || DOCKER="sudo docker"

COMPOSE="$DOCKER compose"
$DOCKER compose version >/dev/null 2>&1 || {
  if command -v docker-compose >/dev/null 2>&1; then COMPOSE="docker-compose"; else echo "缺少 docker compose 或 docker-compose"; exit 1; fi
}

# QNAP 的存储卷名各机型不同，猜不到就让用户传 --dir/--out
detect_base() {
  for b in /share/CACHEDEV1_DATA /share/CACHEDEV2_DATA /share/ZFS530_DATA /share/MD0_DATA; do
    [ -d "$b" ] && { echo "$b"; return; }
  done
  echo ""
}
BASE="$(detect_base)"
[ -n "$BASE" ] || echo "警告：没找到常见的 QNAP 存储卷，先按当前目录算（用 --dir/--out 指到真实共享文件夹更稳）"

[ -n "$DATA_DIR" ] || DATA_DIR="${BASE:+$BASE/Container/captae/data}"
[ -n "$OUT_DIR" ]  || OUT_DIR="${BASE:+$BASE/Container/captae/downloads}"
[ -n "$DATA_DIR" ] || DATA_DIR="$HERE/data"
[ -n "$OUT_DIR" ]  || OUT_DIR="$HERE/downloads"

if [ ! -f .env ]; then
  # QNAP 上没有 od/openssl 的机型不少，用 tr 从 /dev/urandom 里取十六进制
  TOKEN="$(head -c 128 /dev/urandom | sha256sum | cut -c1-32)"
  awk -v tok="$TOKEN" -v d="$DATA_DIR" -v o="$OUT_DIR" '
    /^API_TOKEN=/       { print "API_TOKEN=" tok; next }
    /^CAPTAE_DATA_DIR=/ { print "CAPTAE_DATA_DIR=" d; next }
    /^CAPTAE_OUT_DIR=/  { print "CAPTAE_OUT_DIR=" o; next }
    { print }
  ' .env.example > .env
  echo "已生成 .env（API_TOKEN=${TOKEN%????????????????????????}…）"
else
  echo "沿用已有 .env"
fi

mkdir -p "$DATA_DIR" "$OUT_DIR" || {
  echo "建目录失败：$DATA_DIR / $OUT_DIR（换成共享文件夹的真实路径，或 sudo 执行）"; exit 1
}

if [ "$BUILD" = "1" ]; then
  echo "== 构建镜像（首次要拉基础镜像 + 下载 254MB 的官方 deb，10 分钟量级）"
  $DOCKER build -t captae-nas:0.2.0 .
fi

echo "== 启动"
$COMPOSE up -d

echo "== 等健康检查（最多 90 秒）"
PORT="$(grep -E '^API_PORT=' .env | cut -d= -f2)"; PORT="${PORT:-8787}"
TOKEN="$(grep -E '^API_TOKEN=' .env | cut -d= -f2)"
HOSTIP="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") print $(i+1)}')"; [ -n "$HOSTIP" ] || HOSTIP="$(hostname -i 2>/dev/null | awk '{print $1}')"; HOSTIP="${HOSTIP:-NAS_IP}"
for i in $(seq 1 30); do
  # 宿主机上未必有 curl（QNAP 有些机型没有），直接问 docker 的健康状态
  status="$($DOCKER inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' captae 2>/dev/null || echo none)"
  if [ "$status" = "healthy" ]; then
    echo
    echo "✔ Captae 已跑起来（health=healthy）："
    echo "   API      http://$HOSTIP:$PORT/health"
    echo "   数据     $DATA_DIR"
    echo "   下载     $OUT_DIR"
    echo "   令牌     $TOKEN"
    echo
    echo "   投一个任务："
    echo "   curl -X POST http://$HOSTIP:$PORT/api/download -H 'Content-Type: application/json' \\"
    echo "        -H 'X-API-Token: $TOKEN' -d '{\"url\":\"https://www.bilibili.com/video/BVxxxxxxxx\",\"resolution\":\"1080p\"}'"
    echo
    # 若这台机器上已经有 nginx 网关容器（如 web-proxy），把它接进本项目的网络，
    # 这样网关可以用容器名 proxy_pass http://captae:8787/（片段见 nginx-captae.conf）。
    if $DOCKER ps --format '{{.Names}}' | grep -qx web-proxy; then
      $DOCKER network connect captae-deploy_default web-proxy 2>/dev/null \
        && echo "   网关       已把 web-proxy 接入 captae-deploy_default（nginx 片段见 nginx-captae.conf）" \
        || echo "   网关       web-proxy 已在 captae-deploy_default 网络里"
    fi
    echo
    echo "   看日志：   $DOCKER logs -f captae"
    echo "   MCP：      $DOCKER exec -i captae captae mcp --stdio"
    exit 0
  fi
  sleep 3
done

echo "健康检查没通过（最后状态：$status），看日志：$DOCKER logs --tail 80 captae"
exit 1
