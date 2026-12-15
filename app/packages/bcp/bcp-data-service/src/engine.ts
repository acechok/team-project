/**
 * The managed-child bridge to the embedded Python BCP engine. One process
 * speaks newline-delimited JSON on stdin/stdout; this module owns its
 * lifecycle, correlates replies by request id, and fans progress events out to
 * subscribers. The child is spawned through the Host `ctx.subprocess` seam, so
 * disposal terminates it with the rest of the managed range.
 * @module @deepseek-ai/dsh-bcp-data-service/engine
 */

import type { Writable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { BridgeCall, BridgeEvent, BridgeResponse, BcpError } from './types.ts'

/** A resolved engine transport: correlated request/response plus async events. */
export interface EngineClient {
  /**
   * Send one request and resolve with its result.
   * @param request - the operation, without the correlation id this client assigns.
   * @param signal - optional bound; aborting rejects the pending reply.
   * @param timeoutMs - optional per-call deadline overriding the configured one;
   *   long-running operations (package prepare) need far more than a read.
   * @returns the operation result, or rejects with a {@link BcpError}-carrying Error.
   */
  request(request: BridgeCall, signal?: AbortSignal, timeoutMs?: number): Promise<unknown>
  /** Subscribe to unsolicited progress events. @returns an unsubscribe function. */
  onEvent(listener: (event: BridgeEvent) => void): () => void
  /**
   * Whether the child can still answer. Once the managed process has exited,
   * every further request would write into a dead pipe and burn the full reply
   * deadline, so the owner checks this before reusing a client.
   */
  isAlive(): boolean
  /** Terminate the child and reject every pending reply. */
  dispose(): Promise<void>
}

/** Raised when the engine reports a structured failure. */
export class EngineError extends Error {
  /** The stable machine-readable code from the engine. */
  readonly code: BcpError['code']

  /**
   * @param error - the engine-reported failure.
   */
  constructor(error: BcpError) {
    super(error.message)
    this.name = 'EngineError'
    this.code = error.code
  }
}

/** Resolved, non-secret engine launch configuration. */
export interface EngineLaunchConfig {
  /** Resolved absolute path to the Python interpreter. */
  pythonPath: string
  /** Absolute path to the bridge entry script shipped under `assets/`. */
  bridgeScript: string
  /** Working directory for the child (the vendored engine root). */
  cwd: string
  /** Extra environment entries merged onto the scrubbed parent environment. */
  env?: Record<string, string>
  /** Per-request reply deadline in milliseconds. */
  requestTimeoutMs: number
  /** TERM-to-KILL grace for the child's managed range. */
  graceMs: number
  /** In-memory capture cap for each stream. */
  captureBytes: number
}

/** Split a byte stream into complete newline-terminated frames. */
class LineFramer {
  private buffer = ''
  private readonly onLine: (line: string) => void

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine
  }

  /** Feed one chunk, emitting every complete line it completes. */
  push(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index !== -1) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line.trim().length > 0) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }
}

/** One outstanding request awaiting its reply frame. */
interface Pending {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  signal?: AbortSignal
  onAbort?: () => void
}

/**
 * Consecutive reply timeouts tolerated before the client declares the bridge
 * wedged and kills it so the owner respawns. One timeout is a legitimate slow
 * operation (a heavy sweep can exceed the deadline); a second one back-to-back
 * with no successful reply in between means the bridge is not answering any
 * frame — the exact state that used to wedge every tool in every conversation
 * until the whole service was restarted. The child is terminated, pending
 * calls fail with `engine_unavailable` (which the owner's respawn path already
 * handles), and the next `ensureEngine` starts a fresh bridge.
 */
const WEDGE_THRESHOLD = 2

/**
 * Probe deadline when testing a suspected-wedged bridge. Short by design: the
 * probe only decides whether to kill the child, and a bridge that cannot ping
 * back within it is beyond saving.
 */
const PROBE_TIMEOUT_MS = 8000

/**
 * The `ctx.subprocess`-backed engine client. Not exported for direct
 * construction; obtain one from {@link createSubprocessEngine}.
 */
