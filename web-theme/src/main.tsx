import { render } from "preact"
import { App } from "@/App"
import "@/index.css"

render(<App />, document.getElementById("root")!)

if (
  "serviceWorker" in navigator &&
  (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")
) {
  addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {})
  })
}
