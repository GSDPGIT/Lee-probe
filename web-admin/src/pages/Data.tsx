import { useCallback, useEffect, useRef, useState } from "react"
import { CloudUpload, Copy, Download, FileCode2, Play, Upload } from "lucide-react"
import { toast } from "sonner"

import { AdvancedFold, ConfirmDialog, copy, Field, Segments, TEXTAREA } from "@/components/common"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { api, CHUNK, type DbInfo, exportGitops, type GitopsFormat, importGitops, triggerRemoteBackup, upload } from "@/lib/api"
import { bytes } from "@/lib/format"
import { useSettings } from "@/lib/settings"
import { downloadBlobFile, formatTs } from "@/pages/shared/PagePrimitives"

type BackupSchedule = "off" | "daily" | "weekly"
type BackupTarget = "s3" | "webdav" | "telegram"

type TargetFieldSpec = {
  key: string
  label: string
  hint?: string
  placeholder?: string
  secret?: boolean
  span2?: boolean
}

const BACKUP_TARGET_FIELDS: Record<BackupTarget, readonly TargetFieldSpec[]> = {
  s3: [
    { key: "backup_s3_endpoint", label: "S3 Endpoint", hint: "支持 AWS S3、Cloudflare R2、MinIO、B2 等兼容接口", placeholder: "https://<account>.r2.cloudflarestorage.com" },
    { key: "backup_s3_region", label: "Region 区域", placeholder: "auto 或 us-east-1" },
    { key: "backup_s3_bucket", label: "Bucket 存储桶名称", placeholder: "rustprobe-backups" },
    { key: "backup_s3_prefix", label: "路径前缀 Prefix（可选）", placeholder: "prod/" },
    { key: "backup_s3_access_key", label: "Access Key ID" },
    { key: "backup_s3_secret_key", label: "Secret Access Key", secret: true },
  ],
  webdav: [
    { key: "backup_webdav_url", label: "WebDAV 目录 URL", hint: "兼容坚果云、Nextcloud、OpenList / AList 等", placeholder: "https://dav.example.com/remote.php/dav/files/user/backups/", span2: true },
    { key: "backup_webdav_user", label: "WebDAV 用户名" },
    { key: "backup_webdav_password", label: "WebDAV 密码 / 应用令牌", secret: true },
  ],
  telegram: [
    { key: "backup_telegram_chat_id", label: "Telegram 私密频道 / 会话 Chat ID", placeholder: "-1001234567890" },
    { key: "backup_telegram_token", label: "Bot Token", placeholder: "123456:ABC-DEF…", secret: true },
  ],
}

const BACKUP_PLAIN_KEYS = [
  "backup_s3_endpoint",
  "backup_s3_region",
  "backup_s3_bucket",
  "backup_s3_prefix",
  "backup_s3_access_key",
  "backup_webdav_url",
  "backup_webdav_user",
  "backup_telegram_chat_id",
] as const

const BACKUP_SECRET_KEYS = [
  "backup_s3_secret_key",
  "backup_webdav_password",
  "backup_telegram_token",
  "backup_passphrase",
] as const

const HISTORY_TABLES: readonly [key: string, label: string][] = [
  ["metric", "历史明细"],
  ["metric_hour", "历史小时汇总"],
  ["ping_record", "延迟记录"],
  ["ping_hour", "延迟小时汇总"],
]

const SCHEDULE_LABELS: Record<BackupSchedule, string> = {
  off: "手动 / 未启用",
  daily: "每日自动",
  weekly: "每周自动",
}

