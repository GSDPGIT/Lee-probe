import { applyWsFrame, frameText, type Incident, type Node } from "./wsMerge"

export type WorkerCmd =
  | { cmd: "connect"; url: string }
  | { cmd: "disconnect" }
  | { cmd: "seed"; frame: unknown }
  | { cmd: "ingest"; data: string | Blob | ArrayBuffer }

export type WorkerMsg =
  | { type: "frame"; nodes: Node[]; incidents?: Incident[] }
  | { type: "silent" }
  | { type: "close"; everOpened: boolean }

let socket: WebSocket | null = null
let silentTimer: ReturnType<typeof setTimeout> | null = null
let currentNodes: Node[] | null = null
let queue = Promise.resolve()

function closeSocket() {
  if (silentTimer) {
    clearTimeout(silentTimer)
    silentTimer = null
  }
  if (socket) {
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
    socket.close()
    socket = null
  }
}

function emitMerged(rawFrame: unknown) {
  const merged = applyWsFrame(currentNodes, rawFrame)
  currentNodes = merged.nodes
  const msg: WorkerMsg = { type: "frame", nodes: merged.nodes, incidents: merged.incidents }
  self.postMessage(msg)
}

self.onmessage = (e: MessageEvent<WorkerCmd>) => {
  const msg = e.data
  if (!msg || typeof msg !== "object") return

  if (msg.cmd === "disconnect") {
    closeSocket()
    return
  }

  if (msg.cmd === "seed") {
    emitMerged(msg.frame)
    return
  }

  if (msg.cmd === "ingest") {
    queue = queue
      .then(async () => {
        const parsed = JSON.parse(await frameText(msg.data))
        emitMerged(parsed)
      })
      .catch(() => {})
    return
  }

  if (msg.cmd === "connect") {
    closeSocket()
    let everOpened = false
    let opened: WebSocket
    try {
      opened = new WebSocket(msg.url)
    } catch {
      self.postMessage({ type: "close", everOpened: false } satisfies WorkerMsg)
      return
    }
    socket = opened

    const watch = () => {
      if (silentTimer) clearTimeout(silentTimer)
      silentTimer = setTimeout(() => {
        self.postMessage({ type: "silent" } satisfies WorkerMsg)
      }, 10_000)
    }
    watch()

    opened.onopen = () => {
      everOpened = true
      watch()
    }
    opened.onmessage = (ev) => {
      queue = queue
        .then(async () => {
          const parsed = JSON.parse(await frameText(ev.data))
          if (opened.readyState !== WebSocket.OPEN) return
          watch()
          emitMerged(parsed)
        })
        .catch(() => {})
    }
    opened.onerror = () => opened.close()
    opened.onclose = () => {
      if (silentTimer) {
        clearTimeout(silentTimer)
        silentTimer = null
      }
      if (socket === opened) socket = null
      self.postMessage({ type: "close", everOpened } satisfies WorkerMsg)
    }
  }
}