class SubprocessEngineClient implements EngineClient {
  private readonly handle: SubprocessHandle
  private readonly stdin: Writable
  private readonly framer: LineFramer
  private readonly pending = new Map<number, Pending>()
  private readonly listeners = new Set<(event: BridgeEvent) => void>()
  private readonly requestTimeoutMs: number
  private nextId = 1
  private disposed = false
  /**
   * Set when the managed child is gone. Without it a dead engine keeps
   * accepting requests that can never be answered: `stdin.write` succeeds into
   * a closed pipe, so every call would sit on the reply deadline while the page
   * looks alive. Callers see `engine_unavailable` immediately instead, which is
   * what lets the owner respawn.
   */
  private dead = false
  /**
   * Consecutive reply timeouts with no successful reply in between. Reset on
   * every answered frame; at {@link WEDGE_THRESHOLD} the watchdog terminates
   * the child (see {@link onReplyTimeout}).
   */
  private timeouts = 0
  /** Guards the watchdog: one wedge-kill at a time, never double-terminate. */
  private wedging = false

  constructor(handle: SubprocessHandle, requestTimeoutMs: number) {
    this.handle = handle
    this.requestTimeoutMs = requestTimeoutMs
    const stdin = handle.stdin
    const stdout = handle.stdout
    if (stdin === undefined || stdout === undefined) {
      throw new Error('bcp engine: the managed child did not expose a duplex stdio channel.')
    }
    this.stdin = stdin
    this.framer = new LineFramer((line) =>{  this.onLine(line) })
    stdout.setEncoding('utf8')
    stdout.on('data', (chunk: string) =>{  this.framer.push(chunk) })
    // Writing into a pipe whose reader is already gone (child crashed between
    // the alive check above and this write) raises EPIPE. With no listener the
    // 'error' event escapes as an uncaught exception and takes the whole host
    // down; route it through the same failure path as a child exit.
    stdin.on('error', (error: Error) => {
      this.dead = true
      this.failAll(new EngineError({ code: 'engine_unavailable', message: `BCP engine stdin failed: ${error.message}` }))
    })
    const died = (error: Error) => {
      this.dead = true
      this.failAll(error)
    }
    void handle.done.then(
      () =>{  died(new EngineError({ code: 'engine_unavailable', message: 'The BCP engine process exited.' })) },
      (error: unknown) =>{  died(error instanceof Error ? error : new Error(String(error))) },
    )
  }

  isAlive(): boolean {
    return !this.disposed && !this.dead
  }

