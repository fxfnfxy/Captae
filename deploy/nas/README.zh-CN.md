# 把 Captae 部署到 NAS（无头常驻）

NAS 上没有桌面，所以这套部署跑的是 **Captae 的 CLI**（和桌面版同一份二进制、同一套 yt-dlp/ffmpeg/aria2/deno），
外面包一层小 HTTP API：投链接、看进度、查素材库。下载直接落到 NAS 的共享文件夹，手机、电视、播放器、SMB 都能直接用。

已验证的运行环境：QNAP **TS-963N**（x86_64 / QTS 5.x / 16GB）+ Container Station。
群晖、unRAID、TrueNAS、树莓派、任意 Linux 服务器同理（只要是 x86_64 且能跑 Docker）。

---

## 为什么用容器

QNAP 自带 glibc 比 Ubuntu 22.04 老，官方 `.deb` 里的二进制直接跑会报
`GLIBC_2.35 not found`（AppImage 也一样，它只打包自己的库，不打包 glibc）。
容器里跑就跟宿主机发行版无关了。容器里也**不装** GStreamer 那套（那是桌面播放器用的，无头环境纯浪费 300MB），
只解包 deb 取出二进制和 sidecar。

---

## 本机实测结果（QNAP TS-963N，2026-11-29）

在这台机器上已经跑通，参数与坑都记在这里，换一台 NAS 时照抄：

| 项 | 实测值 |
| --- | --- |
| 系统 | QTS 5.2.11 (20261114)，x86_64，glibc **2.21**（所以必须容器） |
| Docker | 27.1.2-qnap8，CLI 在 `/share/CACHEDEV1_DATA/.qpkg/container-station/bin/docker`（不在 PATH，install.sh 会自动找） |
| Compose | v2.29.1-qnap2 |
| 网络 | `archive.ubuntu.com` 直连可用（约 1 MB/s）；`mirrors.aliyun.com` 的 **https** 源在容器里全部 Ign/403，别换 |
| 部署目录 | `/share/CACHEDEV1_DATA/Container/captae-deploy`（SMB 里是 `\\<NAS>\Container\captae-deploy`） |
| 数据 / 下载 | `/share/CACHEDEV1_DATA/Container/captae/data` · `/share/CACHEDEV1_DATA/Container/captae/downloads` |
| 端口 | `8787`（`docker ps` 显示 `Up (healthy) 0.0.0.0:8787->8787/tcp`） |
| 容器内引擎 | yt-dlp 2026.10.26 · ffmpeg n9.0.2 · aria2 1.37.0 · deno 2.9.8 |
| 冒烟结果 | `POST /api/download`（samplelib 5s 1080p）→ `status=done exit=0`，`engine=aria2`，`asset_id=1`，文件落在 downloads |
| 探测能力 | `POST /api/probe` 对 bilibili 正常返回 1080p/720p/480p 各档体积 |

构建耗时参考：基础镜像 15s（daocloud 镜像）、apt 142s、解包 + 组装 13s（254MB deb 走构建上下文，不再联网下载）。

### 两个实测出来的坑

1. **GitHub 加速镜像的分片响应会坏**：`ghfast.top` 之类代理对 `Range` 请求返回的字节不可信，
   多线程分片下载 254MB 后 sha256 一定对不上（大小却一样）。要么单连接顺序下载（`-C -` 续传，实测 3.5 MB/s，1 分钟完），
   要么像这里一样把 deb 放进构建上下文离线构建。Dockerfile 里已经改成 `--http1.1 ... -C -`。
2. **健康检查要走带令牌的 URL**：容器带 `API_TOKEN` 时 `/health` 也会 401，
   `HEALTHCHECK` 用 `?token=${API_TOKEN}`（见 Dockerfile / compose），否则永远 `starting`。
## 三条部署路径，挑一条

### 路径 A：SSH 一条命（推荐，能拿到 SSH 就能全自动）

前提：`daniel@<NAS_IP>` 的 SSH 公钥已授权（见下面「SSH 公钥」）。

```bash
# 在 PC 上把整个目录推上去并执行
pwsh -File deploy\deploy-from-windows.ps1 -Host 192.168.1.9 -User daniel
```

