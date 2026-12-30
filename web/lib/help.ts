import shots from "./help-shots.json"
import * as topics from "./help-topics"

/** A picture of public/help with its markers, taken by scripts/help-shots; `marks` says what each marker points at. */
export type HelpShot = { name: string; alt: string; marks: string[]; phone?: boolean }

/** `**` marks the words that matter, as in the messages of the other pages. */
export type HelpStep = { title: string; text: string[]; shot?: HelpShot; tip?: string }

export type HelpGuide = {
  title: string
  /** Who the guide is for or what it leads to, in one sentence. */
  summary: string
  steps: HelpStep[]
  questions: { ask: string; answer: string }[]
  open: { href: string; label: string }
}

/** One way of working of a topic that differs by who does it. */
export type HelpRole = { slug: string; title: string; summary: string; units: string; guide: HelpGuide }

export type HelpTopic = {
  slug: string
  title: string
  /** A topic has one or the other: the same guide for everyone, or one for each role. */
  guide?: HelpGuide
  roles?: HelpRole[]
}

export type HelpGroup = { slug: string; title: string; topics: HelpTopic[] }

export type HelpPage = { group: HelpGroup; topic: HelpTopic; role?: HelpRole; guide?: HelpGuide }

const login: HelpGuide = {
  title: "第一次登入與綁定 LINE",
  summary: "系統以 LINE 確認身分，不用另外記帳號密碼。第一次使用時綁定一次即可。",
  steps: [
    {
      title: "開啟人資工作台",
      text: ["在電腦或手機的瀏覽器開啟人資工作台，按「使用 LINE 驗證」。"],
      shot: { name: "login-entry", alt: "人資工作台的登入頁", marks: ["按「使用 LINE 驗證」"] },
    },
    {
      title: "以 LINE 確認身分",
      text: ["電腦會開啟 LINE 的登入頁。**用手機 LINE 掃描畫面上的 QR Code**，或改用電子郵件登入。", "手機會直接開啟 LINE，依畫面指示同意即可。"],
      tip: "院內電腦多人共用，所以電腦每次登入都要重新驗證，用完請按右上角的「登出」。",
    },
    {
      title: "填寫員工資料",
      text: ["第一次使用時，系統會核對您是不是院內員工。輸入的資料只用來核對，不會保存。"],
      shot: { name: "login-match", alt: "手機上的驗證員工身分畫面", phone: true,
        marks: ["輸入身分證字號或居留證號", "選擇西元出生日期", "按「比對員工資料」"] },
      tip: "請在 15 分鐘內完成，最多可以比對 5 次。",
    },
    {
      title: "確認並綁定",
      text: ["核對姓名、員工帳號與所屬單位，**確認是您本人再綁定**。"],
      shot: { name: "login-bind", alt: "手機上的確認 LINE 綁定畫面", phone: true, marks: ["核對姓名、帳號與單位", "按「確認並綁定」"] },
    },
    {
      title: "開始使用",
      text: ["綁定後會進入首頁。之後登入只要做第 1、2 步。"],
      shot: { name: "login-home", alt: "登入後的首頁", marks: ["點卡片開啟各項服務，紅色數字是待處理的件數", "查看個人資訊，或登出"] },
    },
  ],
  questions: [
    { ask: "一直顯示比對不到資料", answer: "請洽人事確認登記的證件號碼與出生日期。連續 5 次比對失敗會暫時鎖定，等這次的 15 分鐘結束後再試。" },
    { ask: "換了手機，要重新綁定嗎？", answer: "LINE 帳號沒有換就不用。換了 LINE 帳號時，請聯絡系統管理者解除原本的綁定，再從第 1 步重新綁定。" },
    { ask: "用到一半被登出了", answer: "連續 30 分鐘沒有操作會自動登出，每次登入最長 4 小時。重新登入即可，已儲存的資料不受影響。" },
  ],
  open: { href: "/", label: "前往人資工作台" },
}

