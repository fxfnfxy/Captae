#!/bin/sh
# 让现有的 nginx 网关（web-proxy）能通过容器名访问 captae。
#
# 背景：QTS 的默认 bridge（web-proxy 所在的 10.0.3.0/24）到宿主端口 8787 的回环被挡，
# 只有把网关也接进 captae 的 compose 网络（captae-deploy_default）才能 http://captae:8787 直连。
#
# 用法（NAS 上）：sudo sh attach-gateway.sh
# 时机：首次部署后跑一次；docker 重建 web-proxy 之后要再跑一次。
set -eu

DOCKER="docker"
command -v docker >/dev/null 2>&1 || DOCKER="/share/CACHEDEV1_DATA/.qpkg/container-station/bin/docker"

NET="${CAPTAE_NET:-captae-deploy_default}"
GATEWAY="${CAPTAE_GATEWAY:-web-proxy}"

echo "把 $GATEWAY 接入网络 $NET ..."
$DOCKER network connect "$NET" "$GATEWAY" 2>/dev/null && echo "已接入" || echo "（可能已经接入，继续）"

echo "验证容器内解析："
$DOCKER exec "$GATEWAY" sh -c 'nslookup captae 2>/dev/null | tail -3 || true'

echo
echo "接下来确认网关配置里有 /captae/ 这段（见同目录 nginx-captae.conf），然后："
echo "  $DOCKER exec $GATEWAY nginx -t && $DOCKER exec $GATEWAY nginx -s reload"
