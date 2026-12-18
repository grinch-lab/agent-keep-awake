import { Plugin } from "@opencode/plugin"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const APP_DIR = process.env.KEEP_AWAKE_APP_DIR || path.join(os.homedir(), ".local", "share", "keep-awake")
const STATE_DIR = process.env.KEEP_AWAKE_STATE_DIR || path.join(os.homedir(), ".local", "state", "keep-awake")
const INSTALL_JSON = path.join(APP_DIR, "install.json")
const PLUGIN_LOG = path.join(APP_DIR, "opencode-plugin.log")
const LEADER_FILE = path.join(STATE_DIR, "opencode-leader.json")

const HEARTBEAT_MS = Number(process.env.KEEP_AWAKE_OPENCODE_HEARTBEAT_MS || 5 * 60 * 1000)
const LEADER_TTL_MS = Number(process.env.KEEP_AWAKE_OPENCODE_LEADER_TTL_MS || 30 * 1000)
const LEADER_TICK_MS = Number(process.env.KEEP_AWAKE_OPENCODE_LEADER_TICK_MS || 5 * 1000)
const SOURCE = "opencode"

let runtime = {
  nodePath: process.env.KEEP_AWAKE_NODE || "node",
  corePath: path.join(APP_DIR, "core.mjs"),
}

try {
  const installed = JSON.parse(fs.readFileSync(INSTALL_JSON, "utf8"))
  if (installed && typeof installed.nodePath === "string" && installed.nodePath) runtime.nodePath = installed.nodePath
  if (installed && typeof installed.corePath === "string" && installed.corePath) runtime.corePath = installed.corePath
} catch {
  // install.json is optional; defaults above are used
}