等价的手工三步：

```bash
scp -r deploy/nas daniel@NAS:/share/CACHEDEV1_DATA/Container/captae-deploy
ssh daniel@NAS "cd /share/CACHEDEV1_DATA/Container/captae-deploy && sudo bash install.sh"
```

安装脚本会：生成 `.env`（含随机 `API_TOKEN`）→ 建数据/下载目录 → `docker build` → `docker compose up -d` → 等健康检查 → 打印地址和令牌。

### 路径 B：Container Station 图形界面（不需要 SSH）

1. Container Station → **应用程序** → 创建 → 选「粘贴 YAML / 从文件导入」。
2. 粘贴 `docker-compose.yml`，把两处 `volumes` 改成本机真实路径，例如：
   - `${CAPTAE_DATA_DIR}` → `/share/CACHEDEV1_DATA/Container/captae/data`
   - `${CAPTAE_OUT_DIR}` → `/share/CACHEDEV1_DATA/Container/captae/downloads`
3. `API_TOKEN` 换成随机串（`head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'`）。
4. 但界面导入**只能起容器、不能构建镜像**，所以要么先 SSH 执行一次 `docker build -t captae-nas:0.2.0 .`，
   要么改用 `image: captae-nas:0.2.0` + 路径 C 传镜像 tar 上去 `docker load`。

### 路径 C：本地构建镜像，导出 tar（NAS 完全不联网也能装）

```bash
# 在能上网、有 Docker 的机器上
git clone https://github.com/fxfnfxy/Captae.git && cd Captae/deploy/nas
docker build -t captae-nas:0.2.0 .
docker save captae-nas:0.2.0 | gzip > captae-nas-0.2.0.tar.gz
```

```bash
# 传到 NAS（SMB 挂载或 scp），然后
gunzip -c captae-nas-0.2.0.tar.gz | docker load
docker compose up -d
```

---

## 起来之后

| 端点 | 用途 |
|---|---|
| `GET /health` | 容器 + CLI 健康（compose 的 healthcheck 用的就是它） |
| `GET /api/status` | `captae status` 的 JSON |
| `POST /api/probe` | 先探链接：有哪些清晰度、要不要登录（`captae probe --json`） |
| `POST /api/download` | 投下载任务，立刻返回 `job` id |
| `GET /api/jobs` `/api/jobs/<id>` | 任务列表 / 单任务（含输出尾巴、解析后的结果） |
| `POST /api/jobs/<id>/cancel` | 取消（SIGTERM → SIGKILL） |
| `GET /api/library?q=` | 查素材库（`captae query`） |

```bash
TOKEN=$(grep API_TOKEN .env | cut -d= -f2)

# 探一下
curl -s -X POST http://NAS:8787/api/probe \
  -H 'Content-Type: application/json' -H "X-API-Token: $TOKEN" \
  -d '{"url":"https://www.bilibili.com/video/BV1xx411c7mD"}' | jq

# 投下载（1080p，落地 /downloads）
curl -s -X POST http://NAS:8787/api/download \
  -H 'Content-Type: application/json' -H "X-API-Token: $TOKEN" \
  -d '{"url":"https://www.bilibili.com/video/BV1xx411c7mD","resolution":"1080p"}' | jq

# 只看音频 / 限 720p / 用预设
# {"url":"...","audio":true}
# {"url":"...","resolution":"720p"}
# {"url":"...","preset":"预设名"}

# 录直播（最多 60 分钟）
# {"url":"https://live.bilibili.com/xxx","record_live":true,"max_minutes":60}
```

CLI 直用（不进容器也行，`docker exec` 一样）：

```bash
docker exec -it captae captae --help
docker exec -it captae captae engine --health      # 看 yt-dlp/ffmpeg 在不在
docker exec -it captae captae update               # 手动更新 yt-dlp
```

接 AI 助手（MCP，stdio）：客户端配置里写

```json
{ "mcpServers": { "captae-nas": {
  "command": "ssh",
  "args": ["daniel@NAS", "docker exec -i captae captae mcp --stdio"]
} } }
```