const profile: HelpGuide = {
  title: "修改個人資料",
  summary: "聯絡方式、學歷與證照可以自己提出修改，主管核准後更新。",
  steps: [
    {
      title: "開啟「個人資料」",
      text: ["登入後，在首頁的「個人服務」點「個人資料」。"],
      shot: { name: "profile-open", alt: "首頁的個人服務", marks: ["點「個人資料」"] },
    },
    {
      title: "找到要修改的項目",
      text: ["聯絡方式、學歷、證照各有自己的「修改」，可以分開申請。"],
      shot: { name: "profile-page", alt: "個人資料頁", marks: ["修改手機、電話、分機、電子郵件或地址", "新增、修改或移除學歷", "新增、修改或移除證照", "基本資料與任職資料如需更正，請洽人事"] },
    },
    {
      title: "填寫後送出申請",
      text: ["視窗會帶入目前的資料，改好需要修改的欄位再送出。最下方可以填寫申請說明。"],
      shot: { name: "profile-edit", alt: "修改聯絡方式的視窗", marks: ["輸入新的資料", "按「送出申請」"] },
    },
    {
      title: "查看審核進度",
      text: ["送出後，卡片上會顯示審核的主管。**核准後資料才會更新**，核准前仍顯示原本的內容。"],
      shot: { name: "profile-sent", alt: "聯絡方式卡片上的審核進度", marks: ["目前的狀態與審核的主管", "查看修改前後的內容", "發現填錯時，在核准前取回"] },
    },
  ],
  questions: [
    { ask: "申請被退回了", answer: "卡片上會列出退回的原因。按「修改後重新送出」，上次填寫的內容會自動帶入；不想再申請時，按「取消申請」。" },
    { ask: "找不到我的證照種類", answer: "證照種類由人事維護。清單裡沒有時，請洽人事新增。" },
    { ask: "可以同時改電話和證照嗎？", answer: "可以。不同項目分開審核，同一個項目要等前一件結束才能再申請。" },
  ],
  open: { href: "/profile", label: "前往個人資料" },
}

const rosterOpen = (alt = "首頁的個人服務"): HelpStep => ({
  title: "開啟「班表編輯」",
  text: ["登入後，在首頁的「個人服務」點「班表編輯」。每月 19 日起，下個月的班表還沒送出時，卡片右上角會出現紅色數字。"],
  shot: { name: "roster-open", alt, marks: ["點「班表編輯」"] },
})

const office: HelpGuide = {
  title: "行政人員排班",
  summary: "用「預排班」把整個月的上班日一次排好，再補上休假，送出給主管。",
  steps: [
    rosterOpen(),
    {
      title: "選擇月份，按「批次新增」",
      text: ["先切換到要排的月份。**「批次新增」可以一次排很多天**，不必逐日設定。"],
      shot: { name: "office-month", alt: "班表編輯的月曆", marks: ["切換月份", "按「批次新增」，再按「開始選日期」"] },
    },
    {
      title: "選取上班的日期",
      text: ["按「選取週間」會選好星期一到星期五。再點一次日期可以取消，也可以加選其他日期。"],
      shot: { name: "office-dates", alt: "選取上班日期的月曆", marks: ["選取所有星期一到星期五", "藍框是已選取的日期，再點一次取消", "按「設定班次」"] },
      tip: "「選取週間」也會選到國定假日。月曆上右上角有摺角的是節日，當天休假時請點一下取消。",
    },
    {
      title: "選擇「預排班」與班別",
      text: ["選「預排班」後，再選您的班別，上下班時間會自動帶入。"],
      shot: { name: "office-shift", alt: "批次新增班次的視窗，已選擇預排班", marks: ["選「預排班」", "選擇班別", "按「儲存班次」"] },
    },
    {
      title: "補上休假",
      text: ["再按一次「批次新增」，點選週末與節日，這次選「預排假」。", "要用特休或補休的日子，改選「特休假」或「補休假」，班表核准後會扣除時數，**不用另外請假**。"],
      shot: { name: "office-off", alt: "批次新增班次的視窗，已選擇預排假", marks: ["選「預排假」", "選擇休假種類，旁邊會顯示可休的天數", "按「儲存班次」"] },
    },
    {
      title: "調整個別日期",
      text: ["某一天的時間不同時，在月曆上點那一天修改，只影響當天。"],
      shot: { name: "office-day", alt: "編輯單日班次的視窗", marks: ["目前的班次，可以清為未排", "修改當天的上下班時間", "按「儲存班次」"] },
    },
    {
      title: "送出班表",
      text: ["頁面最下方會顯示已排的天數。確認都排好後，按「送出班表」。"],
      shot: { name: "office-send", alt: "送出班表的區塊", marks: ["已排的天數", "班表會依序經過的簽核主管", "按「送出班表」"] },
    },
    {
      title: "查看簽核進度",
      text: ["送出後可以在同一個位置查看進度。最後一關核准後，班表就會生效。"],
      shot: { name: "office-progress", alt: "班表送出後的進度", marks: ["目前的狀態", "各關主管與進度", "主管還沒送出單位班表前，可以取回修改"] },
    },
  ],
  questions: [
    { ask: "送出後發現排錯了", answer: "主管還沒送出單位班表前，按「取回」修改後再送出。主管已送出時，請主管直接修改，或把您的班表退回。" },
    { ask: "班表生效後，臨時要換班", answer: "請到「請假/調班」申請調班，可以和同仁互換，也可以把班改到自己的休假日。" },
    { ask: "不能選特休假", answer: "可用時數不足 8 小時，或人事還沒設定您的特休時數時不能選。尚未設定時請洽人事。" },
    { ask: "一定要整個月都排好才能送出嗎？", answer: "不用。至少排一天就能送出，沒排的日子由主管安排。" },
  ],
  open: { href: "/roster", label: "前往班表編輯" },
}

