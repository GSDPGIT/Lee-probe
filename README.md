# Lee-probe v5.0

<p align="center">
  <strong>极致轻量 · 殿堂级颜值 · 零信任轻运维 · 全平台全维观测与企业编排的终极 Rust 探针</strong>
</p>

<p align="center">
  <code>Rust + Axum + SQLite (Gorilla TSDB + ChaCha20-Poly1305)</code> · <code>CBOR Binary WS</code> · <code>Preact (~29.8 KiB Gzip)</code>
</p>

---

> **致谢与渊源声明**  
> 本项目基于开源项目 **[monitor-probe](https://github.com/monitor-probe)**（`monitor` / `agent` / 官方主题体系，MIT License）进行全量逐行安全审计、内核级零分配与 CBOR/Delta 流压榨、Gorilla 时序块压缩、全平台宿主机深采、零信任 Ed25519 轻运维升级，以及新一代 **Apple / Linear 级超轻量五视图 + 自定义域名公开状态页旗舰主题**重构。

---

## 核心特性矩阵（v5.0 终极完全体）

### 1. 物理极限压榨：内核快路 · CBOR 二进制帧 · Gorilla 块压缩 · Worker 渲染
- **公开页首屏主包仅 ~29.8 KiB Gzip**：采用 **Preact + Web Worker 独立流解码管线 + `OffscreenCanvas` 120Hz 飞线渲染**，多语言包（`zh-CN / en-US / ja-JP`）、状态页订阅器与详情视图全部按需懒加载。
- **双端极致省流（CBOR 二进制心跳 + `/api/ws?delta=1` 增量推送）**：Agent 默认启用字典压缩 **CBOR 二进制帧**（每秒上报仅 ~45–60 Bytes，省流 ~65%）；前端通过双 FNV-1a 指纹 `delta` 增量流省流 **~85%**。
- **Linux `/proc/net/sockstat` O(1) 套接字计数**：20 万并发连接中转机无需扫描 `/proc/net/tcp*`，内核态采集开销降低 **99%**。
- **SQLite Gorilla XOR + Delta-of-Delta 60合1 时序块压缩 + 静态机密信封加密**：分钟级精细历史自动折叠进紧凑 `metric_chunk` 块（磁盘占用锐减 **80%+**，I/O 降 **60 倍**）；全部敏感凭据经 **`ChaCha20-Poly1305`** 独立 `.key` 信封落盘加密。

### 2. 全平台原生服务化探针 & 云主机/Homelab 全维深采
- **全系原生后台服务 & 零命令行密钥**：原生支持 **Linux**（`systemd` / `OpenRC` / **OpenWrt `procd`**）、**Windows**（纯 Win32 C API + `StartServiceCtrlDispatcherW` 原生 SCM 服务）、**macOS**（Mach + `IOKit` + `launchd`）与 **FreeBSD**（`rc.d`）；统一通过 `--env-file` 加载凭据。
- **Docker / GPU / S.M.A.R.T. / Homelab 全覆盖**：支持容器监控、Linux/Windows `NVML` + macOS Apple Silicon `IOKit` GPU、休眠友好型 S.M.A.R.T. 寿命，以及按需开启 **Proxmox VE (`LXC/QEMU`)、NUT/apcupsd `UPS` 不间断电源、ZFS `zpool` 健康度**深采（严守「无硬件不渲染」渐进式铁律）。
- **三网回程路由 · 流媒体/AI 解锁 · 跨境阻断三态定性 · RBL 黑名单 · SSH 防爆破**：自动识别 `CN2 GIA / 9929 / CMIN2` 与 `Netflix / YouTube / ChatGPT / Claude` 解锁；交叉诊断 **「疑似被墙 / 端口阻断 / 真宕机」**、监测发件 IP RBL 黑名单、统计 SSH 爆破拦截数并秒级捕获陌生 IP 登录 `root` 与内核 `oom_kill`。
- **域名 RDAP 到期 · DNS 防劫持断言 · 完整证书链检测 · Push 看门狗**：内置无依赖 RDAP 域名到期天数巡检、UDP DNS 解析一致性校验、TLS 中间证书链完整性检测，以及监控备份/Cron 定时任务的被动心跳 `/api/push/{token}`。

### 3. 零信任 Ed25519 轻运维 & 企业级编排与异地灾备
- **零信任 Ed25519 浏览器签名轻运维（零 WebShell 后门）**：私钥留存浏览器 WebCrypto，Agent 锁定 `--admin-pubkey` 独立验签防重放，安全执行 **Top 15 进程/端口快照、指定容器/服务重启、单机/批量签名自升级**。
- **多用户 RBAC 分权 · 原生 DDNS · GitOps YAML · 加密异地灾备**：支持 `Admin / Operator / Viewer` 子账号与节点分组隔离；节点公网 IP 变更秒级同步 **Cloudflare / DNSPod / 阿里云 DDNS**；支持 **YAML / JSON 声明式配置导入导出**，以及每日自动 `VACUUM INTO` + `ChaCha20-Poly1305` 加密流式备份至 **S3 / Cloudflare R2 / WebDAV / Telegram**。

### 4. 五视图旗舰主题、CNAME 独立状态页、PWA Web Push & iOS 小组件
- **五大实时视图 + CNAME 独立公开状态页 (`/s/<slug>`)**：支持自定义毛玻璃壁纸工坊、多公开状态页绑定独立自定义域名（`Custom CNAME`）、脱敏客户视图、访客自助 Webhook / **原生 VAPID Web Push 锁屏推送** / RSS 订阅、2x Retina 出鸡海报与 **iOS Scriptable 桌面小组件一键生成**。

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