function RemoteBackupFold() {
  const { s, set, save, reload } = useSettings(true)
  const [uploading, setUploading] = useState(false)

  const val = (key: string, fallback = "") => String(s?.[key] ?? fallback)
  const isSecretSet = (key: string) => Boolean(s?.[`${key}_set`])
  const secretHint = (key: string) => (isSecretSet(key) ? "已设置，留空保持不变" : "未设置，加密存储于 Hub")

  const rawSchedule = val("backup_schedule")
  const schedule: BackupSchedule = rawSchedule === "daily" || rawSchedule === "weekly" ? rawSchedule : "off"
  const rawTarget = val("backup_target")
  const target: BackupTarget = rawTarget === "webdav" || rawTarget === "telegram" ? rawTarget : "s3"

  const lastAt = Number(s?.backup_last_at ?? 0)
  const lastOkAt = Number(s?.backup_last_success_at ?? 0)
  const lastStatus = val("backup_last_status")
  const lastFile = val("backup_last_filename")
  const lastTarget = val("backup_last_target")
  const lastSha = val("backup_last_sha256")

  async function submitConfig() {
    const rawHour = val("backup_hour", "3").trim()
    const hourNum = rawHour === "" ? 3 : Number(rawHour)
    if (!Number.isInteger(hourNum) || hourNum < 0 || hourNum > 23) {
      toast.error("自动备份整点时刻需填写 0–23 之间的整数")
      return false
    }
    const patch: Record<string, string> = {
      backup_schedule: schedule,
      backup_hour: String(hourNum),
      backup_target: target,
    }
    for (const key of BACKUP_PLAIN_KEYS) patch[key] = val(key).trim()
    for (const key of BACKUP_SECRET_KEYS) {
      if (typeof s?.[key] === "string" && s[key] !== "") patch[key] = String(s[key])
    }
    return save(patch, "加密异地灾备设置已保存")
  }

  async function triggerNow() {
    setUploading(true)
    try {
      const res = await triggerRemoteBackup()
      const meta = [
        res.target && `目标 ${res.target.toUpperCase()}`,
        typeof res.bytes === "number" && `大小 ${bytes(res.bytes)}`,
      ]
        .filter(Boolean)
        .join(" · ")
      toast.success(meta ? `异地加密备份上传完成（${meta}）` : "异地加密备份上传完成")
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      reload()
      setUploading(false)
    }
  }

  return (
    <AdvancedFold
      title="定时加密异地灾备 (S3 / Cloudflare R2 / WebDAV / Telegram)"
      summary="自动执行 VACUUM INTO 热快照 → Gzip 压缩 → ChaCha20-Poly1305 加密并上传至远端对象存储或私密频道"
      badge={
        <Badge variant={schedule !== "off" ? "secondary" : "outline"} className="font-normal">
          {SCHEDULE_LABELS[schedule]}
        </Badge>
      }
      onOpen={reload}
    >
      <div className="grid items-end gap-4 sm:grid-cols-3">
        <Field label="自动备份计划">
          <Segments
            label="异地灾备频率"
            value={schedule}
            onPick={(next) => set("backup_schedule", next)}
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
            value={val("backup_hour", "3")}
            onChange={(e) => set("backup_hour", e.target.value)}
            placeholder="3"
          />
        </Field>
        <Field label="异地存储目标">
          <Segments
            label="异地存储目标"
            value={target}
            onPick={(next) => set("backup_target", next)}
            options={[
              { key: "s3", label: "S3 / R2" },
              { key: "webdav", label: "WebDAV" },
              { key: "telegram", label: "Telegram" },
            ]}
          />
        </Field>
      </div>

      <div className="grid gap-4 rounded-xl border bg-muted/20 p-4 sm:grid-cols-2">
        {BACKUP_TARGET_FIELDS[target].map((spec) => (
          <Field
            key={spec.key}
            label={spec.label}
            hint={spec.secret ? secretHint(spec.key) : spec.hint}
            className={spec.span2 ? "sm:col-span-2" : ""}
          >
            <Input
              type={spec.secret ? "password" : "text"}
              autoComplete={spec.secret ? "off" : undefined}
              spellCheck={spec.secret ? undefined : false}
              placeholder={spec.secret && isSecretSet(spec.key) ? "••••••••" : spec.placeholder ?? ""}
              value={val(spec.key)}
              onChange={(e) => set(spec.key, e.target.value)}
            />
          </Field>
        ))}
      </div>

      <Field
        label="异地灾备恢复口令（至少 16 个字符）"
        hint={`${secretHint("backup_passphrase")}；异地备份需要此口令。请在独立密码管理器中保管，恢复时需要此口令`}
      >
        <Input
          type="password"
          autoComplete="new-password"
          placeholder={isSecretSet("backup_passphrase") ? "••••••••（已启用加密口令，留空不变）" : "输入高强度备份加密口令"}
          value={val("backup_passphrase")}
          onChange={(e) => set("backup_passphrase", e.target.value)}
        />
      </Field>

      {(lastAt > 0 || lastStatus || lastOkAt > 0) && (
        <div className="tnum rounded-lg border bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
          最近异地灾备状态：
          {lastAt > 0 && <span className="ml-1 text-foreground">{formatTs(lastAt)}</span>}
          {lastStatus && <span className="ml-2">· {lastStatus}</span>}
          {lastOkAt > 0 && <div className="mt-1">上次成功备份 {formatTs(lastOkAt)}</div>}
          {lastFile && (
            <div className="mt-1 break-all">
              {lastTarget.toUpperCase()} 归档 <code>{lastFile}</code>
            </div>
          )}
          {lastSha && (
            <div className="break-all">
              SHA-256 <code>{lastSha}</code>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={submitConfig}>
          保存灾备设置
        </Button>
        <Button size="sm" variant="secondary" disabled={uploading} onClick={triggerNow}>
          <CloudUpload className="size-4" />
          {uploading ? "正在加密并上传…" : "立即加密上传备份"}
        </Button>
      </div>
    </AdvancedFold>
  )
}

function GitopsFold() {
  const [fmt, setFmt] = useState<GitopsFormat>("yaml")
  const [draft, setDraft] = useState("")
  const [exporting, setExporting] = useState<GitopsFormat | "">("")
  const [applying, setApplying] = useState(false)
  const [appliedStats, setAppliedStats] = useState<Record<string, number> | null>(null)
  const uploadRef = useRef<HTMLInputElement>(null)

  async function runExport(targetFmt: GitopsFormat, loadIntoEditor = false) {
    setExporting(targetFmt)
    try {
      const payload = await exportGitops(targetFmt)
      if (loadIntoEditor) {
        setFmt(targetFmt)
        setDraft(payload)
        toast.success(`已加载当前站点的 ${targetFmt.toUpperCase()} 声明式配置`)
      } else {
        const mime = targetFmt === "yaml" ? "text/yaml;charset=utf-8" : "application/json;charset=utf-8"
        downloadBlobFile(`rustprobe-gitops.${targetFmt}`, payload, mime)
        toast.success(`已导出 rustprobe-gitops.${targetFmt}`)
      }
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setExporting("")
    }
  }

  async function runImport() {
    const clean = draft.trim()
    if (!clean) {
      toast.error("请粘贴或选择需要导入的 YAML / JSON 声明式配置内容")
      return
    }
    setApplying(true)
    try {
      const res = await importGitops(fmt, clean)
      setAppliedStats(res.applied ?? null)
      const detail = res.applied
        ? Object.entries(res.applied)
            .map(([k, v]) => `${k}: ${v}`)
            .join(", ")
        : ""
      toast.success(detail ? `GitOps 配置已幂等应用（${detail}）` : "GitOps 声明式配置已同步生效")
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setApplying(false)
    }
  }

  const exportButtons: { fmt: GitopsFormat; label: string }[] = [
    { fmt: "yaml", label: "YAML" },
    { fmt: "json", label: "JSON" },
  ]

  return (
    <AdvancedFold
      title="声明式配置 GitOps (YAML / JSON 导入导出)"
      summary="将外观主题配置、拨测任务、域名巡检、心跳看门狗、分身状态页与节点分组元数据脱敏导出（零密钥），支持一键幂等同步"
      badge={<Badge variant="outline" className="font-mono text-[10px] font-normal">YAML / JSON</Badge>}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {exportButtons.map((btn) => (
            <Button
              key={btn.fmt}
              size="sm"
              variant="outline"
              disabled={Boolean(exporting)}
              onClick={() => runExport(btn.fmt)}
            >
              <Download className="size-3.5" />
              {exporting === btn.fmt ? "导出中…" : `下载 ${btn.label} 配置`}
            </Button>
          ))}
          <Button size="sm" variant="ghost" disabled={Boolean(exporting)} onClick={() => runExport(fmt, true)}>
            <FileCode2 className="size-3.5" /> 读取当前配置至编辑框
          </Button>
        </div>

        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" onClick={() => uploadRef.current?.click()}>
            <Upload className="size-3" /> 从文件载入
          </Button>
          <input
            ref={uploadRef}
            type="file"
            accept=".yaml,.yml,.json,text/yaml,application/json,text/plain"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (!file) return
              const isJson = file.name.toLowerCase().endsWith(".json")
              file.text().then((body) => {
                setFmt(isJson || body.trimStart().startsWith("{") ? "json" : "yaml")
                setDraft(body)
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
              value={fmt}
              onPick={setFmt}
              options={[
                { key: "yaml", label: "YAML" },
                { key: "json", label: "JSON" },
              ]}
            />
            {draft.trim() && (
              <Button size="xs" variant="ghost" onClick={() => copy(draft, "已复制配置内容")}>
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
          value={draft}
          onChange={(e) => {
            const next = e.target.value
            setDraft(next)
            if (next.trimStart().startsWith("{")) setFmt("json")
          }}
        />
      </Field>

      {appliedStats && (
        <div className="tnum flex flex-wrap items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/5 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
          <span>上次同步结果：</span>
          {Object.entries(appliedStats).map(([k, v]) => (
            <Badge key={k} variant="secondary" className="font-mono text-[10px] font-normal">
              {k}: {v}
            </Badge>
          ))}
        </div>
      )}

      <div>
        <Button size="sm" disabled={applying || !draft.trim()} onClick={runImport}>
          <Play className="size-3.5" />
          {applying ? "校验并同步中…" : "导入并幂等应用 (GitOps Apply)"}
        </Button>
      </div>
    </AdvancedFold>
  )
}

export function Data() {
  const [db, setDb] = useState<DbInfo | null>(null)
  const [task, setTask] = useState<"" | "vacuum" | "restore">("")
  const [askVacuum, setAskVacuum] = useState(false)
  const [restoreFile, setRestoreFile] = useState<File | null>(null)
  const [uploadedBytes, setUploadedBytes] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const refresh = useCallback(() => {
    api<DbInfo>("/db")
      .then(setDb)
      .catch((err: Error) => toast.error(err.message))
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  async function runVacuum() {
    setTask("vacuum")
    try {
      const res = await api<{ pruned: number; freed: number }>("/db/vacuum", { method: "POST" })
      toast.success(`已清理 ${res.pruned} 行，回收 ${bytes(res.freed)}`)
      refresh()
    } catch (err) {
      toast.error((err as Error).message)
    } finally {
      setTask("")
      setAskVacuum(false)
    }
  }

  async function runRestore(file: File) {
    setTask("restore")
    setUploadedBytes(0)
    abortRef.current = new AbortController()
    try {
      await upload("/db/restore", file, setUploadedBytes, abortRef.current.signal)
      toast.success("已恢复，请使用备份中的账号重新登录")
      setTimeout(() => location.reload(), 800)
    } catch (err) {
      if ((err as Error).name === "AbortError") toast.info("已取消，数据库没有改动")
      else toast.error((err as Error).message)
      setTask("")
    }
    setRestoreFile(null)
  }

  if (!db) return null

  const finalizing = task === "restore" && Boolean(restoreFile) && uploadedBytes + CHUNK >= (restoreFile?.size ?? 0)
  const chunkCount = (db.metric_chunks ?? db.rows?.metric_chunk ?? 0).toLocaleString()
  const statCells: { label: string; value: string; className?: string }[] = [
    { label: "文件大小", value: bytes(db.size ?? 0) },
    { label: "预写日志", value: bytes(db.wal ?? 0) },
    { label: "可回收空间", value: bytes(db.free ?? 0), className: "col-span-2 sm:col-span-1" },
    { label: "保留天数", value: `${db.retention ?? 30} 天` },
    { label: "历史跨度", value: db.oldest_ago != null ? `${Math.floor(db.oldest_ago / 86400)} 天` : "—" },
    ...HISTORY_TABLES.map(([key, label]) => ({
      label,
      value: (db.rows?.[key] ?? 0).toLocaleString(),
    })),
    { label: "Gorilla 压缩块", value: chunkCount },
  ]

  return (
    <div className="space-y-4">
      <Card className="gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">数据库</h3>
          {db.tsdb_compact !== false && (
            <Badge variant="secondary" className="tnum font-normal">
              Gorilla 60合1 时序压缩块：{chunkCount}
            </Badge>
          )}
        </div>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          {statCells.map((cell) => (
            <div key={cell.label} className={cell.className}>
              <div className="text-xs text-muted-foreground">{cell.label}</div>
              <div className="tnum mt-0.5 text-sm">{cell.value}</div>
            </div>
          ))}
        </div>
        <p className="truncate text-xs text-muted-foreground" title={db.path}>
          <code>{db.path}</code>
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
          <Button size="sm" variant="secondary" disabled={Boolean(task)} onClick={() => setAskVacuum(true)}>
            {task === "vacuum" ? "回收中…" : "立即回收"}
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
          <Button size="sm" asChild>
            <a href="/api/db/backup" download>
              <Download /> 导出备份
            </a>
          </Button>
          <Button size="sm" variant="secondary" disabled={Boolean(task)} onClick={() => fileRef.current?.click()}>
            <Upload /> 导入备份
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".db,application/octet-stream"
            className="hidden"
            onChange={(e) => {
              setRestoreFile(e.target.files?.[0] ?? null)
              e.target.value = ""
            }}
          />
        </div>
      </Card>

      <RemoteBackupFold />
      <GitopsFold />

      {askVacuum && (
        <ConfirmDialog
          title="回收空间？"
          description="超出保留天数的历史会被删除，然后重建数据库文件。累计流量不受影响。"
          confirmLabel={task === "vacuum" ? "回收中…" : "开始回收"}
          busy={Boolean(task)}
          onClose={() => setAskVacuum(false)}
          onConfirm={runVacuum}
        />
      )}

      {restoreFile && (
        <ConfirmDialog
          title="用备份覆盖当前数据？"
          description={`将用 ${restoreFile.name}（${bytes(restoreFile.size)}）整体替换当前数据库。当前的节点、设置和历史全部丢失，且无法撤销。`}
          confirmLabel={
            task !== "restore"
              ? "确认恢复"
              : finalizing
                ? "正在校验并恢复…"
                : `已上传 ${bytes(uploadedBytes)} / ${bytes(restoreFile.size)}`
          }
          busy={Boolean(task)}
          locked={finalizing}
          onClose={() => {
            abortRef.current?.abort()
            setRestoreFile(null)
          }}
          onConfirm={() => runRestore(restoreFile)}
        />
      )}
    </div>
  )
}
