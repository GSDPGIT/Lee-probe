import fs from "node:fs"
import path from "node:path"
import { defineConfig, type Plugin } from "vite"
import preact from "@preact/preset-vite"
import tailwindcss from "@tailwindcss/vite"

/**
 * Emits all `country-flag-icons/3x2/*.svg` as standalone `/assets/flags/<CODE>.svg`
 * static files (never inlined into JS, and zero 25KB URL-map bloat in the entry bundle).
 */
function standaloneFlagsPlugin(): Plugin {
  const flagsDir = path.resolve(import.meta.dirname, "node_modules/country-flag-icons/3x2")
  return {
    name: "standalone-country-flags",
    configureServer(server) {
      server.middlewares.use("/assets/flags/", (req, res, next) => {
        const clean = (req.url || "").split("?")[0].replace(/^\/+/, "")
        if (!/^[\w-]+\.svg$/.test(clean)) return next()
        const full = path.join(flagsDir, clean)
        if (!fs.existsSync(full)) return next()
        res.setHeader("Content-Type", "image/svg+xml")
        res.setHeader("Cache-Control", "public, max-age=86400")
        fs.createReadStream(full).pipe(res)
      })
    },
    generateBundle() {
      if (!fs.existsSync(flagsDir)) return
      for (const file of fs.readdirSync(flagsDir)) {
        if (!file.endsWith(".svg")) continue
        this.emitFile({
          type: "asset",
          fileName: `assets/flags/${file}`,
          source: fs.readFileSync(path.join(flagsDir, file)),
        })
      }
    },
  }
}

export default defineConfig({
  plugins: [
    preact({ reactAliasesEnabled: false }),
    tailwindcss(),
    standaloneFlagsPlugin(),
  ],
  resolve: {
    alias: { "@": import.meta.dirname + "/src" },
  },
  build: {
    target: "es2022",
    cssTarget: ["chrome114", "safari16.4", "firefox115"],
    modulePreload: { polyfill: false },
    chunkSizeWarningLimit: 500,
    assetsInlineLimit: (file) => (/[\\/]country-flag-icons[\\/]/.test(file) ? false : undefined),
  },
  server: {
    proxy: {
      "/api": {
        target: process.env.MONITOR_HUB || "http://127.0.0.1:28080",
        changeOrigin: true,
        ws: true,
      },
    },
  },
})
