# Captae 无头版（NAS / 服务器）：命令行 + MCP(stdio) + 小型 HTTP API
#
# 为什么用容器：QNAP 的 QTS 自带 glibc 比 Ubuntu 22.04 老，官方 deb 里的二进制
# 直接跑会报 GLIBC_2.35 not found；容器里跑跟发行版无关。
#
# 构建（在 NAS 上执行，需要能访问镜像源和 GitHub）：
#   docker build -t captae-nas:0.2.0 .
#
# 离线构建：把官方 Captae_0.2.0_amd64.deb 放到本目录（改名 captae.deb）再 build，
# 就不用在这里下载 254MB；校验值仍然会核对。
#
# 基础镜像默认走 daocloud 镜像（国内拉 docker.io 常失败）；能直连 Docker Hub 时
# 用 --build-arg BASE=ubuntu:22.04 覆盖。

ARG BASE=docker.m.daocloud.io/library/ubuntu:22.04
FROM ${BASE}

# 官方 Linux 包（内含 yt-dlp / ffmpeg / ffprobe / aria2c / deno / 浏览器插件，版本与桌面版一致）
ARG DEB_URL=https://ghfast.top/https://github.com/sol1560/Captae/releases/download/v0.2.0/Captae_0.2.0_amd64.deb
ARG DEB_SHA256=7fb2283169bb6b2ccfa0fc7545aaf345d8ea5783685571d30e91adab75db58ae

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    TZ=Asia/Shanghai \
    CAPTAE_HOME=/data \
    CAPTAE_OUT=/downloads

# apt 走阿里云镜像；只装运行时真的需要的（播放器那套 GStreamer 在无头环境用不到，不装）
RUN set -eux; \
    sed -i 's|http://archive.ubuntu.com|https://mirrors.aliyun.com|g; s|http://security.ubuntu.com|https://mirrors.aliyun.com|g' /etc/apt/sources.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl python3 tini; \
    rm -rf /var/lib/apt/lists/*

# 解包而不 dpkg -i：deb 声明的依赖里有 GStreamer，无头环境装了纯属浪费 300MB，
# 二进制要的只有 glibc（本镜像已有），sidecar 全是自带的二进制。
# 构建上下文里若已有 captae.deb（离线场景），直接用它，不去网上拉。
COPY . /ctx

RUN set -eux; \
    if [ -f /ctx/captae.deb ]; then DEB=/ctx/captae.deb; echo "使用构建上下文里的 captae.deb"; \
    else DEB=/tmp/captae.deb; curl -fL --retry 3 --retry-delay 2 -o "$DEB" "$DEB_URL"; fi; \
    echo "$DEB_SHA256  $DEB" | sha256sum -c -; \
    mkdir -p /opt/captae; \
    dpkg-deb -x "$DEB" /opt/captae; \
    [ "$DEB" = /tmp/captae.deb ] && rm -f /tmp/captae.deb || true; \
    ln -sf /opt/captae/usr/lib/Captae/captae /usr/local/bin/captae; \
    chmod +x /opt/captae/usr/lib/Captae/captae \
             /opt/captae/usr/lib/Captae/ffmpeg \
             /opt/captae/usr/lib/Captae/ffprobe \
             /opt/captae/usr/lib/Captae/aria2c \
             /opt/captae/usr/lib/Captae/deno \
             /opt/captae/usr/lib/Captae/yt-dlp/yt-dlp; \
    install -m 0644 /ctx/captae-api.py /opt/captae/usr/lib/Captae/captae-api.py; \
    install -m 0755 /ctx/entrypoint.sh /entrypoint.sh; \
    captae help >/dev/null

EXPOSE 8787
VOLUME ["/data", "/downloads"]

HEALTHCHECK --interval=30s --timeout=8s --start-period=25s --retries=3 \
    CMD ["curl","-fsS","http://127.0.0.1:8787/health"]

ENTRYPOINT ["/usr/bin/tini","--","/entrypoint.sh"]
