# RustProbe (Lee-probe)

<p align="center"><a href="https://rustprobe.com">https://rustprobe.com</a></p>

<p align="center">
  <strong>极致轻量 · 零信任安全 · 全维观测 · 14 套高定皮肤的下一代 Rust 服务器探针</strong>
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-v5.8.4-0284c7?style=flat-square" />
  <img alt="Stack" src="https://img.shields.io/badge/Rust-Axum_%2B_SQLite_TSDB-0f172a?style=flat-square&logo=rust" />
  <img alt="Agent" src="https://img.shields.io/badge/Agent-2.5_MB_%7C_~4.5_MB_RAM-059669?style=flat-square" />
  <img alt="Hub" src="https://img.shields.io/badge/Hub-8.0_MB_%7C_~24_MB_RAM-059669?style=flat-square" />
  <img alt="Security" src="https://img.shields.io/badge/Security-Ed25519_%2B_ChaCha20-d97706?style=flat-square" />
  <img alt="Project" src="https://img.shields.io/badge/Project-RustProbe-334155?style=flat-square" />
</p>

<p align="center">
  <a href="#-界面实拍与核心视图">界面预览</a> ·
  <a href="#-与同类探针面板对比">同类对比</a> ·
  <a href="#-当前状态与实测数据">当前状态</a> ·
  <a href="#2-零-webshell-只读-mcp">只读 MCP</a> ·
  <a href="docs/guide/README.md"><strong>📚 完整中文指南</strong></a> ·
  <a href="#快速安装部署">快速部署</a>
</p>

<p align="center">
  <img src="docs/screenshots/dashboard-light.png" alt="RustProbe (Lee-probe) 默认浅色主题 · 冰川琉璃" width="100%" />
</p>

---

## ✨ 界面实拍与核心视图

内置 **五大实时视图（卡片 / 紧凑 / 表格 / 三网矩阵 / 全球拓扑地图）** 与 **14 套精雕高定皮肤（6 浅 + 8 深）**，右侧抽屉支持**无模糊实时原色预览与一键切换**，以下均为线上生产环境全宽实机截图：

### 1. 全网三网延迟热力矩阵（电信 / 联通 / 移动多省 + OpenAI）
<p align="center">
  <img src="docs/screenshots/matrix-view.png" alt="全网三网延迟热力矩阵" width="100%" />
</p>

### 2. 三网多省延迟与丢包曲线（节点详情 · 实时抖动 / P99 / 丢包）
<p align="center">
  <img src="docs/screenshots/node-detail-ping.png" alt="三网多省 TCP/HTTP 延迟与丢包曲线" width="100%" />
</p>

### 3. 三网回程路由指纹 + 原生 / 非原生 IP 与流媒体解锁矩阵
<p align="center">
  <img src="docs/screenshots/node-detail-unlock.png" alt="三网回程路由与原生 IP / 流媒体解锁检测" width="100%" />
</p>

### 4. 悬停全景快览浮窗（防误触延迟 + 0ms 预加载三网曲线、回程与解锁）
<p align="center">
  <img src="docs/screenshots/hover-panorama.png" alt="悬停全景快览浮窗" width="100%" />
</p>

### 5. 全球边缘节点态势与跨洲脉冲拓扑地图
<p align="center">
  <img src="docs/screenshots/map-view.png" alt="全球节点拓扑飞线地图" width="100%" />
</p>

<details>
<summary><strong>🎨 点击展开暗夜高定皮肤实拍（Flighty 钛银驾驶舱 · Matrix 纯白终端激光光柱）</strong></summary>

<br />

**Flighty 钛银驾驶舱（暗夜）** · 实切圆孔登机牌与钛银光针：
<p align="center">
  <img src="docs/screenshots/dashboard-dark-flighty.png" alt="Flighty 钛银驾驶舱暗夜主题" width="100%" />
</p>

**Matrix 纯白终端（暗夜）** · 纯黑极客风 + 激光渐变光柱：
<p align="center">
  <img src="docs/screenshots/dashboard-dark-terminal.png" alt="Matrix 纯白终端主题" width="100%" />