const nursing: HelpGuide = {
  title: "護理人員排班",
  summary: "用「預排假」提出想休的日子，其他日子的班別由主管安排。",
  steps: [
    rosterOpen(),
    {
      title: "選擇月份，點想休的日子",
      text: ["切換到要預排的月份，再點月曆上想休的日期。"],
      shot: { name: "nursing-month", alt: "班表編輯的月曆", marks: ["切換月份", "點想休的日期"] },
    },
    {
      title: "選擇「預排假」與休假種類",
      text: ["**「預約休」是預先提出想休的日子**，算在當月的休假天數內，不扣特休或補休。", "「特休假」「補休假」在班表核准後會扣除時數，不用另外請假。"],
      shot: { name: "nursing-off", alt: "新增班次的視窗，已選擇預排假", marks: ["選「預排假」", "選「預約休」，旁邊會顯示本月可休的天數", "或選特休假、補休假，旁邊會顯示可用的時數", "按「儲存班次」"] },
      tip: "一次要排好幾天時，可以用「批次新增」。點選多個日期後，再選一次休假種類就好。",
    },
    {
      title: "送出班表",
      text: ["想休的日子都排好後，到頁面最下方送出。**沒排的日子留白即可**，主管會幫您安排班別。"],
      shot: { name: "nursing-send", alt: "送出班表的區塊", marks: ["已排的天數，不用排滿", "按「送出班表」"] },
    },
    {
      title: "等主管排班",
      text: ["主管會以您送出的休假為底，排好整個單位的班表再送簽核。送出後可以在同一個位置查看進度。"],
      shot: { name: "nursing-progress", alt: "班表送出後的進度", marks: ["目前的狀態", "主管還沒送出單位班表前，可以取回修改"] },
    },
    {
      title: "查看生效的班表",
      text: ["簽核完成後，回到「班表編輯」查看自己和同仁的班。"],
      shot: { name: "nursing-result", alt: "已生效班表的週檢視", marks: ["切換日期，或在月、週之間切換", "各班別的時間", "您的班，標示「我」"] },
    },
  ],
  questions: [
    { ask: "送出後想改休假的日子", answer: "主管還沒送出單位班表前，按「取回」修改後再送出。主管已經送出時，請直接告訴主管。" },
    { ask: "預約休和一般休假差在哪裡？", answer: "兩種都算在當月的休假天數。預約休會讓主管知道這是您特別提出的日子。" },
    { ask: "班表生效後，臨時要換班", answer: "請到「請假/調班」申請調班。對方同意後，再送給主管簽核。" },
    { ask: "不能選特休假或補休假", answer: "可用時數不足 8 小時，或人事還沒設定您的特休時數時不能選。尚未設定時請洽人事。" },
  ],
  open: { href: "/roster", label: "前往班表編輯" },
}

