import { createChange, createReorder, definePrimitive, type ChangeDetails, type ReorderDraft, type ReorderMessage,
  type ReorderReason } from "@ui-sdk/core"

type ServiceGridOptions = {
  order?: string[]
  defaultOrder?: string[]
  onOrderChange?: (order: string[], details: ChangeDetails<ReorderReason>) => void
}

/** A finger or pen picks a card up after holding still this long, so a tap still opens it and a swipe still scrolls. */
const holdDelay = 450
const holdTolerance = 10

const message = ({ type, label, position, total }: ReorderMessage) =>
  type === "grab" ? `已拿起「${label}」，第 ${position} 個，共 ${total} 個。用方向鍵移動，按空白鍵放下，按 Esc 取消。`
  : type === "move" ? `「${label}」，第 ${position} 個，共 ${total} 個。`
  : type === "drop" ? `「${label}」已放在第 ${position} 個，共 ${total} 個。`
  : `「${label}」已放回第 ${position} 個。`

/**
 * 首頁排序: a grid of service links someone can rearrange. A mouse drags a card at once; a finger or pen holds it first.
 * The keyboard picks the focused card up with Space and moves it with the arrows, while Enter still opens it.
 */
const serviceGrid = definePrimitive({
  name: "service-grid",
  options: { order: "list", defaultOrder: "list", onOrderChange: "callback" },
  controlled: ["order"],
  state: (options: ServiceGridOptions) => ({
    order: options.order ?? options.defaultOrder ?? [],
    moving: null as ReorderDraft | null,
  }),
  sync: (options) => (options.order === undefined ? {} : { order: options.order }),
  api: (context) => {
    const change = createChange(context)
    const reorder = createReorder(context, {
      slot: "item",
      key: "order",
      draft: "moving",
      set: (value, details) => change("order", value, details),
      orientation: () => "grid",
      preview: true,
      createAutoScroll: { edge: 56, speed: 14 },
      label: (key) => context.props<{ title?: string }>("item", key)?.title,
      message,
    })

    let hold: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined
    const stopHold = () => {
      if (hold) clearTimeout(hold.timer)
      hold = undefined
    }
    context.onDestroy(stopHold)

    return {
      reorder,
      move: (key: string, index: number) => reorder.move(key, index),
      pointerdown(event: PointerEvent, key: string, el: HTMLElement) {
        if (event.button !== 0 || !event.isPrimary) return
        if (event.pointerType === "mouse") {
          reorder.pointerdown(event, key)
          return
        }
        stopHold()
        hold = {
          x: event.clientX,
          y: event.clientY,
          timer: setTimeout(() => {
            hold = undefined
            el.setAttribute("data-held", "")
            reorder.pointerdown(event, key)
          }, holdDelay),
        }
      },
      keydown(event: KeyboardEvent, key: string) {
        if (event.key === "Enter" && !context.store.get().moving) return
        reorder.keydown(event, key)
      },
      bindTouchHold(el: HTMLElement) {
        let release: ReturnType<typeof setTimeout> | undefined
        const held = () => el.hasAttribute("data-held")
        const move = (event: PointerEvent) => {
          if (hold && Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > holdTolerance) stopHold()
        }
        const end = () => {
          stopHold()
          if (held()) release = setTimeout(() => el.removeAttribute("data-held"), 400)
        }
        // Once held, the finger drags the card instead of scrolling the page, and the press opens nothing.
        const touchmove = (event: TouchEvent) => {
          if (held()) event.preventDefault()
        }
        const contextmenu = (event: Event) => {
          if (hold || held()) event.preventDefault()
        }
        const click = (event: MouseEvent) => {
          if (!held()) return
          event.preventDefault()
          event.stopPropagation()
          clearTimeout(release)
          el.removeAttribute("data-held")
        }
        el.addEventListener("pointermove", move)
        el.addEventListener("pointerup", end)
        el.addEventListener("pointercancel", end)
        el.addEventListener("touchmove", touchmove, { passive: false })
        el.addEventListener("contextmenu", contextmenu)
        el.addEventListener("click", click, true)
        return () => {
          clearTimeout(release)
          el.removeEventListener("pointermove", move)
          el.removeEventListener("pointerup", end)
          el.removeEventListener("pointercancel", end)
          el.removeEventListener("touchmove", touchmove)
          el.removeEventListener("contextmenu", contextmenu)
          el.removeEventListener("click", click, true)
        }
      },
    }
  },
  slots: (slot) => ({
    root: slot<{}, { order: string[]; moving: string | null }>({
      state: (state, { api }) => ({ order: api.reorder.order(state), moving: state.moving?.key ?? null }),
    }),
    item: slot<{ value: string; title: string; about?: string }>({
      // `about` is the id of what the card is for, heard before how to move it.
      props: { value: "string", title: "string", about: "string" },
      attrs: (state, part) => ({
        draggable: "false",
        "aria-describedby": [part.props.about, `${part.id}-hint`].filter(Boolean).join(" "),
        "data-grabbed": part.api.reorder.moving(state, part.key) ? "" : undefined,
        "data-dragging": part.api.reorder.dragging(state, part.key) ? "" : undefined,
      }),
      on: {
        keydown: (event, { api, key }) => api.keydown(event as KeyboardEvent, key),
        pointerdown: (event, { api, key, el }) => {
          if (el) api.pointerdown(event as PointerEvent, key, el)
        },
      },
      bind: (el, part) => {
        const cleanups = [part.api.reorder.bind(el, part), part.api.bindTouchHold(el)]
        return () => cleanups.forEach((cleanup) => cleanup())
      },
    }),
    hint: slot({
      attrs: (_state, part) => ({ id: `${part.id}-hint` }),
    }),
  }),
  agent: { actions: ["move"] },
})

export { serviceGrid, type ServiceGridOptions }
