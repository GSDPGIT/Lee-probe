# Lee-probe v4.0

<p align="center">
  <strong>极致轻量 · 殿堂级颜值 · 零信任轻运维 · 全平台全维观测的终极 Rust 服务器探针</strong>
</p>

<p align="center">
  <code>Rust + Axum + SQLite (WAL + ChaCha20-Poly1305)</code> · <code>Linux / Windows / macOS / FreeBSD / OpenWrt</code> · <code>Preact (~26.5 KB Gzip)</code>
</p>

---

> **致谢与渊源声明**  
> 本项目基于开源项目 **[monitor-probe](https://github.com/monitor-probe)**（`monitor` / `agent` / 官方主题体系，MIT License）进行全量逐行安全审计、内核级零分配与增量流压榨、全平台深度硬件扩展、零信任 Ed25519 轻运维升级，以及新一代 **Apple / Linear 级超轻量五视图 + 独立公开状态页旗舰主题**重构。

---

## 核心特性矩阵（v4.0 全满贯终极版）

### 1. 极致省资源轻量 & 增量 WebSocket 引擎
- **公开页首屏主包仅 ~26.5 KB Gzip**：采用 **Preact + 自研零依赖联动图表引擎**，按需动态分包加载世界地图、独立公开状态页与 Retina 海报渲染器。
- **`/api/ws?delta=1` 增量流同步**：握手首帧下发 `snapshot`，后续每 2 秒仅推送高频指标增量 `delta` 帧（静态元数据与慢变数组按 FNV-1a 指纹变更同步），高并发围观稳态出站带宽直降 **~85%**。
- **SQLite 读写锁解耦 + 静态机密信封加密**：活跃会话全内存缓存 + 4 只读连接池 + 1 秒合并写事务；`node.token`、`totp_secret` 与通知通道密钥在落盘前经 **`ChaCha20-Poly1305`** 信封加密，`node.token_hash` 独立 `SHA-256` 索引鉴权，`.db` 备份外泄亦零明文凭据暴露。

### 2. 全平台原生服务化探针 & 深度硬件/路由/解锁遥测
- **全系原生后台服务 & 零命令行密钥**：原生支持 **Linux**（`systemd` / `OpenRC` / **OpenWrt `procd`**）、**Windows**（纯 Win32 C API + `StartServiceCtrlDispatcherW` 原生 Windows SCM 服务）、**macOS**（Mach + `IOKit` + `launchd`）与 **FreeBSD**（`rc.d`）；统一通过 `--env-file` 加载凭据，进程命令行零 `--token` 暴露。
- **Docker / GPU / S.M.A.R.T. 全平台覆盖**：Linux `cgroup v2` 容器监控、Linux/Windows 动态 `NVML` + macOS Apple Silicon `IOKit` 显卡监控、Linux/Windows/macOS 休眠友好型 S.M.A.R.T. 寿命与健康度巡检。
- **三网回程路由指纹 & 流媒体/AI 解锁巡检**：按需低频识别 **`CN2 GIA` / `CN2 GT` / `CU 9929` / `CMIN2` / `163` / `4837` / `CMI`** 线路等级与 **`Netflix` / `YouTube` / `ChatGPT` / `Claude`** 区域解锁状态。
- **关键服务守护 & 内核 OOM Kill 秒级捕获**：支持守护 `systemd` 服务、进程名、Windows 服务与本地监听端口，并直读 Linux `/proc/vmstat` `oom_kill` 秒级捕获业务被 OOM 斩杀事件。

### 3. 零信任 Ed25519 浏览器签名「安全轻运维套件」（零 WebShell 后门）
- **私钥永不出浏览器**：管理员在浏览器本地通过 WebCrypto 生成 **Ed25519 密钥对**，Hub 仅透传签名信封，被控端锁定 `--admin-pubkey` 独立验签并校验 `req_id` 防重放与 `exp` 过期窗口——**即使主控面板被完全攻破，攻击者也无法伪造任何指令**。
- **白名单受控轻运维**：支持 **① 单机/批量一键原子升级 Agent**、**② 按需拉取 Top 15 活跃进程与监听端口快照**、**③ 安全重启指定 Docker/Podman 容器或系统服务**。

### 4. 五视图旗舰主题、多公开状态页分身 (`/s/<slug>`) & 分享套件
- **五大实时视图 + 独立客户状态页**：灵动卡片、紧凑横条、极客表格、三网延迟与抖动矩阵、全球脉冲飞线地图；更支持创建多个 **`/s/<slug>` 独立公开状态页**（自动脱敏隐藏账单与硬件隐私、内置 **Incident 故障维护时间轴 + RSS 订阅 + 一键导出 2x Retina PNG / CSV 月度 SLA 报告**）。
- **社交分享双神器**：内置含回程线路与解锁角标的 **2x Retina「小鸡体检 & 剩余价值交易海报」** 与 `/api/badge/*.svg` 动态矢量签名档徽章。
- **企业级认证、多通道告警审计 & Prometheus 生态**：原生支持 **WebAuthn Passkey + TOTP 2FA（含时间步防重放）+ GitHub OAuth + 通用 OIDC**；7 大通知预设支持按分组/事件路由、**投递失败审计重发 (`alert_log`)** 与 **每日/每周舰队管家简报**；内置作用域只读 API Key (`lp_...`) 原生导出 **Prometheus `/api/metrics`** 与 `/api/v1/fleet`。

---

## 快速安装部署

### 1. 部署 Hub 服务端（Linux）
```bash
curl -fsSL https://raw.githubusercontent.com/GSDPGIT/Lee-probe/main/install-hub.sh | sudo sh -s -- --site https://status.example.com
```

### 2. 接入被控端 Agent

**Linux (`systemd` / `OpenRC` / `OpenWrt procd`) / macOS (`launchd`) / FreeBSD (`rc.d`)**：
```bash
curl -fsSL https://status.example.com/install.sh | sudo sh -s -- \
  --server https://status.example.com \
  --register <YOUR_BATCH_KEY> \
  --admin-pubkey <OPTIONAL_ED25519_PUBKEY>
```

**Windows (管理员 PowerShell — 原生注册 Windows SCM 服务)**：
```powershell
& ([scriptblock]::Create((irm https://status.example.com/install.ps1))) -Server "https://status.example.com" -Register "<YOUR_BATCH_KEY>" -AdminPubkey "<OPTIONAL_ED25519_PUBKEY>"
```

---

## 本地全栈编译

```bash
cd web-theme && npm ci && npm run build && cd ..
cd web-admin && npm ci && npm run build && cd ..
cargo build --release --workspace
```

---

## 开源许可

本项目采用 [MIT License](./LICENSE) 开源，完整保留上游 [monitor-probe](https://github.com/monitor-probe) 版权声明。
