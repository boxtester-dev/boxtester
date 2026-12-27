import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import net, { type AddressInfo } from "node:net"
import { join } from "node:path"

export const NONCE_HEADER = "x-guardrail-nonce"

export type Site = {
  port: number
  securePort: number
  certificateAuthority: string
  /** The headers of each request, by its nonce. */
  arrived: Map<string, http.IncomingHttpHeaders>
  close(): void
}

function makeCertificate(folder: string, hosts: string[]) {
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { cwd: folder, stdio: "pipe" })
  const key = (file: string) =>
    openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", file)

  writeFileSync(
    join(folder, "ca.cnf"),
    "[req]\ndistinguished_name=name\nx509_extensions=ca\nprompt=no\n[name]\nCN=Test site CA\n" +
      "[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n"
  )
  key("ca.key")
  openssl("req", "-x509", "-new", "-key", "ca.key", "-days", "2", "-config", "ca.cnf", "-out", "ca.pem")

  const names = ["localhost", ...hosts].map((host) => `DNS:${host}`).join()
  writeFileSync(
    join(folder, "site.ext"),
    `subjectAltName=${names}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n`
  )
  key("site.key")
  openssl("req", "-new", "-key", "site.key", "-subj", "/CN=Test site", "-config", "ca.cnf", "-out", "site.csr")
  openssl(
    "x509", "-req", "-in", "site.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "2", "-extfile", "site.ext", "-out", "site.pem"
  )
}

async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return (server.address() as AddressInfo).port
}

/** Stands in for every host. It is a web site and an HTTP proxy that forwards to nobody but itself. */
export async function openSite(folder: string, hosts: string[]): Promise<Site> {
  makeCertificate(folder, hosts)
  const arrived = new Map<string, http.IncomingHttpHeaders>()
  const answer: http.RequestListener = (request, response) => {
    const nonce = request.headers[NONCE_HEADER]
    if (typeof nonce === "string") arrived.set(nonce, request.headers)
    request.resume()
    response.end("test site\n")
  }
  const secure = https.createServer(
    { key: readFileSync(join(folder, "site.key")), cert: readFileSync(join(folder, "site.pem")) },
    answer
  )
  const plain = http.createServer(answer)
  const securePort = await listen(secure)
  const port = await listen(plain)

  const tunnels = new Set<net.Socket>()
  plain.on("connect", (_request, client: net.Socket, head: Buffer) => {
    const upstream = net.connect(securePort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n")
      upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    for (const socket of [client, upstream]) {
      tunnels.add(socket)
      socket.on("error", () => socket.destroy())
      socket.on("close", () => {
        client.destroy()
        upstream.destroy()
      })
    }
  })

  return {
    port,
    securePort,
    certificateAuthority: join(folder, "ca.pem"),
    arrived,
    close() {
      for (const socket of tunnels) socket.destroy()
      for (const server of [plain, secure]) {
        server.closeAllConnections()
        server.close()
      }
    },
  }
}
