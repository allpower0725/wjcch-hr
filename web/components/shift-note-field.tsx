import { Field, FieldLabel } from "@ui-sdk/react/field"
import { Textarea } from "@ui-sdk/react/textarea"
import { NotebookPen } from "lucide-react"
import { rosterNoteLimit } from "../lib/roster-draft"
import styles from "./roster-draft.module.css"
import dialog from "./shift-dialog.module.css"

export function ShiftNoteField({ note, change }: { note: string; change(note: string): void }) {
  return (
    <Field className={dialog.note}>
      <div className={dialog.noteTitle}>
        <NotebookPen size={20} aria-hidden="true" /><FieldLabel>備註</FieldLabel>
        <span aria-hidden="true">{Array.from(note).length}/{rosterNoteLimit}</span>
      </div>
      <Textarea className={`${styles.note} ${dialog.noteText}`} name="note" value={note} rows={2} autoResize
        maxLength={rosterNoteLimit} placeholder={`選填，例如支援其他單位、指定區域，最多 ${rosterNoteLimit} 字`}
        onChange={(event) => change(event.target.value)} />
    </Field>
  )
}
