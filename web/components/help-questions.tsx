"use client"

import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/react/accordion"
import { ChevronDown } from "lucide-react"
import styles from "./help.module.css"

/** Closed until asked; the browser's own search still finds the answers and opens them. */
export function HelpQuestions({ questions }: { questions: { ask: string; answer: string }[] }) {
  return (
    <Accordion className={styles.faq} multiple hiddenUntilFound>
      {questions.map(({ ask, answer }) => (
        <AccordionItem key={ask} value={ask} className={styles.faqItem}>
          <AccordionHeader className={styles.faqHeading}>
            <AccordionTrigger className={styles.faqAsk}><span>{ask}</span><ChevronDown size={22} aria-hidden="true" /></AccordionTrigger>
          </AccordionHeader>
          <AccordionPanel className={styles.faqPanel}><p>{answer}</p></AccordionPanel>
        </AccordionItem>
      ))}
    </Accordion>
  )
}
