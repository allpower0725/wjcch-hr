"use client"

import { useRef, type ComponentProps } from "react"
import { NumberInputControl } from "@ui-sdk/react/number-input"

/** The field of every number input: entering it selects the number, so that typing replaces it. */
export function NumberControl({ onFocus, onClick, ...props }: ComponentProps<typeof NumberInputControl>) {
  const entered = useRef(false)
  return <NumberInputControl {...props}
    onFocus={(event) => { onFocus?.(event); entered.current = false; event.currentTarget.select() }}
    onClick={(event) => {
      onClick?.(event)
      // The press puts the caret where it lands. Only the next one may place it, and a dragged selection stays.
      const field = event.currentTarget
      if (!entered.current && field.selectionStart === field.selectionEnd) field.select()
      entered.current = true
    }} />
}
