import "server-only"

import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import nodemailer from "nodemailer"
import QRCode from "qrcode"
import type { Mailer } from "./email-dispatch"
import { escapeHtml, missingConfigCode, qrContentId } from "./email-notifications"

const senderName = "WJCCH 人資工作台"
const qrOptions = { width: 320, margin: 2 }

/** GMAIL_USER and GMAIL_APP_PASSWORD, the password without the spaces Google shows it with; never logged or returned. */
function gmailAccount() {
  const user = process.env.GMAIL_USER?.trim()
  const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "")
  return user && pass ? { user, pass } : null
}

export const gmailConfigured = () => gmailAccount() !== null

/** Sends through Gmail SMTP with the app password, one connection for the whole check, the home page QR code attached. */
export function gmailMailer(origin: string): Mailer {
  const account = gmailAccount()
  const transport = account ? nodemailer.createTransport({
    host: "smtp.gmail.com", port: 465, secure: true, pool: true, maxConnections: 1, auth: account,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
  }) : null
  let qr: Promise<Buffer> | undefined
  return {
    async verify() {
      if (!transport) throw Object.assign(new Error("Gmail is not configured"), { code: missingConfigCode })
      await transport.verify()
    },
    async send(to, email) {
      if (!transport || !account) throw Object.assign(new Error("Gmail is not configured"), { code: missingConfigCode })
      const content = await (qr ??= QRCode.toBuffer(`${origin}/`, { type: "png", ...qrOptions }))
      const info = await transport.sendMail({
        from: { name: senderName, address: account.user }, to, subject: email.subject, html: email.html, text: email.text,
        attachments: [{ filename: "home-qr.png", content, cid: qrContentId, contentType: "image/png" }],
      })
      return typeof info.messageId === "string" ? info.messageId : null
    },
    close() { transport?.close() },
  }
}

/** Saves each email as an HTML file to look at in a browser, the QR code inline, when no Gmail account is set locally. */
export function outboxMailer(directory: string, origin: string): Mailer {
  let qr: Promise<string> | undefined
  let count = 0
  return {
    async verify() { await mkdir(directory, { recursive: true }) },
    async send(to, email) {
      const image = await (qr ??= QRCode.toDataURL(`${origin}/`, qrOptions))
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "")
      const name = `${stamp}-${++count}.html`
      const header = `<meta name="outbox-to" content="${escapeHtml(to)}">`
      const html = email.html.replace(`cid:${qrContentId}`, image).replace("<meta charset=\"utf-8\">", `<meta charset="utf-8">${header}`)
      await writeFile(join(directory, name), html, "utf8")
      return `outbox:${name}`
    },
  }
}

/** Production sends by Gmail; a developer's machine sends by Gmail only when the variables are set, else to the outbox. */
export function dispatchMailer(mode: "cloud-pilot" | "local", origin: string): Mailer {
  if (mode === "cloud-pilot" || gmailConfigured()) return gmailMailer(origin)
  return outboxMailer(resolve("../.local/email-outbox"), origin)
}
