import { progressStatus } from "./approval-progress"
import { brand, cameBack, colors, emailCards, headlineFor, progressName, progressOf, type EmailItem, type EmailItemKind } from "./email-notifications"
import { liffEntryPath } from "./liff-entry"

// One Flex Message for one person: a card for each item, in one design whatever the kind. The facts are the email's, so
// a LINE message never says more than the email does. https://developers.line.biz/en/reference/messaging-api/#flex-message

/** Where the buttons lead: the LIFF app on a phone, and the site itself from LINE on a computer. */
export type LineSite = { origin: string; liffId: string }
type FlexNode = { type: string } & Record<string, unknown>
export type LineMessage = { type: "flex"; altText: string; contents: FlexNode }

/** LINE's own limits: cards in one message, and characters of the text a notification shows. */
const maxCards = 12
const maxAltText = 1500

/** A light band with its name in the darker ink of the same hue, and a button in between. White on each button, and each
 *  ink on its band, keep a contrast of 4.5 or more. */
type Tone = { band: string; ink: string; button: string }
const tones = {
  approve: { band: "#dfedfb", ink: colors.primary, button: "#4079b6" },
  confirm: { band: "#ffeed8", ink: "#8a4b00", button: "#ae6319" },
  send: { band: "#dcf2f1", ink: "#1b666c", button: "#2c808a" },
  good: { band: "#e0f3e6", ink: "#1d6236", button: "#378252" },
  back: { band: "#fde8e9", ink: "#9a343c", button: "#c14f59" },
} satisfies Record<string, Tone>
type Look = { status: string; title: string; tone: Tone }
const approve = (title: string): Look => ({ status: "待您簽核", title, tone: tones.approve })
const confirm = (title: string): Look => ({ status: "待您確認", title, tone: tones.confirm })
const looks: Record<Exclude<EmailItemKind, "progress">, Look> = {
  punch_correction: approve("補打卡申請"), overtime_correction: approve("加班補打卡"), leave: approve("請假申請"),
  leave_cancel: approve("銷假申請"), shift_swap: approve("調班申請"), overtime: approve("加班申請"),
  profile_change: approve("個人資料修改"), roster_approve: approve("單位班表"),
  leave_confirm: confirm("請您代班"), swap_confirm: confirm("請您調班"), leave_cancel_confirm: confirm("銷假，不需代班"),
  roster_send: { status: "待您送出", title: "單位班表", tone: tones.send },
}
/** What waits on the person first, then the news of what they sent. */
const order: Tone[] = [tones.approve, tones.confirm, tones.send]

function lookOf(item: EmailItem): Look {
  if (item.kind !== "progress") return looks[item.kind]
  const progress = progressOf(item)
  return { status: progressStatus(progress).label, title: progressName(progress), tone: cameBack(progress.state) ? tones.back : tones.good }
}

const text = (value: string, extra: object = {}): FlexNode => ({ type: "text", text: value, wrap: true, color: colors.text, ...extra })
const box = (layout: "vertical" | "horizontal", contents: FlexNode[], extra: object = {}): FlexNode => ({ type: "box", layout, contents, ...extra })

function bubble({ status, tone }: Pick<Look, "status" | "tone">, body: FlexNode[], label: string, path: string, site: LineSite): FlexNode {
  return {
    type: "bubble", size: "mega",
    header: box("horizontal", [
      text(brand, { size: "sm", color: tone.ink, gravity: "center", wrap: false, flex: 1 }),
      box("vertical", [text(status, { size: "sm", weight: "bold", color: tone.ink, align: "center", wrap: false })],
        { flex: 0, backgroundColor: "#ffffff", cornerRadius: "20px", paddingTop: "4px", paddingBottom: "4px", paddingStart: "12px", paddingEnd: "12px" }),
    ], { backgroundColor: tone.band, alignItems: "center", paddingAll: "12px", paddingStart: "20px" }),
    body: box("vertical", body, { paddingAll: "20px", paddingTop: "16px", paddingBottom: "8px" }),
    footer: box("vertical", [{
      type: "button", style: "primary", height: "sm", color: tone.button,
      action: { type: "uri", label, uri: `https://liff.line.me/${site.liffId}${liffEntryPath(path, true).slice("/liff".length)}`,
        altUri: { desktop: `${site.origin}${path}` } },
    }], { paddingAll: "20px", paddingTop: "8px" }),
  }
}

/** One item, or one unit's rosters for a month however many members sent theirs. */
function itemBubble(items: EmailItem[], site: LineSite) {
  const [item] = items
  const [card] = emailCards(items)
  const look = lookOf(item)
  const news = item.kind === "progress"
  return bubble(look, [
    text(look.title, { size: "lg", weight: "bold" }),
    // The news of a request goes to the one who sent it, so it does not name them.
    ...(news ? [] : [text(card.who, { size: "md", margin: "xs" })]),
    ...(card.rows.length ? [
      { type: "separator", margin: "lg", color: "#dce7f2" },
      box("vertical", card.rows.map(({ label, value }) => box("horizontal", [
        text(label, { size: "sm", color: colors.muted, flex: 2 }), text(value || "－", { size: "sm", flex: 5 }),
      ], { spacing: "md" })), { spacing: "sm", margin: "lg" }),
    ] : []),
  ], news && cameBack(progressOf(item).state) ? "查看原因" : "開啟這件", card.path, site)
}

/** The LINE message for everything one person is told at once. */
export function composeLineMessage(items: EmailItem[], site: LineSite): LineMessage {
  const groups = new Map<string, EmailItem[]>()
  for (const item of items) {
    const key = item.kind === "roster_send" ? `send:${String(item.details.unitId)}:${String(item.details.month)}` : `item:${item.key}`
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  const place = ([item]: EmailItem[]) => item.kind === "progress" ? order.length : order.indexOf(looks[item.kind].tone)
  const sorted = [...groups.values()].sort((a, b) => place(a) - place(b))
  const shown = sorted.length > maxCards ? sorted.slice(0, maxCards - 1) : sorted
  const left = sorted.length - shown.length
  const bubbles = [...shown.map((group) => itemBubble(group, site)),
    ...(left ? [bubble({ status: "待您處理", tone: tones.approve }, [text(`還有 ${left} 件`, { size: "lg", weight: "bold" })], "開啟人資工作台", "/", site)] : [])]
  return {
    type: "flex",
    altText: headlineFor(items, emailCards(items)).slice(0, maxAltText),
    contents: bubbles.length === 1 ? bubbles[0] : { type: "carousel", contents: bubbles },
  }
}