const manager: HelpGuide = {
  title: "主管排班",
  summary: "在一張表上排好整個單位的班，可以自己排，也可以讓系統補滿空白，再送出簽核。",
  steps: [
    {
      title: "開啟「全單位排班」",
      text: ["在首頁點「班表編輯」，切換到要排的月份，再按「全單位排班」。只有負責送出單位班表的主管看得到這個按鈕。"],
      shot: { name: "manager-open", alt: "主管的班表編輯頁", marks: ["按「全單位排班」"] },
    },
    {
      title: "看懂這張表",
      text: ["每一列是一位同仁，每一欄是一天。同仁送出的休假或班別會直接帶入，**不必等全部的人送出就能開始排**。"],
      shot: { name: "manager-sheet", alt: "全單位排班的月表", marks: ["班表的狀態，以及幾位同仁已經送出", "標示「未送」的同仁還沒送出自己的班表", "可以使用的班別", "每位同仁的休假天數、工時、特休與補休時數", "每天白天、小夜、大夜的上班人數"] },
      tip: "拖曳姓名左邊的六個小點可以調整同仁的順序，每個月都會沿用。",
    },
    {
      title: "排入班別或休假",
      text: ["**先點卡片，再點格子**。要連排好幾天時，沿著同一列拖過去即可。也可以直接把卡片拖到格子上。", "排完一種班別後，按 Esc 或再點一次卡片放下。要清空格子時，選「清除」卡片。"],
      shot: { name: "manager-place", alt: "已選取白班並排入五天的月表", marks: ["點選卡片，選取後會變色", "點格子排入，橘框是您改過的格子", "排錯時按「復原」"] },
    },
    {
      title: "調整單日的時間",
      text: ["沒有選取卡片時，點已排的格子可以修改當天的時間或加上備註。有值班的單位，也在這裡加排值班。"],
      shot: { name: "manager-cell", alt: "調整單日班次的視窗", marks: ["修改當天的上下班時間", "需要時填寫備註", "清空這一天", "按「套用」"] },
    },
    {
      title: "設定自動排班的條件",
      text: ["按上方的「自動排班」。第一次使用時，系統會依最近 6 個月的班表帶入建議值，**確認後按「儲存設定」**，之後每個月都會沿用。"],
      shot: { name: "manager-auto-unit", alt: "自動排班的單位設定", marks: ["每個時段需要幾個人，星期與假日可以不同", "連續上班最多幾天、兩班之間至少休息幾小時", "每位同仁可以上哪些班，不參加自動排班的人選「不自動排」", "按「儲存設定」"] },
    },
    {
      title: "讓系統補滿空白",
      text: ["切換到「本月排班」，確認每個人的休假天數後按「開始排班」，大約需要 10 秒。", "**已經排好的格子都會保留**，只補空白的格子。建議先排好一定要固定的班，再自動排班。"],
      shot: { name: "manager-auto-month", alt: "自動排班的本月排班", marks: ["會保留與補排的格數", "調整每個人本月的休假天數", "按「開始排班」"] },
    },
    {
      title: "檢查排班結果",
      text: ["結果會直接填入表中，您可以繼續修改。不滿意時按「復原」，整次結果都會取消。"],
      shot: { name: "manager-auto-done", alt: "自動排班完成後的月表", marks: ["這次排入的格數", "檢查每天的上班人數", "按「儲存」保留進度，其他人還看不到"] },
      tip: "自動排班的結果不會自動儲存，也不會自動送出。",
    },
    {
      title: "處理提醒",
      text: ["人力不足、休假不足、連續上班太多天、兩班間隔太短時，上方會出現提醒，表中也會標示位置。", "**提醒不會擋下儲存或送出**，由您決定要不要調整。"],
      shot: { name: "manager-remind", alt: "出現人力不足提醒的月表", marks: ["提醒的內容與日期", "紅底是人數不足的那一天"] },
    },
    {
      title: "送出簽核",
      text: ["按右上角的「送出簽核」，最後核對一次再確認。還有未排的日子也可以送出，視窗會列出是誰、哪幾天。"],
      shot: { name: "manager-send", alt: "送出全單位班表的視窗", marks: ["班表會依序經過的簽核主管", "按「確認送出」"] },
    },
    {
      title: "被退回時修改重送",
      text: ["上方會變成紅色，並顯示退回的主管與原因。直接在表上修改，再送出一次，同仁不必重新送出。"],
      shot: { name: "manager-returned", alt: "被退回的月表", marks: ["退回的主管與原因", "需要紙本或存檔時，匯出 Excel", "修改後再次送出"] },
    },
  ],
  questions: [
    { ask: "班表生效後還能修改嗎？", answer: "可以。在「全單位排班」修改後重新送出，核准前仍依原本的班表。" },
    { ask: "同仁都自己排好了，還要做什麼？", answer: "開啟「全單位排班」核對內容，沒有問題就直接按「送出簽核」。" },
    { ask: "送出後又有同仁補交", answer: "開啟「全單位排班」核對後再送出一次。新的一份會取代前一份，從下一關主管重新簽核。" },
    { ask: "想請同仁自己改", answer: "到「主管簽核」開啟單位的班表，按姓名前的退回圖示，只退回那一位的班表。" },
    { ask: "顯示班表已在其他地方更新", answer: "表示另一位主管或另一台電腦改過同一張表。按「載入對方的修改，保留我的編輯」，核對後再儲存。" },
    { ask: "可以用手機排班嗎？", answer: "可以，手機橫放比較好操作。先點下方的卡片，再點格子。" },
  ],
  open: { href: "/roster", label: "前往班表編輯" },
}

