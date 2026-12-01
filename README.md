# Lee-probe v3.0

<p align="center">
  <strong>极致轻量 · 殿堂级颜值 · 全平台全维观测的终极 Rust 服务器探针</strong>
</p>

<p align="center">
  <code>Rust + Axum + SQLite (WAL)</code> · <code>Linux / Windows / macOS / FreeBSD / OpenWrt</code> · <code>Preact + Tailwind v4</code>
</p>

---

> **致谢与渊源声明**  
> 本项目基于开源项目 **[monitor-probe](https://github.com/monitor-probe)**（`monitor` / `agent` / 官方主题体系，MIT License）进行全量逐行安全审计、内核级零分配性能压榨、跨平台与容器/GPU/SMART 深度观测扩展、现代无密码认证升级，以及新一代 **Apple / Linear 级超轻量五视图合一旗舰主题**重构。

---

## 核心特性矩阵（v3.0 全满贯旗舰版）

### 1. 极致省资源轻量 & 内核级高并发调优
- **公开页首屏主包仅 ~23 KB Gzip**：摒弃臃肿图表与组件库，采用 **Preact + 自研零依赖响应式联动图表引擎**，按需动态懒加载地图与分享海报模块，较原版 678 KB 缩减逾 **83%**。
- **SQLite 读写锁解耦 + 4 只读连接池**：`setting` 与活跃 `session` 全内存 `RwLock` 缓存，1,000 名观众实时挂机 **0 磁盘 I/O、0 写锁抢占**，完整保留 1 秒批量合并写事务；启用 `mmap_size = 64MB` + `temp_store = MEMORY` + 共享 2s `watch` 广播流。
- **Agent 稳态零堆分配 & 跨平台零重依赖**：`4 KiB` WebSocket 读写缓冲、缓存静态硬件指纹、栈字节扫描采集；Windows 端纯 Win32 C API 直采（**0 WMI、0 PowerShell**），macOS 端纯 Mach / `sysctl` 直采。

### 2. 全平台原生探针 & 容器 / GPU / S.M.A.R.T. 深度观测
- **跨平台原生覆盖**：原生支持 **Linux**（`systemd` / Alpine `OpenRC` / **OpenWrt `procd`**）、**Windows**（Win32 API + `install.ps1` 服务自启）、**macOS**（Apple Silicon & Intel + `launchd`）与 **FreeBSD**（`rc.d`）。
- **Docker / Podman 容器观测**：通过只读 Unix Socket 结合 `cgroup v2` 零依赖读取运行容器列表、状态、单容器 CPU% 与内存，支持**容器异常退出告警**。
- **NVIDIA / AMD / Intel 零膨胀 GPU 监控**：动态 `dlopen("libnvidia-ml.so.1")` + `/sys/class/drm` 采集显卡利用率、显存占用、温度与实时功耗（无显卡机器 0 内存/体积开销）。
- **NVMe / SATA S.M.A.R.T. 寿命监测**：低频非阻塞（`-n standby` 不唤醒休眠盘）采集硬盘健康度、磨损百分比（`wear_pct`）、温度与累计通电时长，支持临界炸盘预警。

### 3. 五视图合一旗舰主题 & 玩家分享套件
- **五大视图一键丝滑切换（支持 View Transitions）**：
  1. **灵动卡片（Bento Grid）**：曜石黑微高光材质、双段内存条（活跃+缓存）、温度胶囊、`public_remark` 标签、30 格 SLA 绿柱与折算剩余价值。
  2. **紧凑横条（Compact Row）**：像素级列对齐高密度横条，单屏掌控 20+ 节点。
  3. **极客表格（Pro Table）**：GPU `scaleX()` 合成层动画 + `memo`，500 节点同屏 60fps 零重排，支持行内展开遥测面板。
  4. **三网延迟与服务矩阵（Latency Matrix）**：TCP / **真 ICMP Ping** / HTTP(S) 状态码、**网络抖动 (`±ms` Jitter)** 与 **SSL 证书剩余天数**色阶热力对比。
  5. **全球实时脉冲地图（World Map）**：矢量世界轮廓投影、国家/地区呼吸光点集群与跨洲动态流光飞线。
- **社交分享双神器**：
  - **2x Retina 超清「小鸡体检 & 剩余价值交易海报」**：前端纯 Canvas 一键生成复制/下载防伪 PNG 出鸡卡；
  - **动态矢量 SVG 状态徽章**（`/api/badge/summary.svg` & `/api/badge/node/{id}.svg`）：一键复制 Markdown / HTML / 论坛签名档 BBCode。

### 4. 企业级安全沙箱、无密码认证 & 多通道分组告警
- **第三方主题内核级隔离**：外部安装的社区主题强制运行于无 `allow-same-origin` 的 `CSP sandbox` 匿名源中（内置透明内存 Storage 垫片），100% 物理阻断窃取后台 Cookie 或备份库。
- **现代认证大满贯**：原生零重依赖支持 **WebAuthn Passkey（TouchID / Windows Hello / YubiKey 无密码登录）**、**TOTP 两步验证（2FA + 一次性恢复码）**、**GitHub OAuth（数字 ID 防抢注绑定）** 与 **通用 OIDC 单点登录**（PocketID / Authentik / Authelia / Keycloak）。
- **多命名通知通道 + 计划维护窗口**：支持创建无限个命名通知渠道，内置 **Telegram、Bark、飞书（支持签名）、钉钉（支持加签）、企业微信、Discord Embed、自定义 Webhook** 七大预设，支持**按节点分组与告警类别精准路由**；支持单机或批量开启**计划维护静默窗口（`🛠️ 维护中`）**。

---

## 快速安装部署

### 1. 部署 Hub 服务端（Linux）
```bash
curl -fsSL https://raw.githubusercontent.com/GSDPGIT/Lee-probe/main/install-hub.sh | sudo sh -s -- --site https://status.example.com
```

### 2. 接入被控端 Agent

**Linux (`systemd` / `OpenRC` / `OpenWrt procd`) / macOS (`launchd`) / FreeBSD (`rc.d`)**：
```bash
curl -fsSL https://raw.githubusercontent.com/GSDPGIT/Lee-probe/main/install.sh | sudo sh -s -- \
  --server https://status.example.com \
  --register <YOUR_BATCH_KEY>
```

**Windows (管理员 PowerShell)**：
```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/GSDPGIT/Lee-probe/main/install.ps1))) -Server "https://status.example.com" -Register "<YOUR_BATCH_KEY>"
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