</p>

</details>

---

## 📊 与同类探针面板对比

> **设计取向**：主打 **极致轻量、零信任安全、全维功能齐全、高颜值即开即用**。以下数据基于各项目公开架构与 RustProbe (Lee-probe) 生产环境（12 台全球节点在线）实测。

| 维度 | 对比项 | **RustProbe (Lee-probe)** | 哪吒监控 (Nezha v1) | Komari | Beszel | ServerStatus-Rust |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **极致轻量** | 核心技术栈 | **Rust 静态单文件（零依赖）** | Go | Go | Go (PocketBase) | Rust |
| | Agent 体积 / 常驻内存 | **`2.5 MB` / `~4.5 MB` 实测** | ~15–25 MB / ~15–30 MB | ~10–15 MB / ~10–20 MB | ~10–15 MB / ~10–20 MB | ~3–5 MB / ~5–10 MB |
| | Hub 体积 / 12节点内存 | **`8.0 MB`（含双前端+TSDB）/ `~24 MB`** | ~40–60 MB / ~50–120 MB | ~25–40 MB / ~30–60 MB | ~35–50 MB / ~40–80 MB | ~5–10 MB / ~15–30 MB |
| | 心跳与时序存储 | **CBOR 二进制 (~50B/s) + Gorilla 60合1 压缩** | gRPC + SQLite | WS/JSON + SQLite | SSH/WS + SQLite | HTTP/gRPC + 内存/文件 |
| | 高并发连接采集 | **Linux `/proc/net/sockstat` O(1)** | 常规遍历 | 常规遍历 | 常规遍历 | 常规遍历 |
| **零信任安全** | 发行制品与脚本验签 | **全平台 Ed25519 强制验签 + SHA-256** | SHA-256 校验 | SHA-256 校验 | SHA-256 校验 | SHA-256 校验 |
| | 数据库静态凭据加密 | **ChaCha20-Poly1305 独立 `.key` 信封加密** | 明文 / 基础哈希 | 基础存储 | PocketBase 存储 | 配置文件 |
| | 远程命令暴露面 | **零 WebShell；可选 Ed25519 离线签名白名单轻运维** | 内置 WebSSH（高权限面） | 内置终端（可选） | 无远程终端（只读安全） | 无远程终端 |
| | 登录与权限隔离 | **Passkey + TOTP + GitHub/OIDC + 三角色 RBAC** | OAuth / 密码 + 基础权限 | 密码 / OAuth | OAuth / 密码 | 基础鉴权 |
| | 加密异地自动灾备 | **S3 / R2 / WebDAV / TG 加密流式备份** | 手动 / 外部脚本 | 手动备份 | 手动备份 | 手动备份 |
| **功能齐全** | 三网回程 + 流媒体/AI 解锁 | **✅ 原生内置（含 RIR 原生/非原生 IP & DNS 跨区识别）** | 需第三方脚本/插件 | 社区插件/扩展 | ❌ | ❌ |
| | OpenAI / 关键链路监控 | **✅ 顶栏多出口状态条 + 卡片分级渐变柱 + 零脚本互测** | 基础 TCP/HTTP 监控 | Ping 监控 | ❌ | 基础 Ping |
| | 跨境阻断诊断 & RBL 黑名单 | **✅ 被墙/端口阻断/宕机三态定性 + DNSBL 巡检** | ❌ | ❌ | ❌ | ❌ |
| | 硬件与 Homelab 深采 | **Docker / NVML & Apple GPU / SMART / PVE / ZFS / UPS** | Docker / 基础硬件 | 基础硬件 | Docker / GPU / SMART | 基础硬件 |
| | 资产计费 / DDNS / RDAP | **✅ 实时汇率剩余价值 + CF/DNSPod/阿里云 DDNS + RDAP** | 基础到期展示 | 账单统计 | ❌ | ❌ |
| **颜值与体验** | 内置主题与视觉定制 | **14 套高定皮肤（6浅+8深）· 右侧无模糊实时切换** | 官方主题 + 社区主题 | 官方 + 社区主题 | 简洁暗/浅双色 | 传统表格风 |
| | 交互细节 | **悬停全景浮窗（0ms 预加载）· 5 大视图 · 独立 CNAME 状态页 · iOS 小组件** | 卡片/列表 + 详情页 | 卡片/表格 + 详情页 | 卡片 + 历史图表 | 单页表格 |