export const helpGroups: HelpGroup[] = [
  { slug: "start", title: "開始使用", topics: [
    { slug: "login", title: "第一次登入與綁定 LINE", guide: login },
    { slug: "line", title: "加入 LINE 通知", guide: topics.line },
  ] },
  { slug: "personal", title: "個人", topics: [
    { slug: "profile", title: "修改個人資料", guide: profile },
    { slug: "attendance", title: "查打卡紀錄", guide: topics.attendance },
    { slug: "corrections", title: "補打卡", guide: topics.corrections },
  ] },
  { slug: "shifts", title: "班表", topics: [
    { slug: "roster", title: "排班", roles: [
      { slug: "office", title: "行政人員", summary: "自己排好整個月的班，再送給主管", units: "適合上班時間固定、由同仁自己排班的單位", guide: office },
      { slug: "nursing", title: "護理人員", summary: "先提出想休的日子，班別由主管安排", units: "適合輪班、由主管統一排班的單位", guide: nursing },
      { slug: "manager", title: "主管", summary: "排好整個單位的班表，送出簽核", units: "適合負責送出單位班表的主管", guide: manager },
    ] },
    { slug: "leave", title: "請假", guide: topics.leave },
    { slug: "swap", title: "調班", guide: topics.swap },
    { slug: "overtime", title: "加班", guide: topics.overtime },
  ] },
  { slug: "lookup", title: "查詢", topics: [
    { slug: "calendar", title: "全院行事曆", guide: topics.calendar },
    { slug: "org-chart", title: "組織架構", guide: topics.orgChart },
  ] },
  { slug: "management", title: "主管", topics: [
    { slug: "approvals", title: "簽核案件", guide: topics.approvals },
    { slug: "unit-attendance", title: "單位出勤", guide: topics.unitAttendance },
    { slug: "monthly-report", title: "月報與月結", guide: topics.monthlyReport },
  ] },
]

/** The page at /help/<path>, or nothing where there is none. */
export function findGuide(path: string[]): HelpPage | undefined {
  const [slug, roleSlug, ...rest] = path
  if (rest.length) return undefined
  for (const group of helpGroups) for (const topic of group.topics) {
    if (topic.slug !== slug) continue
    if (roleSlug === undefined) return topic.guide || topic.roles ? { group, topic, guide: topic.guide } : undefined
    const role = topic.roles?.find((item) => item.slug === roleSlug)
    return role && { group, topic, role, guide: role.guide }
  }
}

/** Every page with something to read. */
export const helpPaths = () => helpGroups.flatMap((group) => group.topics).flatMap(({ slug, guide, roles }) =>
  [...guide || roles ? [[slug]] : [], ...(roles ?? []).map((role) => [slug, role.slug])])

export type ShotFile = { width: number; height: number; marks: [x: number, y: number, width: number, height: number][] }

/** The size of a picture and where its markers stand, in percent. */
export const shotFile = (name: string) => (shots as unknown as Record<string, ShotFile>)[name]
