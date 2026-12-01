# Lee-probe

<p align="center">
  <strong>极致轻量 · 殿堂级颜值 · 全维观测的下一代 Rust 服务器探针</strong>
</p>

<p align="center">
  <code>Rust + Axum + SQLite (WAL)</code> · <code>Preact + Tailwind v4</code> · <code>单二进制零配置部署</code>
</p>

---

> **致谢与渊源声明**  
> 本项目基于开源项目 **[monitor-probe](https://github.com/monitor-probe)**（`monitor` / `agent` / 官方主题体系，MIT License）进行了全量逐行代码安全审计、内核级零分配性能压榨、全维观测与阈值告警扩展，以及新一代 **Apple / Linear 级超轻量四视图合一旗舰主题**重构。向原作者精湛克制的系统工程设计致以诚挚敬意！

---

## 核心进化亮点（对比上游原版）

### 1. 极致省资源与高并发内核调优
- **公开页前端包体积直降 ~90%**：移除臃肿的 `recharts`、`radix-ui` 与 `tailwind-merge`，基于 **Preact + 自研零依赖响应式时序图表引擎** 重构内置旗舰主题，公开页整包体积从原版 **678 KB** 压缩至 **~55 KB 级（< 22 KB Gzip）**，弱网秒开。
- **Hub 读写锁彻底解耦（修复千人围观击穿批量写事务）**：在内存中维护 `RwLock` 级 `setting` 与活跃 `session` 高速缓存，使观众 WebSocket 流每 2 秒的状态校验实现 **0 磁盘 I/O、0 写锁抢占**，彻底恢复 `Db::batched()` 1 秒合并提交威力；升级 **4 连接 SQLite 只读连接池** 并启用 `mmap_size = 64MB` + `temp_store = MEMORY`。
- **Agent 稳态零堆分配热路径**：补齐 Agent 端 `4 KiB` WebSocket 读写缓冲（立省 ~160 KiB RSS）；固化开机常量 `boot_id` 与静态硬件指纹；将 `/proc/meminfo` 解析重写为栈字节扫描、`/proc/stat` 仅读首行缓冲、进程计数改用 `rustix::fs::Dir` 原始字节遍历、网卡拓扑按 `ifindex` 缓存，消除每秒数百次短命堆分配；纯 IP 拨测走快路径跳过 `musl` 阻塞线程。

### 2. 安全架构全面加固
- **第三方主题内核级沙箱隔离**：对外部安装的社区主题自动注入无 `allow-same-origin` 的 `Content-Security-Policy: sandbox` 匿名源隔离头与透明内存 Storage 垫片，从浏览器内核层 **100% 阻断恶意/被投毒第三方主题借用同源 Cookie 静默接管 `/admin` 后台或窃取整库备份**。
- **安装脚本与网络边界加固**：修复 `install.sh` 在 OpenRC（Alpine）环境下未校验注册返回 Token 导致的潜在 Root 命令执行风险（废除 `. $ENV_FILE`，改用严格白名单解析）；默认拦截 `tcp_ping` / `http` 探测内网与回环地址（防侧信道端口扫描，可通过 `--allow-private-ping` 显式开启）；修复 `Throttle` 限流表上限防 IPv6 泛洪 OOM；将 Argon2 哈希移入 `spawn_blocking` 防单核卡顿；拦截 `https -> http` 重定向降级盲 SSRF。

### 3. Apple / Linear 级四视图合一旗舰默认主题
- **四视图一键丝滑切换（支持 View Transitions）**：
  1. **灵动卡片（Bento Grid）**：1px 顶部微高光内描边、磨砂深空暗色材质、圆角真实 SVG 国旗、呼吸在线灯。
  2. **紧凑横条（Compact Row）**：专为手机端与 50+ 节点玩家打造的高密度单屏视图。
  3. **极客表格（Pro Table）**：基于 GPU `transform: scaleX()` 合成层动画与细粒度 `memo`，500 台服务器同屏 60fps 零重排卡顿。
  4. **三网延迟与服务矩阵（Latency Matrix）**：横向对比全网节点三网延迟、丢包率色阶、HTTP 状态码与 **SSL 证书剩余有效天数**。
- **MJJ / 运维刚需视觉组件全配齐**：
  - **Uptime Kuma 同款 30 格 SLA 可用性绿柱 + 30 天在线率百分比（如 `99.98%`）**（首屏直出，零额外请求）；
  - **多币种汇率自动换算「剩余价值（Remaining Value）」**、续费周期徽章、全站月均持有成本统计与流量重置倒计时；
  - **`public_remark` 公开备注胶囊标签自动渲染**（支持 `|` 或 `·` 分隔，如 `CN2 GIA · DMIT · 原生IP`）；
  - **四图十字准星同步联动 + 多彩三网延迟曲线 + 底部珊瑚红丢包热力柱**；
  - **零闪白（Zero-FOUC）亮色 / 暗色 / 跟随系统三态切换** + 全站 100% `tabular-nums` 等宽防抖数字 + `/` 快捷键即时搜索与多维排序。

### 4. 全维观测、HTTP/SSL 证书监控与多维阈值告警
- **更丰富的硬件与系统观测**：新增采集 **CPU/SoC 硬件温度 (`temp`)**、**邻居超售抢占率 (`cpu_steal`) & `cpu_iowait`**、**活跃/可回收缓存双段内存 (`mem_cached`)**、**分挂载点独立磁盘容量明细 (`disks[]`)**、**物理块设备读写吞吐速率 (`disk_read`/`disk_write`)**；精准修正 **ZFS ARC 缓存与多 Dataset 容量、Btrfs 去重、Docker/K8s cgroup v2 容器限额** 以及 `ProtectHome=read-only` 独立 `/home` 分区统计。
- **主动 HTTP/HTTPS 探测与零额外依赖 SSL 证书监控**：内置纯 Rust ASN.1 DER X.509 证书有效期解析器，支持探测 HTTP 状态码、响应体关键词断言，并自动追踪 **HTTPS 证书到期剩余天数**。
- **多维迟滞防抖阈值告警**：除离线、月流量、账单到期与面板登录提醒外，新增 **CPU 持续高负载、内存高占用、总盘或任一单分区爆满、探测连续丢包、SSL 证书即将过期** 五大告警维度，内置持续周期确认与回落恢复通知。
- **全功能管理后台升级**：`Nodes` 主表新增实时负载/温度/网速列、**私有节点实时详情与历史图表监控弹窗**、圆角 SVG 国旗以及**复选框多选批量操作栏**；原生支持 `systemd`、`OpenRC`（Alpine）与 **`OpenWrt (procd)`** 软路由一键安装！

---

## 仓库目录结构（Monorepo）

```text
Lee-probe/
├── hub/             # Rust 服务端 (Axum + SQLite WAL + 内嵌静态资源预压)
├── agent/           # Linux 轻量探针端 (单线程 Tokio + 零堆分配采集 + TCP/HTTP/TLS 拨测)
├── web-theme/       # 内置旗舰公开页主题 (Preact + Tailwind v4 + 四视图合一 + 自研联动图表)
├── web-admin/       # 管理后台面板 (含实时负载抽屉、批量操作、HTTP/SSL 探测与阈值告警配置)
├── preview/         # 本地全功能模拟数据预览服务器
├── scripts/         # 端到端联调测试脚本 (e2e.sh)
├── install-hub.sh   # Hub 一键安装/升级脚本 (systemd 最小权限沙箱)
├── install.sh       # Agent 一键安装/批量注册脚本 (支持 systemd / OpenRC / OpenWrt procd)
└── Dockerfile       # FROM scratch 极小静态多架构容器镜像
```

---

## 本地构建与开发指南

### 1. 环境准备
- **Node.js** `>= 22` & `npm`
- **Rust** `stable` 工具链（Linux `musl` 静态构建推荐使用 `cross`）

### 2. 一键构建全栈产物

```bash
# 1. 构建旗舰公开页主题
cd web-theme && npm ci && npm run build && cd ..

# 2. 构建管理后台面板
cd web-admin && npm ci && npm run build && cd ..

# 3. 编译 Hub 与 Agent 生产二进制 (自动执行 Brotli/Gzip 静态资源预压缩嵌入)
cargo build --release --workspace
```

编译产物位于：
- 服务端：`target/release/monitor-hub`
- 探针端：`target/release/monitor-agent`

### 3. 本地预览旗舰主题（Mock 数据模式）

```bash
cd web-theme
npm run dev
```

---

## 快速部署

### 部署 Hub 服务端
```bash
curl -fsSL https://raw.githubusercontent.com/GSDPGIT/Lee-probe/main/install-hub.sh | sudo sh -s -- --site https://status.example.com
```
> 默认监听 `127.0.0.1:3000` 并开启 `systemd` 严格文件系统沙箱隔离，首次启动将在日志中打印一次性管理员应急密码，配合 Caddy / Nginx 反向代理并开启 HTTPS 即可访问 `/admin` 管理面板。

### 接入被控端 Agent（支持 Debian / Ubuntu / CentOS / Arch / Alpine OpenRC / OpenWrt 软路由）
登录管理面板 `/admin/install` 复制单机安装命令或开启限时批量注册窗口：
```bash
curl -fsSL https://raw.githubusercontent.com/GSDPGIT/Lee-probe/main/install.sh | sudo sh -s -- \
  --server https://status.example.com \
  --register <YOUR_BATCH_KEY>
```

---

## 开源许可

本项目采用 [MIT License](./LICENSE) 开源，完整保留上游 [monitor-probe](https://github.com/monitor-probe) 版权声明。