---

## 🚀 当前状态与实测数据

> RustProbe (Lee-probe) 已进入开源发布阶段，由 **GSDP** 持续维护。项目主页：[rustprobe.com](https://rustprobe.com)。

- **当前稳定版本**：`v5.8.4`（全平台 CI 自动构建与 Ed25519 签名发布，含 Linux `x86_64/arm64/armv7`、macOS `arm64`、Windows `x86_64/arm64` 与 Docker 便携镜像）。
- **生产实测指标**（12 台全球节点覆盖 CN / HK / JP / SG / US / TW / KR）：
  - `monitor-agent`：静态单文件 **`2.5 MB`**，常驻内存 **`~4.5 MB RSS`**；
  - `monitor-hub`：静态单文件 **`8.0 MB`**（内嵌 14 套前端皮肤、管理后台与完整中文使用指南），12 节点在线常驻内存 **`~24.4 MB RSS`**；
  - 公开前端主包：**`~63 KiB Gzip`**，历史图表、世界地图、状态页与分享海报均按需懒加载。
- **近期迭代亮点（v5.8.x）**：
  - 精雕 14 套浅/深高定皮肤与自适应品牌图标，右侧皮肤栏无模糊实时预览；
  - 全新悬停全景浮窗状态机（240ms 防误触延迟、离开秒关、卡片专属过渡桥彻底消除闪烁）；
  - OpenAI 延迟分级渐变柱 + 30 天在线率渐变柱（未满/离线红橙缺口高亮）；
  - Hub 端自动对接 RIPEstat 官方 RIR 注册地对照，详情页与悬停窗自动标注 **原生 IP / 非原生 IP · 注册国 + DNS 跨区解锁**。

---

## 📚 完整操作指南（已同步内置到管理后台）

> 安装完 Hub 后可直接在管理后台点击顶栏或左侧菜单 **「使用指南」**（`/admin/guide`）离线查阅全套中文手册、全文检索并一键直达对应配置页面。

| 文档章节 | 核心内容 |
| :--- | :--- |
| [**指南总览与「藏得深的功能」速查表**](docs/guide/README.md) | 全站功能精准入口地图，一分钟找到折叠面板里的隐藏开关 |
| [**01. 安装、反向代理、升级与回滚**](docs/guide/install.md) | Linux `systemd` / Docker Compose 部署、Caddy/Nginx 反代、Agent 接入与一键回滚 |
| [**02. 节点管理、流量计费与资产统计**](docs/guide/nodes.md) | 双向/单向流量、账单重置日、剩余价值折算、分组标签与批量编辑 |
| [**03. 三网回程路由、流媒体解锁与安全深采**](docs/guide/probe-extra.md) | `probe_extra` 开关全解、`traceroute` 补装、RBL 黑名单、原生 DDNS、Proxmox/ZFS/UPS |
| [**04. 网络监控：三网矩阵、顶栏链路与卡片监控**](docs/guide/network-monitors.md) | 顶栏 5 胶囊动态切换、仅卡片监控 (`card`)、零脚本节点互测 (`push:<ID>`)、软路由上报 |
| [**05. 主题外观、卡片柱子数、SLA 与状态页**](docs/guide/themes-and-sla.md) | 14 套高定皮肤、SLA 样式、悬浮全景卡开关、`/s/<slug>` 独立域名状态页与 iOS 小组件 |
| [**06. 告警通知、多用户 RBAC 与加密灾备**](docs/guide/notify-security-backup.md) | Telegram/Webhook/Web Push、三角色分权、Ed25519 轻运维、S3/R2/WebDAV 加密备份 |
| [**07. 常见问题与排障 FAQ**](docs/guide/faq.md) | 回程路由为空、甲骨文禁 Ping 监控、软路由超时下线与 `.key` 迁移避坑 |

---

## 核心特性

### 1. 物理极限压榨：内核快路 · CBOR 二进制帧 · Gorilla 块压缩 · Worker 渲染
- **轻量前端与独立线程渲染**：采用 **Preact + Web Worker 独立流解码管线 + `OffscreenCanvas` 120Hz 飞线渲染**，多语言包（`zh-CN / en-US / ja-JP`）、状态页订阅器与详情视图全部按需懒加载。
- **双端极致省流（CBOR 二进制心跳 + `/api/ws?delta=1` 增量推送）**：Agent 默认启用字典压缩 **CBOR 二进制帧**（每秒上报仅 ~45–60 Bytes，省流 ~65%）；前端通过双 FNV-1a 指纹 `delta` 增量流省流 **~85%**。
- **Linux `/proc/net/sockstat` O(1) 套接字计数**：20 万并发连接中转机无需扫描 `/proc/net/tcp*`，内核态采集开销降低 **99%**。
- **SQLite Gorilla XOR + Delta-of-Delta 60合1 时序块压缩 + 静态机密信封加密**：分钟级精细历史自动折叠进紧凑 `metric_chunk` 块（磁盘占用锐减 **80%+**，I/O 降 **60 倍**）；全部敏感凭据经 **`ChaCha20-Poly1305`** 独立 `.key` 信封落盘加密。

### 2. 全平台原生服务化探针 & 云主机/Homelab 全维深采
- **全系原生后台服务 & 零命令行密钥**：原生支持 **Linux**（`systemd` / `OpenRC` / **OpenWrt `procd`**）、**Windows**（纯 Win32 C API + `StartServiceCtrlDispatcherW` 原生 SCM 服务）、**macOS**（Mach + `IOKit` + `launchd`）与 **FreeBSD**（`rc.d`）；统一通过 `--env-file` 加载凭据。
- **Docker / GPU / S.M.A.R.T. / Homelab 全覆盖**：支持容器监控、Linux/Windows `NVML` + macOS Apple Silicon `IOKit` GPU、休眠友好型 S.M.A.R.T. 寿命，以及按需开启 **Proxmox VE (`LXC/QEMU`)、NUT/apcupsd `UPS` 不间断电源、ZFS `zpool` 健康度**深采（严守「无硬件不渲染」渐进式铁律）。
- **三网回程路由 · 流媒体/AI 解锁 · 原生/非原生 IP · 跨境阻断三态定性 · RBL 黑名单 · SSH 防爆破**：自动识别 `CN2 GIA / 9929 / CMIN2`、`Netflix / YouTube / ChatGPT / Claude` 解锁与 RIPEstat RIR 注册地对照（自动区分原生 IP、广播 IP 与 DNS 跨区解锁）；交叉诊断 **「疑似被墙 / 端口阻断 / 真宕机」**、监测发件 IP RBL 黑名单、统计 SSH 爆破拦截数并秒级捕获陌生 IP 登录 `root` 与内核 `oom_kill`。
- **域名 RDAP 到期 · DNS 防劫持断言 · 完整证书链检测 · Push 看门狗**：内置无依赖 RDAP 域名到期天数巡检、UDP DNS 解析一致性校验、TLS 中间证书链完整性检测，以及监控备份/Cron 定时任务的被动心跳 `/api/push/{token}`。
- **多节点链路测速**：按顺序选 1–4 个 Agent，逐跳优先走已配置的内网地址，未连通时自动尝试公网或 TCP 中转备用地址，测量整条链路 RTT、出口 ICMP RTT 和限量下载速率。[配置与指标说明](docs/path-probe.md)

### 3. 零信任 Ed25519 轻运维 & 企业级编排与异地灾备
- **Ed25519 签名轻运维**：使用管理员电脑上的本地签名器。Hub 接收签名请求，锁定公钥的 Agent 校验节点和部署标识，持久化任务记录，并按节点白名单执行进程快照或指定服务重启。
- **多用户 RBAC 分权 · 原生 DDNS · GitOps YAML · 加密异地灾备**：支持 `Admin / Operator / Viewer` 子账号与节点分组隔离；节点公网 IP 变更秒级同步 **Cloudflare / DNSPod / 阿里云 DDNS**；支持 **YAML / JSON 声明式配置导入导出**，以及每日自动 `VACUUM INTO` + `ChaCha20-Poly1305` 加密流式备份至 **S3 / Cloudflare R2 / WebDAV / Telegram**。

### 4. 五视图旗舰主题、CNAME 独立状态页、PWA Web Push & iOS 小组件
- **五大实时视图 + 14 套高定皮肤 + CNAME 独立公开状态页 (`/s/<slug>`)**：支持自定义毛玻璃壁纸工坊、多公开状态页绑定独立自定义域名（`Custom CNAME`）、脱敏客户视图、访客自助 Webhook / **原生 VAPID Web Push 锁屏推送** / RSS 订阅、2x Retina 出鸡海报与 **iOS Scriptable 桌面小组件一键生成**。

---

## 快速安装部署

### 1. 一行极速安装

```bash
curl -fsSL https://rustprobe.com/install.sh | sudo sh -s -- --site https://status.example.com
```

引导脚本从 GitHub Releases 下载官方 `install-hub.sh` 与 Ed25519 签名，验签通过后才执行；`--site` 填写你的 Hub HTTPS 域名。

### 2. 零 WebShell 只读 MCP

MCP 默认关闭。为 Hub 服务配置独立令牌并启用入口，建议把凭据放在权限为 `0600` 的 EnvironmentFile 中：

```sh
MONITOR_ENABLE_MCP=1
MONITOR_MCP_TOKEN=替换为随机长令牌
```

systemd 部署可用 root-only 环境文件保存配置：

```bash
sudo install -d -m 0755 /etc/monitor
sudo sh -c 'umask 077; printf "MONITOR_ENABLE_MCP=1\\nMONITOR_MCP_TOKEN=%s\\n" "$(openssl rand -hex 32)" > /etc/monitor/mcp.env'
sudo systemctl edit monitor-hub
```

在打开的 override 中添加：

```ini
[Service]
EnvironmentFile=/etc/monitor/mcp.env
```

保存后运行 `sudo systemctl daemon-reload && sudo systemctl restart monitor-hub`。MCP HTTP 地址为 `https://status.example.com/mcp`；请求使用 `Authorization: Bearer <MONITOR_MCP_TOKEN>`。每分钟最多处理 120 次工具调用。服务仅提供 `list_nodes`、`get_node_detail`、`get_ping_matrix`、`get_unlock_status`、`get_recent_alerts` 五个只读工具，没有命令执行、文件读写或 WebShell 工具。

Claude Code 配置示例（把本地配置文件保存在个人目录，不要提交带令牌的文件）：

```json
{
  "mcpServers": {
    "rustprobe": {
      "type": "http",
      "url": "https://status.example.com/mcp",
      "headers": { "Authorization": "Bearer YOUR_MCP_TOKEN" }
    }
  }
}
```

Codex `~/.codex/config.toml` 示例：

```toml
[mcp_servers.rustprobe]
url = "https://status.example.com/mcp"
bearer_token_env_var = "RUSTPROBE_MCP_TOKEN"
```

启动 Codex 前设置 `RUSTPROBE_MCP_TOKEN`。Claude Code 与 Codex 当前 HTTP MCP 配置说明：[Claude Code MCP](https://code.claude.com/docs/en/mcp)、[Codex MCP](https://developers.openai.com/codex/mcp)。

### 3. 手动部署 Hub 服务端（Linux）

准备 systemd、curl、OpenSSL 3、coreutils 和 util-linux。从可信项目源取得下列发行公钥，保存为 `leep-release.pem`。将 `VERSION` 换成 GitHub Releases 上实际存在的签名版本。

```bash
VERSION=v5.8.4
BASE="https://github.com/GSDPGIT/Lee-probe/releases/download/$VERSION"
cat >leep-release.pem <<'PEM'
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAXAlwfRSPPOCakPe7Bf0ty/Usd4RwVf4veSz+FFfrG6U=
-----END PUBLIC KEY-----
PEM
curl -fSL --proto '=https' --proto-redir '=https' "$BASE/install-hub.sh" -o install-hub.sh &&
curl -fSL --proto '=https' --proto-redir '=https' "$BASE/install-hub.sh.sig" -o install-hub.sh.sig &&
openssl pkeyutl -verify -rawin -pubin -inkey leep-release.pem -in install-hub.sh -sigfile install-hub.sh.sig &&
sudo sh ./install-hub.sh --version "$VERSION" --yes --site https://status.example.com
```

Hub 默认监听 `127.0.0.1:28080`。先为面板域名配置 DNS 指向服务器，再用支持 WebSocket 的反向代理提供公网 HTTPS。下例为 Caddyfile。

```caddyfile
status.example.com {
    reverse_proxy 127.0.0.1:28080
}
```

若公网 HTTPS 使用非默认端口，反向代理需将该端口保留在转发的 `Host` 请求头中。

#### Docker Compose

从同一个 GitHub Release 下载 `compose.yaml`、本机架构的镜像归档和各自的 `.sig` 文件。选择 `linux-amd64` 或 `linux-arm64`，并使用上文的 `leep-release.pem` 验签。命名卷 `hub-data` 保存 SQLite 数据、密钥和主题，宿主机反向代理连接 `127.0.0.1:28080`。

```bash
ARCH=amd64  # ARM64 主机改为 arm64
IMAGE_ARCHIVE="lee-probe-container-linux-$ARCH.tar.gz"
for file in compose.yaml "$IMAGE_ARCHIVE"; do
  openssl pkeyutl -verify -rawin -pubin -inkey leep-release.pem -in "$file" -sigfile "$file.sig" || exit 1
done
docker load -i "$IMAGE_ARCHIVE" &&
LEE_PROBE_SITE=https://status.example.com docker compose up --pull never -d --wait
docker compose ps
docker compose logs hub
```

若已拥有 GHCR 拉取权限，可设置 `LEE_PROBE_IMAGE=ghcr.io/gsdpgit/lee-probe:5.8.4`，再执行 `docker compose up -d --wait`。

首次启动时从日志读取初始密码。升级前先备份数据和密钥，再将 `LEE_PROBE_IMAGE` 固定到目标版本并重新执行 `docker compose up -d --wait`。容器回滚时恢复与旧版相配的卷数据，然后切回旧镜像。更改宿主机监听端口可设置 `LEE_PROBE_PORT`。

#### systemd 升级与回滚

先验证目标版本的安装脚本，再执行 `sudo sh ./install-hub.sh --version "$VERSION" --yes`。已有的端口和站点配置会沿用，新版本通过就绪检查后才确认升级。离线安装时，将目标架构的 Hub 制品和 `sha256sums.txt`、`sha256sums.txt.sig`、`release-version.txt` 放入同一个目录，传入 `--bundle /path/to/release`。

启动失败会自动恢复程序、服务定义、数据库和密钥。升级成功后保留一个升级前的检查点，可执行 `sudo sh ./install-hub.sh --rollback --yes` 恢复。**回滚会将数据库恢复到检查点时刻。** 当前版本及数据会成为新的检查点。检查运行状态可用 `systemctl status monitor-hub` 和 `/opt/monitor/monitor-hub --healthcheck`，非默认端口用 `--listen 127.0.0.1:端口` 指定。

### 2. 接入或升级 Agent

在面板「节点」里生成有时限的安装命令，在目标机器以 root 或在管理员 PowerShell 中执行。命令会先下载并验签安装脚本，脚本再校验所下载二进制的签名、版本、SHA-256 和平台。Unix 安装器以特权运行时只使用 `/usr/sbin:/usr/bin:/sbin:/bin`。macOS 若 OpenSSL 3 位于 Homebrew 目录，可先执行 `export LEE_PROBE_OPENSSL=/opt/homebrew/opt/openssl@3/bin/openssl`，Intel Homebrew 通常使用 `/usr/local/opt/openssl@3/bin/openssl`。FreeBSD 若 curl 位于 `/usr/local/bin` 且不在调用者的 PATH 中，可先执行 `export LEE_PROBE_CURL=/usr/local/bin/curl`。也可在直接运行 `install.sh` 时使用 `--openssl` 和 `--curl` 传入绝对路径。这些路径只用于当前命令，不会保存为后续 root 操作的默认值。

| 平台 | 官方发行架构 |
| --- | --- |
| Linux（systemd、OpenRC、OpenWrt procd） | x86-64、ARM64、ARMv7 硬浮点 |
| macOS（launchd） | x86-64、ARM64 |
| Windows（SCM） | x86-64、ARM64 |
| FreeBSD（rc.d） | 自行构建 Agent，再通过 `sudo sh install.sh --binary FILE ...` 安装；使用注册密钥时可传 `--curl /usr/local/bin/curl` |

Unix 支持用 `--bundle DIR` 导入官方离线制品。目录中提供目标 Agent 二进制及其 `.sig`、`.release`、`.release.sig` 三个配套文件。升级使用 `sudo sh install.sh --upgrade --bundle DIR`，沿用节点凭据并检查 Agent 认证回连。自行构建的 Agent 可通过 `--binary FILE` 导入。FreeBSD 请自行构建并核对目标架构。

Unix 使用 `--admin-pubkey ''` 清除已保存的运维公钥，Windows 使用 `-AdminPubkey ''`。安装时省略该参数会沿用现有公钥。Unix 用 `--secure` 清除此前显式开启的明文传输设置，Windows 使用 `-Insecure:$false`。额外允许重启的服务由节点管理员在本机配置 `MONITOR_OPS_RESTART_ALLOWLIST`。

### 使用本地签名器

在受信任的管理员电脑使用已验签的 Agent 二进制生成密钥：

    monitor-agent ops-keygen ops-key.pem

把公钥填入 Hub 的运维设置和节点的 Agent 配置。私钥请保存在只有自己能访问的目录。Agent 本地用配置文件或服务环境一同设置：

- `MONITOR_ADMIN_PUBKEY` 为管理员公钥。
- `MONITOR_OPS_STATE_DIR` 为 Agent 独占的可写目录，安装器会设置。
- `MONITOR_OPS_RESTART_ALLOWLIST` 为以逗号分隔的目标，例如 `systemd:nginx.service,docker:nginx-proxy`。空名单不授权重启。

在节点用相同启动配置执行 `ops-identity`，并通过可信渠道将输出保存为管理员电脑上的 `trusted-node-identity.json`。以 systemd 安装为例，执行 `sudo /opt/monitor/monitor-agent ops-identity --env-file /opt/monitor/agent.env`。核对面板中的节点和部署标识后，在管理员电脑运行 `ops-sign`，以此文件和本机私钥签署所需动作，再将 JSON 签名结果提交到面板。结果未知时保留原请求并重查。已接受的请求可在一天内重查；未接受的签名请求通常两分钟后过期。远程自动升级关闭，请在每个节点安装已验证签名的发布制品。

### 3. 恢复异地备份

下载归档并通过本机环境提供 `MONITOR_BACKUP_PASSPHRASE`，先运行 `monitor-hub --verify-backup ARCHIVE`。确认校验输出的 SHA-256 与上传回执一致后，用 `monitor-hub --unseal-backup ARCHIVE --db NEW_DB` 恢复到新路径。恢复会生成数据库和配套密钥。旧版备份额外需要通过 `MONITOR_BACKUP_KEY_FILE` 指定原 Hub 的数据库密钥文件。演练、正式切换与回滚步骤见[异地备份和恢复](docs/recovery.md)。

### 4. 安全配置 DDNS 地址来源

DDNS 优先使用管理员明确填写的固定公网 IP。没有固定地址时，Hub 采用通过 Agent 认证的 WebSocket 连接所观察到的公网对端地址。

使用反向代理时，请在 Hub 服务环境设置 `MONITOR_DDNS_PROXY_IPS`，以逗号分隔 Hub 在入站连接中看到的代理对端 IP。让这些代理从自己验证过的客户端地址生成单一的 `X-Lee-Probe-Client-IP` 值，并覆盖请求携带的同名头。代理直接面向 Agent 时可以使用连接对端地址。多级代理应在可信边界解析客户端地址，并拒绝来源不受信任的转发信息。Hub 仅接受来自显式配置的代理的单值公网 IP。

登录和匿名状态页订阅限流默认始终使用 TCP 连接对端。要让它们使用反向代理提供的客户端地址，先生成至少 32 字节随机密钥，例如 `openssl rand -hex 32`，将其作为 `MONITOR_TRUSTED_PROXY_SECRET` 注入 Hub 服务。代理必须从可信边界取得客户端 IP，并发送单值 `X-Lee-Probe-Client-IP` 与 `X-Lee-Probe-Client-IP-Signature` 请求头。签名为小写十六进制 HMAC-SHA256，消息是 UTF-8 文本 `lee-probe-client-ip-v1:` 后接规范化 IP 地址，密钥使用环境变量中的原始文本。开启管理设置里的代理信任开关后，Hub 只接受有效签名；缺少密钥或签名无效时回退到连接对端。不要把密钥放进公开可读的 systemd unit 文件。

Docker Compose 可在运行环境设置 `MONITOR_TRUSTED_PROXY_SECRET`。systemd 部署可把密钥放在权限为 `0600` 的环境文件，再通过 `EnvironmentFile=` 注入服务。代理必须基于可信边界验证过的连接地址生成签名，不能为访客提交的 IP 地址签名。状态页订阅数量按页面分别限制，不再有跨页面共用的总量配额；每页最多 100 条，最多创建 32 个状态页。分布式来源仍可逐步填满所有页面的配额，彻底阻止这种情况需要增加订阅者验证或管理员审核。

## 本地全栈编译

使用 Node.js 22.12 或更高的 22.x 版本，Rust 工具链由 `rust-toolchain.toml` 固定。Vite 默认连接 `http://127.0.0.1:28080`，可通过 `MONITOR_HUB` 覆盖。

```bash
cd web-theme && npm ci && npm run build && cd ..
cd web-admin && npm ci && npm run build && cd ..
cargo build --release --locked --workspace
```

### 发行签名

GitHub 环境 `release-signing` 需要配置 `RELEASE_ED25519_PRIVATE_KEY_PEM`，内容为与内置发行公钥匹配的 Ed25519 PKCS#8 PEM 私钥。为每个已复审的版本添加精确标签规则（例如 `v5.8.4`）。工作流在密钥缺失或与固定公钥不符时会停止，发行密钥由维护者在仓库外保管。

---

## 感谢名单

感谢 [monitor-probe](https://github.com/monitor-probe/monitor)、[Beszel](https://github.com/henrygd/beszel)、[哪吒监控](https://github.com/nezhahq/nezha)、[Komari](https://github.com/komari-monitor/komari) 和 [ServerStatus-Rust](https://github.com/zdz/ServerStatus-Rust)，排名不分先后。

---

<p align="center">
  <sub>© 2026 <strong>RustProbe</strong> · <a href="https://rustprobe.com">rustprobe.com</a> · <a href="https://github.com/GSDPGIT/Lee-probe">GSDPGIT/Lee-probe</a></sub>
</p>
