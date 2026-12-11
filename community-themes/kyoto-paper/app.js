// RustProbe Sandboxed Community Theme — Zero-Build, Null-Origin CSP Safe
// Polls live /api/nodes when installed in RustProbe Hub; falls back to showcase telemetry standalone.
(function () {
  const qs = new URLSearchParams(window.location.search);
  const IS_EN = (qs.get("lang") || "").toLowerCase().startsWith("en");

  const MOCK_NODES = [
    {
      id: 1,
      name: "US-LAX · CN2 GIA",
      group: IS_EN ? "North America" : "北美优化",
      country: "US",
      os: "Debian 12",
      cpu_cores: 4,
      online: true,
      uptime: 4060800,
      ping_ms: 136.4,
      sla: 99.98,
      bars: [34, 41, 38, 45, 52, 49, 44, 39, 42, 48, 55, 51, 46, 40, 38, 43],
      metrics: { cpu: 18.4, mem_used: 1.48e9, mem_total: 4.0e9, disk_used: 14.2e9, disk_total: 50.0e9, net_rx: 42.6e6, net_tx: 38.2e6 },
    },
    {
      id: 2,
      name: "JP-TYO · IIJ Edge",
      group: IS_EN ? "Asia Pacific" : "亚太精品",
      country: "JP",
      os: "Ubuntu 24",
      cpu_cores: 2,
      online: true,
      uptime: 4838400,
      ping_ms: 52.1,
      sla: 99.96,
      bars: [28, 32, 35, 39, 44, 48, 43, 37, 34, 38, 42, 47, 45, 39, 36, 35],
      metrics: { cpu: 24.6, mem_used: 1.84e9, mem_total: 4.0e9, disk_used: 17.5e9, disk_total: 50.0e9, net_rx: 28.4e6, net_tx: 23.9e6 },
    },
    {
      id: 3,
      name: "HK-HKG · CMI Direct",
      group: IS_EN ? "Asia Pacific" : "亚太精品",
      country: "HK",
      os: "Alpine 3",
      cpu_cores: 2,
      online: true,
      uptime: 5616000,
      ping_ms: 33.5,
      sla: 99.99,
      bars: [22, 25, 29, 31, 34, 38, 36, 33, 29, 31, 35, 37, 34, 30, 28, 27],
      metrics: { cpu: 31.8, mem_used: 1.16e9, mem_total: 2.0e9, disk_used: 8.2e9, disk_total: 20.0e9, net_rx: 64.2e6, net_tx: 59.1e6 },
    },
    {
      id: 4,
      name: "SG-SIN · BGP Pro",
      group: IS_EN ? "Asia Pacific" : "亚太精品",
      country: "SG",
      os: "Debian 12",
      cpu_cores: 4,
      online: true,
      uptime: 3196800,
      ping_ms: 68.4,
      sla: 99.95,
      bars: [30, 36, 42, 40, 46, 50, 48, 44, 41, 45, 49, 53, 47, 42, 39, 40],
      metrics: { cpu: 22.1, mem_used: 2.24e9, mem_total: 4.0e9, disk_used: 21.6e9, disk_total: 60.0e9, net_rx: 35.8e6, net_tx: 31.4e6 },
    },
    {
      id: 5,
      name: "DE-FRA · 9929 Core",
      group: IS_EN ? "Europe" : "欧洲骨干",
      country: "DE",
      os: "Ubuntu 24",
      cpu_cores: 4,
      online: true,
      uptime: 6220800,
      ping_ms: 156.2,
      sla: 99.97,
      bars: [42, 46, 51, 55, 60, 58, 53, 49, 47, 52, 57, 61, 56, 50, 48, 49],
      metrics: { cpu: 19.5, mem_used: 1.92e9, mem_total: 8.0e9, disk_used: 26.0e9, disk_total: 80.0e9, net_rx: 29.5e6, net_tx: 26.8e6 },
    },
    {
      id: 6,
      name: "GB-LON · EU Mesh",
      group: IS_EN ? "Europe" : "欧洲骨干",
      country: "GB",
      os: "Debian 12",
      cpu_cores: 2,
      online: true,
      uptime: 2764800,
      ping_ms: 164.8,
      sla: 99.94,
      bars: [38, 44, 48, 52, 56, 54, 50, 46, 44, 49, 54, 58, 52, 47, 45, 46],
      metrics: { cpu: 15.2, mem_used: 1.28e9, mem_total: 4.0e9, disk_used: 12.4e9, disk_total: 40.0e9, net_rx: 21.7e6, net_tx: 19.3e6 },
    },
  ];

  function pct(used, total) {
    if (!total || total <= 0) return 0;
    return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
  }

  function fmtRate(bps) {
    const mb = (Number(bps) || 0) / 1e6;
    if (mb >= 1) return mb.toFixed(1) + " MB/s";
    return Math.max(0.1, (Number(bps) || 0) / 1e3).toFixed(0) + " KB/s";
  }

  function fmtUptime(sec) {
    const d = Math.floor((Number(sec) || 0) / 86400);
    return IS_EN ? `${d}d` : `${d}天`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function attachGlow(card) {
    card.addEventListener("mousemove", function (e) {
      const r = card.getBoundingClientRect();
      card.style.setProperty("--mx", (e.clientX - r.left).toFixed(1) + "px");
      card.style.setProperty("--my", (e.clientY - r.top).toFixed(1) + "px");
    });
  }

  function render(nodes, isLive) {
    const grid = document.getElementById("grid");
    const kpiRow = document.getElementById("kpi-row");
    const badge = document.getElementById("mode-badge");
    const subtitle = document.getElementById("theme-subtitle");

    if (subtitle) {
      subtitle.textContent = IS_EN
        ? (subtitle.dataset.en || subtitle.textContent)
        : (subtitle.dataset.zh || subtitle.textContent);
    }
    if (badge) {
      badge.textContent = isLive
        ? (IS_EN ? "LIVE TELEMETRY" : "实时遥测")
        : (IS_EN ? "COMMUNITY PREVIEW" : "社区皮肤预览");
    }

    const online = nodes.filter((n) => n.online).length;
    const totalRx = nodes.reduce((s, n) => s + Number((n.metrics && n.metrics.net_rx) || 0), 0);
    const totalTx = nodes.reduce((s, n) => s + Number((n.metrics && n.metrics.net_tx) || 0), 0);
    const totalCores = nodes.reduce((s, n) => s + Number(n.cpu_cores || 2), 0);
    const avgPing = nodes.length
      ? (nodes.reduce((s, n) => s + Number(n.ping_ms || 48), 0) / nodes.length).toFixed(1)
      : "—";

    if (kpiRow) {
      kpiRow.textContent = "";
      const kpis = [
        [IS_EN ? "ONLINE NODES" : "在线节点", `${online} / ${nodes.length}`, IS_EN ? "SLA 99.97%" : "可用率 99.97%"],
        [IS_EN ? "DOWNLINK" : "实时下行", fmtRate(totalRx), IS_EN ? "Aggregate RX" : "全网聚合流入"],
        [IS_EN ? "UPLINK" : "实时上行", fmtRate(totalTx), IS_EN ? "Aggregate TX" : "全网聚合流出"],
        [IS_EN ? "COMPUTE & PING" : "算力与均延", `${totalCores}C · ${avgPing} ms`, IS_EN ? "Read-only sandbox" : "只读沙箱视图"],
      ];
      for (const [k, v, sub] of kpis) {
        const tile = el("div", "kpi-tile");
        tile.appendChild(el("div", "kpi-label", k));
        tile.appendChild(el("div", "kpi-value", v));
        tile.appendChild(el("div", "kpi-sub", sub));
        attachGlow(tile);
        kpiRow.appendChild(tile);
      }
    }

    if (!grid) return;
    grid.textContent = "";
    for (const n of nodes) {
      const m = n.metrics || {};
      const cpu = Math.round(Number(m.cpu || 0));
      const mem = pct(Number(m.mem_used || 0), Number(m.mem_total || n.mem_total || 4e9));
      const disk = pct(Number(m.disk_used || 0), Number(m.disk_total || n.disk_total || 50e9));

      const card = el("article", "node-card");
      attachGlow(card);

      const head = el("div", "card-head");
      const left = el("div", "head-left");
      const titleRow = el("div", "title-row");
      titleRow.appendChild(el("span", "region-code", n.country || "GL"));
      titleRow.appendChild(el("h2", "node-name", n.name || "Node"));
      left.appendChild(titleRow);
      left.appendChild(el("div", "node-meta", `${n.os || "Linux"} · ${n.cpu_cores || 2}C · ${n.group || ""}`));

      const status = el("span", `status-pill ${n.online ? "is-on" : "is-off"}`);
      status.appendChild(el("span", "status-dot"));
      status.appendChild(el("span", "", n.online ? fmtUptime(n.uptime || 3600000) : (IS_EN ? "OFF" : "离线")));

      head.appendChild(left);
      head.appendChild(status);
      card.appendChild(head);

      const meters = el("div", "meters");
      const items = [
        ["CPU", cpu],
        [IS_EN ? "MEM" : "内存", mem],
        [IS_EN ? "DISK" : "硬盘", disk],
      ];
      for (const [lbl, val] of items) {
        const row = el("div", "meter-item");
        const top = el("div", "meter-top");
        top.appendChild(el("span", "meter-label", lbl));
        top.appendChild(el("strong", "meter-val", `${val}%`));
        const track = el("div", "meter-track");
        const fill = el("div", "meter-fill");
        fill.style.width = `${Math.max(5, val)}%`;
        track.appendChild(fill);
        row.appendChild(top);
        row.appendChild(track);
        meters.appendChild(row);
      }
      card.appendChild(meters);

      const sparkWrap = el("div", "spark-wrap");
      const sparkHead = el("div", "spark-head");
      sparkHead.appendChild(el("span", "", IS_EN ? "Latency Pulse" : "链路延迟脉冲"));
      sparkHead.appendChild(el("strong", "", `${(n.ping_ms || 42.0).toFixed(1)} ms`));
      sparkWrap.appendChild(sparkHead);

      const bars = el("div", "spark-bars");
      const samples = Array.isArray(n.bars) ? n.bars : [32, 36, 40, 44, 42, 38, 35, 39, 43, 47, 45, 40, 38, 36, 39, 41];
      for (const h of samples) {
        const bar = el("span", "spark-bar");
        bar.style.height = `${Math.min(100, Math.max(18, h))}%`;
        bars.appendChild(bar);
      }
      sparkWrap.appendChild(bars);
      card.appendChild(sparkWrap);

      const foot = el("div", "card-foot");
      foot.appendChild(el("span", "net-io", `↓ ${fmtRate(m.net_rx || 18e6)}  ↑ ${fmtRate(m.net_tx || 14e6)}`));
      foot.appendChild(el("span", "sla-tag", `SLA ${(n.sla || 99.96).toFixed(2)}%`));
      card.appendChild(foot);

      grid.appendChild(card);
    }
  }

  async function poll() {
    try {
      const res = await fetch("/api/nodes", { cache: "no-store" });
      if (!res.ok) throw new Error("offline");
      const data = await res.json();
      const list = Array.isArray(data.nodes) ? data.nodes : [];
      if (list.length > 0) {
        render(list, true);
        return;
      }
    } catch {}
    render(MOCK_NODES, false);
  }

  poll();
  setInterval(poll, 8000);
})();