function log(message: string) {
  try {
    fs.mkdirSync(APP_DIR, { recursive: true })
    try {
      const st = fs.statSync(PLUGIN_LOG)
      if (st.size > 1_000_000) {
        try {
          fs.renameSync(PLUGIN_LOG, PLUGIN_LOG + ".1")
        } catch {
          // ignore rotation errors
        }
      }
    } catch {
      // no log yet
    }
    fs.appendFileSync(PLUGIN_LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // logging must never break the plugin
  }
}

function callCoreAsync(args: string[]) {
  try {
    const child = spawn(runtime.nodePath, [runtime.corePath, ...args], {
      windowsHide: true,
      stdio: "ignore",
    })
    child.on("error", (err) => log(`core spawn error: ${err.message}`))
    child.unref()
  } catch (err: any) {
    log(`core spawn exception: ${err?.message ?? err}`)
  }
}

function callCoreSync(args: string[]) {
  try {
    const result = spawnSync(runtime.nodePath, [runtime.corePath, ...args], {
      windowsHide: true,
      timeout: 5000,
      stdio: "ignore",
    })
    if (result.error) log(`core sync error: ${result.error.message}`)
  } catch (err: any) {
    log(`core sync exception: ${err?.message ?? err}`)
  }
}

type LeaderRecord = { token?: string; instance?: string; ownerPid?: number; library?: string; updatedAt?: number }

function readLeader(): LeaderRecord | null {
  try {
    return JSON.parse(fs.readFileSync(LEADER_FILE, "utf8"))
  } catch {
    return null
  }
}

function writeLeader(record: LeaderRecord) {
  fs.mkdirSync(STATE_DIR, { recursive: true })
  const tmp = `${LEADER_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(record))
  fs.renameSync(tmp, LEADER_FILE)
}

export default Plugin.define({
  id: "keep-awake",
  async setup(ctx) {
    try {
      const version = ctx?.app?.version ?? "unknown"
      const locationKey = String(
        (ctx as any)?.location?.directory ?? (ctx as any)?.location?.project?.id ?? "global",
      )
      const instance = createHash("sha1").update(locationKey).digest("hex").slice(0, 8)
      const token = `${instance}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ownerPid = process.pid
      log(`plugin loaded (opencode ${version}, instance ${instance})`)

      let isLeader = false
      let active = new Set<string>()
      let controller: AbortController | undefined
      let sessionHeartbeat: ReturnType<typeof setInterval> | undefined
      let leaderTimer: ReturnType<typeof setInterval> | undefined

      const leaderIsFresh = (rec: LeaderRecord | null): boolean =>
        Boolean(rec && typeof rec.updatedAt === "number" && Date.now() - rec.updatedAt < LEADER_TTL_MS)

      function tryAcquireLeadership(): boolean {
        try {
          fs.mkdirSync(STATE_DIR, { recursive: true })
          const current = readLeader()
          if (leaderIsFresh(current) && current?.token !== token) return false

          try {
            const fd = fs.openSync(LEADER_FILE, "wx")
            try {
              fs.writeSync(fd, JSON.stringify({ token, instance, ownerPid, library: "opencode", updatedAt: Date.now() }))
            } finally {
              fs.closeSync(fd)
            }
            return true
          } catch (err: any) {
            if (!err || err.code !== "EEXIST") return false
          }

          const again = readLeader()
          if (leaderIsFresh(again) && again?.token !== token) return false
          writeLeader({ token, instance, ownerPid, library: "opencode", updatedAt: Date.now() })
          return true
        } catch (err: any) {
          log(`leader acquire failed: ${err?.message ?? err}`)
          return false
        }
      }

      function refreshLeadership(): boolean {
        try {
          const current = readLeader()
          if (!current || current.token !== token) return false
          writeLeader({ token, instance, ownerPid, library: "opencode", updatedAt: Date.now() })
          return true
        } catch (err: any) {
          log(`leader refresh failed: ${err?.message ?? err}`)
          return false
        }
      }

      function releaseLeadership() {
        try {
          const current = readLeader()
          if (current && current.token === token) fs.unlinkSync(LEADER_FILE)
        } catch {
          // ignore
        }
      }

      function startLeaderTasks() {
        if (isLeader) return
        isLeader = true
        log(`leader acquired (instance=${instance})`)
        active = new Set<string>()
        controller = new AbortController()
        const eventApi: any = (ctx as any)?.event

        if (eventApi && typeof eventApi.subscribe === "function") {
          void (async () => {
            try {
              for await (const event of eventApi.subscribe({ signal: controller!.signal })) {
                const type = event?.type
                if (typeof type !== "string" || !type.startsWith("session.execution.")) continue
                const sid = event?.data?.sessionID ?? event?.data?.sessionId
                if (typeof sid !== "string" || !sid) continue

                if (type === "session.execution.started") {
                  if (!active.has(sid)) {
                    active.add(sid)
                    log(`execution started ${sid} (active=${active.size})`)
                  }
                  callCoreAsync(["acquire", SOURCE, sid])
                } else if (
                  type === "session.execution.succeeded" ||
                  type === "session.execution.failed" ||
                  type === "session.execution.interrupted"
                ) {
                  const had = active.delete(sid)
                  if (had) log(`execution ended ${type} ${sid} (active=${active.size})`)
                  callCoreAsync(["release", SOURCE, sid])
                }
              }
            } catch (err: any) {
              if (controller && !controller.signal.aborted) log(`event loop failed: ${err?.message ?? err}`)
            }
          })()
        } else {
          log("ctx.event.subscribe is not available; watchdog polling will cover active sessions")
        }

        sessionHeartbeat = setInterval(() => {
          if (!isLeader || active.size === 0) return
          log(`heartbeat (active=${active.size})`)
          for (const sid of active) callCoreAsync(["acquire", SOURCE, sid])
        }, HEARTBEAT_MS)
        if (typeof sessionHeartbeat.unref === "function") sessionHeartbeat.unref()
      }

      function stopLeaderTasks(reason: string) {
        if (!isLeader) return
        isLeader = false
        try {
          controller?.abort()
        } catch {
          // ignore
        }
        controller = undefined
        if (sessionHeartbeat) {
          clearInterval(sessionHeartbeat)
          sessionHeartbeat = undefined
        }
        for (const sid of active) callCoreSync(["release", SOURCE, sid])
        active.clear()
        releaseLeadership()
        log(`leader stopped (${reason})`)
      }

      // All OpenCode plugin instances (one per loaded location) share the same server event stream.
      // Elect one leader so events are handled and logged exactly once.
      if (tryAcquireLeadership()) startLeaderTasks()
      else log(`follower (another keep-awake instance is leader, instance=${instance})`)

      leaderTimer = setInterval(() => {
        if (isLeader) {
          if (!refreshLeadership()) stopLeaderTasks("lost leadership")
        } else if (tryAcquireLeadership()) {
          startLeaderTasks()
        }
      }, LEADER_TICK_MS)
      if (typeof leaderTimer.unref === "function") leaderTimer.unref()

      return () => {
        try {
          if (leaderTimer) clearInterval(leaderTimer)
        } catch {
          // ignore
        }
        stopLeaderTasks("plugin unload")
        log(`plugin unloaded (instance=${instance})`)
      }
    } catch (err: any) {
      log(`setup failed: ${err?.stack ?? err}`)
      return undefined
    }
  },
})
