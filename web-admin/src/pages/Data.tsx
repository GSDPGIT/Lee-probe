import { useEffect, useRef, useState } from "react"
import { CloudUpload, Copy, Download, FileCode2, Play, Upload } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"

import { AdvancedFold, ConfirmDialog, copy, Field, Segments, TEXTAREA } from "@/components/common"
import {
  api,
  CHUNK,
  type DbInfo,
  exportGitops,
  type GitopsFormat,
  importGitops,
  triggerRemoteBackup,
  upload,
} from "@/lib/api"
import { bytes } from "@/lib/format"
import { useSettings } from "@/lib/settings"

// The only tables whose row count indicates anything about size, each kind of
// history in both tiers. Every other holds one row per node or per key.
const DB_ROWS: [string, string][] = [
  ["metric", "历史明细"],
  ["metric_hour", "历史小时汇总"],
  ["ping_record", "延迟记录"],
  ["ping_hour", "延迟小时汇总"],
]

function downloadBlob(filename: string, text: string, mime: string) {
  const blob = new Blob([text], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function RemoteBackupFold() {
  const { s, set, save, reload } = useSettings(true)
  const [uploading, setUploading] = useState(false)

  const text = (k: string, fallback = "") => String(s?.[k] ?? fallback)
  const secretHint = (k: string) => (s?.[`${k}_set`] ? "已设置，留空保持不变" : "未设置，加密存储于 Hub")

  const schedule = (["off", "daily", "weekly"].includes(text("backup_schedule"))
    ? text("backup_schedule")
    : "off") as "off" | "daily" | "weekly"
  const target = (["s3", "webdav", "telegram"].includes(text("backup_target"))
    ? text("backup_target")
    : "s3") as "s3" | "webdav" | "telegram"

  const lastAt = Number(s?.backup_last_at ?? 0)
  const lastSuccess = Number(s?.backup_last_success_at ?? 0)
  const lastStatus = text("backup_last_status")
  const lastFilename = text("backup_last_filename")
  const lastTarget = text("backup_last_target")
  const lastSha256 = text("backup_last_sha256")

  async function saveBackupConfig() {
    const rawHour = text("backup_hour", "3").trim()
    const hr = rawHour === "" ? 3 : Number(rawHour)
    if (!Number.isInteger(hr) || hr < 0 || hr > 23) {
      toast.error("自动备份整点时刻需填写 0–23 之间的整数")
      return false
    }
    const patch: Record<string, string> = {
      backup_schedule: schedule,
      backup_hour: String(hr),
      backup_target: target,
      backup_s3_endpoint: text("backup_s3_endpoint").trim(),
      backup_s3_region: text("backup_s3_region").trim(),
      backup_s3_bucket: text("backup_s3_bucket").trim(),
      backup_s3_prefix: text("backup_s3_prefix").trim(),
      backup_s3_access_key: text("backup_s3_access_key").trim(),
      backup_webdav_url: text("backup_webdav_url").trim(),
      backup_webdav_user: text("backup_webdav_user").trim(),
      backup_telegram_chat_id: text("backup_telegram_chat_id").trim(),
    }
    for (const secretKey of [
      "backup_s3_secret_key",
      "backup_webdav_password",
      "backup_telegram_token",
      "backup_passphrase",
    ]) {
      if (typeof s?.[secretKey] === "string" && s[secretKey] !== "") {
        patch[secretKey] = String(s[secretKey])
      }
    }
    return save(patch, "加密异地灾备设置已保存")
  }

  async function runBackupNow() {
    setUploading(true)
    try {
      const res = await triggerRemoteBackup()
      const detail = [
        res.target && `目标 ${res.target.toUpperCase()}`,
        typeof res.bytes === "number" && `大小 ${bytes(res.bytes)}`,
      ]
        .filter(Boolean)
        .join(" · ")
      toast.success(detail ? `异地加密备份上传完成（${detail}）` : "异地加密备份上传完成")
      reload()
    } catch (err) {
      toast.error((err as Error).message)
      reload()
    } finally {
      setUploading(false)
    }
  }

  return (
    <AdvancedFold
      title="定时加密异地灾备 (S3 / Cloudflare R2 / WebDAV / Telegram)"
      summary="自动执行 VACUUM INTO 热快照 → Gzip 压缩 → ChaCha20-Poly1305 加密并上传至远端对象存储或私密频道"
      badge={
        <Badge variant={schedule !== "off" ? "secondary" : "outline"} className="font-normal">
          {schedule === "daily" ? "每日自动" : schedule === "weekly" ? "每周自动" : "手动 / 未启用"}
        </Badge>
      }
      onOpen={reload}
    >
      <div className="grid items-end gap-4 sm:grid-cols-3">
        <Field label="自动备份计划">
          <Segments
            label="异地灾备频率"
            value={schedule}
            onPick={(v) => set("backup_schedule", v)}
            options={[
              { key: "off", label: "关闭定时" },
              { key: "daily", label: "每日" },
              { key: "weekly", label: "每周" },
            ]}
          />
        </Field>
        <Field label="执行整点（0–23 时）">
          <Input
            type="number"
            min={0}
            max={23}
            className="tnum"
            value={text("backup_hour", "3")}
            onChange={(e) => set("backup_hour", e.target.value)}
            placeholder="3"
          />
        </Field>
        <Field label="异地存储目标">
          <Segments
            label="异地存储目标"
            value={target}
            onPick={(v) => set("backup_target", v)}
            options={[
              { key: "s3", label: "S3 / R2" },
              { key: "webdav", label: "WebDAV" },
              { key: "telegram", label: "Telegram" },
            ]}
          />
        </Field>
      </div>

      {target === "s3" && (
        <div className="grid gap-4 rounded-xl border bg-muted/20 p-4 sm:grid-cols-2">
          <Field label="S3 Endpoint" hint="支持 AWS S3、Cloudflare R2、MinIO、B2 等兼容接口">
            <Input
              spellCheck={false}
              value={text("backup_s3_endpoint")}
              onChange={(e) => set("backup_s3_endpoint", e.target.value)}
              placeholder="https://<account>.r2.cloudflarestorage.com"
            />
          </Field>
          <Field label="Region 区域">
            <Input
              spellCheck={false}
              value={text("backup_s3_region")}
              onChange={(e) => set("backup_s3_region", e.target.value)}
              placeholder="auto 或 us-east-1"
            />
          </Field>
          <Field label="Bucket 存储桶名称">
            <Input
              spellCheck={false}
              value={text("backup_s3_bucket")}
              onChange={(e) => set("backup_s3_bucket", e.target.value)}
              placeholder="rustprobe-backups"
            />
          </Field>
          <Field label="路径前缀 Prefix（可选）">
            <Input
              spellCheck={false}
              value={text("backup_s3_prefix")}
              onChange={(e) => set("backup_s3_prefix", e.target.value)}
              placeholder="prod/"
            />
          </Field>
          <Field label="Access Key ID">
            <Input
              spellCheck={false}
              value={text("backup_s3_access_key")}
              onChange={(e) => set("backup_s3_access_key", e.target.value)}
            />
          </Field>
          <Field label="Secret Access Key" hint={secretHint("backup_s3_secret_key")}>
            <Input
              type="password"
              autoComplete="off"
              placeholder={s?.backup_s3_secret_key_set ? "••••••••" : ""}
              value={text("backup_s3_secret_key")}
              onChange={(e) => set("backup_s3_secret_key", e.target.value)}
            />
          </Field>
        </div>
      )}

      {target === "webdav" && (
        <div className="grid gap-4 rounded-xl border bg-muted/20 p-4 sm:grid-cols-2">
          <Field label="WebDAV 目录 URL" className="sm:col-span-2" hint="兼容坚果云、Nextcloud、OpenList / AList 等">
            <Input
              spellCheck={false}
              value={text("backup_webdav_url")}
              onChange={(e) => set("backup_webdav_url", e.target.value)}
              placeholder="https://dav.example.com/remote.php/dav/files/user/backups/"
            />
          </Field>
          <Field label="WebDAV 用户名">
            <Input
              spellCheck={false}
              value={text("backup_webdav_user")}
              onChange={(e) => set("backup_webdav_user", e.target.value)}
            />
          </Field>
          <Field label="WebDAV 密码 / 应用令牌" hint={secretHint("backup_webdav_password")}>
            <Input
              type="password"
              autoComplete="off"
              placeholder={s?.backup_webdav_password_set ? "••••••••" : ""}
              value={text("backup_webdav_password")}
              onChange={(e) => set("backup_webdav_password", e.target.value)}
            />
          </Field>
        </div>
      )}

      {target === "telegram" && (
        <div className="grid gap-4 rounded-xl border bg-muted/20 p-4 sm:grid-cols-2">
          <Field label="Telegram 私密频道 / 会话 Chat ID">
            <Input
              spellCheck={false}
              value={text("backup_telegram_chat_id")}
              onChange={(e) => set("backup_telegram_chat_id", e.target.value)}
              placeholder="-1001234567890"
            />
          </Field>
          <Field label="Bot Token" hint={secretHint("backup_telegram_token")}>
            <Input
              type="password"
              autoComplete="off"
              placeholder={s?.backup_telegram_token_set ? "••••••••" : "123456:ABC-DEF…"}
              value={text("backup_telegram_token")}
              onChange={(e) => set("backup_telegram_token", e.target.value)}
            />
          </Field>
        </div>
      )}

      <Field
        label="异地灾备恢复口令（至少 16 个字符）"
        hint={`${secretHint("backup_passphrase")}；异地备份需要此口令。请在独立密码管理器中保管，恢复时需要此口令`}
      >
        <Input
          type="password"
          autoComplete="new-password"
          placeholder={s?.backup_passphrase_set ? "••••••••（已启用加密口令，留空不变）" : "输入高强度备份加密口令"}
          value={text("backup_passphrase")}
          onChange={(e) => set("backup_passphrase", e.target.value)}
        />
      </Field>

      {(lastAt > 0 || lastStatus || lastSuccess > 0) && (
        <div className="tnum rounded-lg border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
          最近异地灾备状态：
          {lastAt > 0 && <span className="ml-1 text-foreground">{new Date(lastAt * 1000).toLocaleString("zh-CN")}</span>}
          {lastStatus && <span className="ml-2">· {lastStatus}</span>}
          {lastSuccess > 0 && <div className="mt-1">上次成功备份 {new Date(lastSuccess * 1000).toLocaleString("zh-CN")}</div>}
          {lastFilename && <div className="mt-1 break-all">{lastTarget.toUpperCase()} 归档 <code>{lastFilename}</code></div>}
          {lastSha256 && <div className="break-all">SHA-256 <code>{lastSha256}</code></div>}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={saveBackupConfig}>
          保存灾备设置
        </Button>
        <Button size="sm" variant="secondary" disabled={uploading} onClick={runBackupNow}>
          <CloudUpload className="size-4" />
          {uploading ? "正在加密并上传…" : "立即加密上传备份"}
        </Button>
      </div>
    </AdvancedFold>
  )
}

function GitopsFold() {
  const [format, setFormat] = useState<GitopsFormat>("yaml")
  const [content, setContent] = useState("")
  const [exporting, setExporting] = useState<GitopsFormat | "">("")
  const [importing, setImporting] = useState(false)
  const [lastApplied, setLastApplied] = useState<Record<string, number> | null>(null)
  const filePicker = useRef<HTMLInputElement>(null)

  async function handleExport(fmt: GitopsFormat, toEditor = false) {
    setExporting(fmt)
    try {
      const text = await exportGitops(fmt)
      if (toEditor) {
        setFormat(fmt)
        setContent(text)
        toast.success(`已加载当前站点的 ${fmt.toUpperCase()} 声明式配置`)
      } else {
        const mime = fmt === "yaml" ? "text/yaml;charset=utf-8" : "application/json;charset=utf-8"
        downloadBlob(`rustprobe-gitops.${fmt}`, text, mime)
        toast.success(`已导出 rustprobe-gitops.${fmt}`)
      }
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setExporting("")
    }
  }

  async function handleImport() {
    const trimmed = content.trim()
    if (!trimmed) {
      toast.error("请粘贴或选择需要导入的 YAML / JSON 声明式配置内容")
      return
    }
    setImporting(true)
    try {
      const res = await importGitops(format, trimmed)
      setLastApplied(res.applied ?? null)
      const summary = res.applied
        ? Object.entries(res.applied)
            .map(([k, v]) => `${k}: ${v}`)
            .join(", ")
        : ""
      toast.success(summary ? `GitOps 配置已幂等应用（${summary}）` : "GitOps 声明式配置已同步生效")
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setImporting(false)
    }
  }

  return (
    <AdvancedFold
      title="声明式配置 GitOps (YAML / JSON 导入导出)"
      summary="将外观主题配置、拨测任务、域名巡检、心跳看门狗、分身状态页与节点分组元数据脱敏导出（零密钥），支持一键幂等同步"
      badge={<Badge variant="outline" className="font-mono text-[10px] font-normal">YAML / JSON</Badge>}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!!exporting}
            onClick={() => handleExport("yaml")}
          >
            <Download className="size-3.5" />
            {exporting === "yaml" ? "导出中…" : "下载 YAML 配置"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!!exporting}
            onClick={() => handleExport("json")}
          >
            <Download className="size-3.5" />
            {exporting === "json" ? "导出中…" : "下载 JSON 配置"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!!exporting}
            onClick={() => handleExport(format, true)}
          >
            <FileCode2 className="size-3.5" /> 读取当前配置至编辑框
          </Button>
        </div>

        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" onClick={() => filePicker.current?.click()}>
            <Upload className="size-3" /> 从文件载入
          </Button>
          <input
            ref={filePicker}
            type="file"
            accept=".yaml,.yml,.json,text/yaml,application/json,text/plain"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (!file) return
              const isJson = file.name.toLowerCase().endsWith(".json")
              file.text().then((txt) => {
                setFormat(isJson || txt.trimStart().startsWith("{") ? "json" : "yaml")
                setContent(txt)
                toast.success(`已载入文件 ${file.name}`)
              })
            }}
          />
        </div>
      </div>

      <Field
        label="声明式配置内容（幂等 Upsert，不会清空历史监控数据）"
        action={
          <div className="flex items-center gap-2">
            <Segments
              label="GitOps 配置格式"
              value={format}
              onPick={setFormat}
              options={[
                { key: "yaml", label: "YAML" },
                { key: "json", label: "JSON" },
              ]}
            />
            {content.trim() && (
              <Button size="xs" variant="ghost" onClick={() => copy(content, "已复制配置内容")}>
                <Copy className="size-3" /> 复制
              </Button>
            )}
          </div>
        }
      >
        <textarea
          rows={8}
          spellCheck={false}
          className={TEXTAREA}
          placeholder={`# 粘贴导出的 YAML 或 JSON 声明式配置，例如：\nping_tasks:\n  - name: 上海电信\n    kind: tcp\n    target: 203.0.113.1:443\n    interval: 60`}
          value={content}
          onChange={(e) => {
            const v = e.target.value
            setContent(v)
            if (v.trimStart().startsWith("{")) setFormat("json")
          }}
        />
      </Field>

      {lastApplied && (
        <div className="tnum flex flex-wrap items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <span>上次同步结果：</span>
          {Object.entries(lastApplied).map(([k, v]) => (
            <Badge key={k} variant="secondary" className="font-mono text-[10px] font-normal">
              {k}: {v}
            </Badge>
          ))}
        </div>
      )}

      <div>
        <Button size="sm" disabled={importing || !content.trim()} onClick={handleImport}>
          <Play className="size-3.5" />
          {importing ? "校验并同步中…" : "导入并幂等应用 (GitOps Apply)"}
        </Button>
      </div>
    </AdvancedFold>
  )
}

export function Data() {
  const [info, setInfo] = useState<DbInfo | null>(null)
  const [busy, setBusy] = useState("")
  const [confirm, setConfirm] = useState<"vacuum" | null>(null)
  const [pending, setPending] = useState<File | null>(null)
  const [sent, setSent] = useState(0)
  // Closing the dialog stops the upload rather than merely hiding it: restore is
  // the one irreversible action here. Once the last chunk is on its way it can
  // no longer be stopped, and the dialog stays open until the hub answers.
  const abort = useRef<AbortController | null>(null)
  const picker = useRef<HTMLInputElement>(null)

  const load = () => api<DbInfo>("/db").then(setInfo).catch((e: Error) => toast.error(e.message))
  useEffect(() => { load() }, [])

  async function vacuum() {
    setBusy("vacuum")
    try {
      const { pruned, freed } = await api<{ pruned: number; freed: number }>("/db/vacuum", { method: "POST" })
      toast.success(`已清理 ${pruned} 行，回收 ${bytes(freed)}`)
      load()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy("")
      setConfirm(null)
    }
  }

  async function restore(file: File) {
    setBusy("restore")
    setSent(0)
    abort.current = new AbortController()
    try {
      await upload("/db/restore", file, setSent, abort.current.signal)
      toast.success("已恢复，请使用备份中的账号重新登录")
      // Every node, setting and session on the page came from the database just
      // replaced.
      setTimeout(() => location.reload(), 800)
    } catch (e) {
      // Aborting before the last chunk is not a failure: the hub replaces
      // nothing until then, so the original database remains.
      const aborted = (e as Error).name === "AbortError"
      if (aborted) toast.info("已取消，数据库没有改动")
      else toast.error((e as Error).message)
      setBusy("")
    }
    setPending(null)
  }

  // `sent` counts acknowledged chunks, so the last one is in flight from here on.
  const applying = busy === "restore" && !!pending && sent + CHUNK >= pending.size
  if (!info) return null
  const stat = (label: string, value: string, className = "") => (
    <div key={label} className={className}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="tnum mt-0.5 text-sm">{value}</div>
    </div>
  )

  return (
    <div className="space-y-4">
      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">数据库</h3>
          {info.tsdb_compact !== false && (
            <Badge variant="secondary" className="tnum font-normal">
              Gorilla 60合1 时序压缩块：{(info.metric_chunks ?? info.rows?.metric_chunk ?? 0).toLocaleString()}
            </Badge>
          )}
        </div>
        {/* Five columns: the file and the window on one row, the row counts
            on the next. On two columns the free space takes a row of its own, so
            the window and each kind's two tiers still pair up. */}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          {stat("文件大小", bytes(info.size ?? 0))}
          {stat("预写日志", bytes(info.wal ?? 0))}
          {stat("可回收空间", bytes(info.free ?? 0), "col-span-2 sm:col-span-1")}
          {stat("保留天数", `${info.retention ?? 30} 天`)}
          {/* 和保留天数并排：跨度小于保留期是还没攒够，大于保留期就是每小时
              那次 prune 没在跑。 */}
          {stat("历史跨度", info.oldest_ago != null ? `${Math.floor(info.oldest_ago / 86400)} 天` : "—")}
          {DB_ROWS.map(([key, label]) => stat(label, (info.rows?.[key] ?? 0).toLocaleString()))}
          {stat("Gorilla 压缩块", (info.metric_chunks ?? info.rows?.metric_chunk ?? 0).toLocaleString())}
        </div>
        <p className="truncate text-xs text-muted-foreground" title={info.path}>
          <code>{info.path}</code>
        </p>
      </Card>

      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">回收空间</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            清掉超出保留天数的历史，再重建数据库文件把空出来的页还给磁盘（SQLite 的 VACUUM）。重建期间需要约为数据库两倍的空闲磁盘，过程中面板和上报会短暂变慢。
          </p>
        </div>
        <div>
          <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => setConfirm("vacuum")}>
            {busy === "vacuum" ? "回收中…" : "立即回收"}
          </Button>
        </div>
      </Card>

      <Card className="gap-4 p-5">
        <div>
          <h3 className="text-sm font-medium">备份</h3>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            导出的是整个数据库，含节点凭证与登录密码哈希，请当作密钥保管。恢复会用备份文件整体覆盖当前数据，当前节点、设置、历史全部作废，其它设备需要重新登录。
            <br />
            请用这里导出的文件恢复：直接复制 <code>monitor.db</code> 会丢掉预写日志里还没落盘的那部分。
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {/* The browser's own download: the file is streamed straight from
              the response, never held in the page. */}
          <Button size="sm" asChild>
            <a href="/api/db/backup" download>
              <Download /> 导出备份
            </a>
          </Button>
          <Button size="sm" variant="secondary" disabled={!!busy} onClick={() => picker.current?.click()}>
            <Upload /> 导入备份
          </Button>
          <input
            ref={picker}
            type="file"
            accept=".db,application/octet-stream"
            className="hidden"
            onChange={(e) => {
              setPending(e.target.files?.[0] ?? null)
              e.target.value = ""
            }}
          />
        </div>
      </Card>

      <RemoteBackupFold />
      <GitopsFold />

      {confirm === "vacuum" && (
        <ConfirmDialog
          title="回收空间？"
          description="超出保留天数的历史会被删除，然后重建数据库文件。累计流量不受影响。"
          confirmLabel={busy === "vacuum" ? "回收中…" : "开始回收"}
          busy={!!busy}
          onClose={() => setConfirm(null)}
          onConfirm={vacuum}
        />
      )}
      {pending && (
        <ConfirmDialog
          title="用备份覆盖当前数据？"
          description={`将用 ${pending.name}（${bytes(pending.size)}）整体替换当前数据库。当前的节点、设置和历史全部丢失，且无法撤销。`}
          confirmLabel={busy !== "restore" ? "确认恢复" : applying ? "正在校验并恢复…" : `已上传 ${bytes(sent)} / ${bytes(pending.size)}`}
          busy={!!busy}
          locked={applying}
          onClose={() => { abort.current?.abort(); setPending(null) }}
          onConfirm={() => restore(pending)}
        />
      )}
    </div>
  )
}
