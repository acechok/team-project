/**
 * Loopback IPv6 forwarder for the evidence center.
 *
 * Windows resolves `localhost` to `::1` first, and clients without Happy
 * Eyeballs (Python `http.client`, `curl` on some builds) pay a ~2 s SYN
 * timeout when only the IPv4 loopback listens. The shared webserver binds one
 * concrete literal by design — wildcard binds are rejected at load — so this
 * service adds the missing half itself: a raw TCP forwarder on `::1` piping to
 * the IPv4 loopback listener. `::1` never leaves the machine, which keeps the
 * composition's exposure identical to the webserver's own loopback bind.
 * @module loopback-forwarder
 */

import { createServer, connect, type Server, type Socket } from 'node:net'

/** True for concrete IPv4 loopback literals (`127.0.0.1` … `127.255.255.254`). */
export function isIpv4Loopback(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (match === null) return false
  return match.slice(1).every((part) => {
    const value = Number(part)
    return Number.isInteger(value) && value >= 0 && value <= 255
  }) && match[1] === '127'
}

export class LoopbackV6Forwarder {
  private server: Server | undefined

  /**
   * Listen on `::1:port` and pipe every connection to `targetHost:port`.
   * @returns false when the IPv6 loopback port is taken (someone already
   * forwards it, or another instance owns it) — the caller just carries on.
   */
  start(port: number, targetHost: string): Promise<boolean> {
    if (this.server !== undefined) return Promise.resolve(true)
    return new Promise((resolve) => {
      const server = createServer((client: Socket) => {
        const upstream = connect({ host: targetHost, port })
        client.pipe(upstream)
        upstream.pipe(client)
        const drop = () => { client.destroy(); upstream.destroy() }
        client.on('error', drop)
        upstream.on('error', drop)
        client.on('close', drop)
        upstream.on('close', drop)
      })
      // Carrying on is the right response to every failure: the forwarder is
      // an acceleration, never a dependency of the evidence center.
      server.on('error', () => { this.server = undefined; resolve(false) })
      server.listen(port, '::1', () => {
        this.server = server
        resolve(true)
      })
    })
  }

  stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    if (server === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      server.close(() =>{  resolve() })
    })
  }
}