定时任务（QNAP：控制台 → 计划任务；或者宿主机 cron）：

```bash
# 每天早上 7 点把一个收藏夹里的新视频拉下来
curl -s -X POST http://127.0.0.1:8787/api/download -H 'Content-Type: application/json' \
     -H "X-API-Token: $TOKEN" -d '{"url":"https://space.bilibili.com/xxx/favlist?fid=yyy"}'
```

---

## 数据放在哪

| 容器内 | 建议的 NAS 路径 | 内容 |
|---|---|---|
| `/data` | `/share/CACHEDEV1_DATA/Container/captae/data` | 设置、登录状态、素材库索引、日志 |
| `/downloads` | `/share/CACHEDEV1_DATA/Container/captae/downloads` | 下好的文件（SMB 直接可见） |

两个目录都要持久化：`/data` 丢了等于重新登录一遍所有网站，`/downloads` 丢了就是文件没了。

---

## 更新

```bash
# 1) 拉新代码（bot 每天会自动把上游同步到 fork）
cd Captae && git pull
# 2) 改 Dockerfile 里的 DEB_URL / DEB_SHA256 的版本号（或直接改 ARG 默认值）
cd deploy/nas && docker compose up -d --build
```

`captae update` 只更新 yt-dlp（网站改版后靠它），不动 Captae 本体。

---

## 常见问题

**`GLIBC_2.35 not found`** — 没走容器，直接跑了 deb/AppImage 里的二进制。用本目录的容器。

**`docker build` 卡在拉基础镜像** — 国内直连 Docker Hub 大概率超时。`CAPTAE_BASE_IMAGE` 默认走
`docker.m.daocloud.io/library/ubuntu:22.04`；也可以用 `docker.mirrors.ustc.edu.cn` 之类，或改走路径 C。

**构建时下载 deb 很慢/失败** — `DEB_URL` 默认走 `ghfast.top` 加速（254MB）。拉不动就换镜像前缀
（`https://ghproxy.net/`、`https://gh-proxy.com/`），或者路径 C。

**`permission denied while trying to connect to the Docker daemon`** — 把账号加进 docker 组，或 `sudo bash install.sh`。

**下载目录里文件权限怪 / 别的设备删不掉** — QNAP 共享文件夹的 ACL 会盖住容器写的文件；
要统一 UID/GID 就在 compose 里加 `user: "<uid>:<gid>"`（`id daniel` 看自己的）。

**健康检查一直不通过** — `docker logs captae`。多半是 8787 端口被占（改 `.env` 的 `API_PORT`），
或者 `/data` 没权限写（`chown -R 1000:1000` 或换目录）。

**要不要暴露到公网** — 不要。API 只有一个令牌，没有限流也没有 TLS。要远程用就 WireGuard / Tailscale，
或者 QNAP 的 myQNAPcloud 反代再叠一层 HTTP 认证。

**能不能跑桌面界面** — 不能。桌面端是 Tauri + WebView，NAS 上没意义；要看界面就在自己的电脑上装桌面版，
两边用同一个共享下载目录。

---

## SSH 公钥（路径 A 的前提）

QNAP 上把公钥加进 `/share/homes/<user>/.ssh/authorized_keys`（权限 600，`.ssh` 700），
或者在「控制面板 → 网络和文件服务 → Telnet/SSH → 仅允许公钥」里配。本机这把：

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAbmTah+YdDWTmZN+hSxq3qz/ZiPi5MAhtvT3K4P/aaN dsh@SOR
```

QNAP 的 OpenSSH 10.x 默认 KEX 客户端不认，连接时要显式指定（`deploy-from-windows.ps1` 里已经写好）：

```
KexAlgorithms ecdh-sha2-nistp256,ecdh-sha2-nistp384,ecdh-sha2-nistp521,diffie-hellman-group14-sha1,diffie-hellman-group-exchange-sha256
```

---

## 许可证

本目录的脚本/编排跟仓库一致：AGPL-3.0-or-later。容器里的 Captae 二进制、yt-dlp、FFmpeg、aria2、
deno 各自保留自己的许可证（见镜像里的 `licenses/`）。