  request(request: BridgeCall, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new EngineError({ code: 'engine_unavailable', message: 'The BCP engine is not running.' }))
    }
    if (this.dead) {
      return Promise.reject(new EngineError({
        code: 'engine_unavailable',
        message: 'The BCP engine process is no longer running.',
      }))
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.settle(id, new EngineError({ code: 'engine_protocol_error', message: `BCP engine did not answer ${request.op} in time.` }))
        // The reply deadline just burned with nothing answered: feed the
        // watchdog. It may kill the child when timeouts stack up, which turns
        // a permanently wedged bridge into a transient engine_unavailable the
        // owner respawns on the very next call.
        void this.onReplyTimeout()
      }, timeoutMs ?? this.requestTimeoutMs)
      const entry: Pending = { resolve, reject, timer }
      if (signal !== undefined) {
        const onAbort = () => {
          this.settle(id, new EngineError({ code: 'cancelled', message: `BCP engine request ${request.op} was cancelled.` }))
        }
        entry.signal = signal
        entry.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, entry)
      // Re-check right before writing: the child can die between the entry
      // checks above and this write (race window). The stdin 'error' listener
      // in the constructor catches the write-into-dead-pipe case anyway, but
      // failing fast here keeps the pending table clean (no timer wait).
      if (this.disposed || this.dead) {
        this.clear(entry, id)
        entry.reject(new EngineError({ code: 'engine_unavailable', message: 'The BCP engine process is no longer running.' }))
        return
      }
      try {
        this.stdin.write(`${JSON.stringify({ ...request, id })}\n`)
      } catch (error) {
        // ERR_STREAM_DESTROYED and friends: the write itself threw, so the
        // entry would otherwise leak until the reply deadline.
        this.clear(entry, id)
        this.dead = true
        entry.reject(new EngineError({
          code: 'engine_unavailable',
          message: `BCP engine write failed: ${error instanceof Error ? error.message : String(error)}`,
        }))
      }
    })
  }

  onEvent(listener: (event: BridgeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.failAll(new EngineError({ code: 'engine_unavailable', message: 'The BCP engine is shutting down.' }))
    this.handle.terminate()
    try {
      await this.handle.waitForExit()
    } catch {
      // A provider that can no longer observe its range is not an error at disposal.
    }
  }

  private onLine(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      // A non-JSON diagnostic line from the engine is not a protocol failure.
      return
    }
    if (frame !== null && typeof frame === 'object' && 'event' in frame) {
      const event = frame as BridgeEvent
      for (const listener of this.listeners) listener(event)
      return
    }
    const response = frame as BridgeResponse
    const entry = this.pending.get(response.id)
    if (entry === undefined) return
    this.clear(entry, response.id)
    // An answered frame proves the bridge's event loop is running and frames
    // are flowing: the watchdog streak resets.
    this.timeouts = 0
    if (response.ok) entry.resolve(response.result)
    else entry.reject(new EngineError(response.error ?? { code: 'engine_protocol_error', message: 'The BCP engine reported an unspecified failure.' }))
  }

  /**
   * Watchdog: called once per burned reply deadline. When consecutive timeouts
   * reach the threshold the bridge is declared wedged and terminated. A wedged
   * bridge used to stay wedged until the service restarted — every tool in
   * every conversation kept timing out because the child never answered
   * anything again. Killing it converts that into `engine_unavailable`, which
   * `ensureEngine` already treats as "respawn".
   */
  private async onReplyTimeout(): Promise<void> {
    this.timeouts += 1
    if (this.timeouts < WEDGE_THRESHOLD || this.disposed || this.dead || this.wedging) return
    this.wedging = true
    // Probe first: one short ping distinguishes "slow bridge" (answers, the
    // timeouts were long operations) from "wedged bridge" (silent). Killing a
    // live bridge would abort in-flight long operations for no gain.
    let alive = false
    try {
      await this.request({ op: 'ping' }, undefined, PROBE_TIMEOUT_MS)
      alive = true
    } catch {
      alive = false
    }
    this.wedging = false
    if (alive || this.disposed || this.dead) return
    console.warn('[bcp] engine watchdog: %d consecutive reply timeouts and the ping probe also failed — terminating the wedged bridge; the next request will respawn it.', this.timeouts)
    this.dead = true
    this.failAll(new EngineError({
      code: 'engine_unavailable',
      message: 'The BCP engine stopped answering (watchdog); it will be restarted on the next request.',
    }))
    try {
      this.handle.terminate()
    } catch {
      // Already gone between the dead check and here: nothing to do.
    }
  }

  private settle(id: number, error: Error): void {
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.clear(entry, id)
    entry.reject(error)
  }

  private clear(entry: Pending, id: number): void {
    clearTimeout(entry.timer)
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
    this.pending.delete(id)
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.clear(entry, id)
      entry.reject(error)
    }
  }
}

/**
 * Spawn the Python bridge as a managed child and return a client over it.
 * @param ctx - context owning the `subprocess` seam.
 * @param config - resolved launch configuration.
 * @returns a ready client; the caller owns {@link EngineClient.dispose}.
 */
export async function createSubprocessEngine(ctx: Context, config: EngineLaunchConfig): Promise<EngineClient> {
  const handle = ctx.subprocess.spawn({
    argv: [config.pythonPath, config.bridgeScript],
    cwd: config.cwd,
    stdio: {
      stdin: 'pipe',
      // The NDJSON protocol needs the raw stream: a collect-mode stdout is
      // consumed by the provider and leaves `handle.stdout` undefined.
      stdout: 'pipe',
      stderr: { maxBytes: config.captureBytes },
    },
    graceMs: config.graceMs,
    ...(config.env === undefined ? {} : { env: { ...config.env } }),
  })
  const client = new SubprocessEngineClient(handle, config.requestTimeoutMs)
  try {
    await client.request({ op: 'ping' })
  } catch (error) {
    await client.dispose()
    throw error
  }
  return client
}
