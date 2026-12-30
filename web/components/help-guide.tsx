import { Fragment, type CSSProperties } from "react"
import { Button } from "@ui-sdk/react/button"
import { ArrowRight, Lightbulb } from "lucide-react"
import { FeatureHeader } from "./feature-header"
import { HelpScene } from "./help-art"
import { HelpPicture } from "./help-picture"
import { HelpQuestions } from "./help-questions"
import { HelpRail } from "./help-rail"
import { PortalLink } from "./loading-state"
import { helpFeature } from "../lib/features"
import { shotFile, type HelpGuide, type HelpPage, type HelpStep } from "../lib/help"
import buttons from "./action-button.module.css"
import styles from "./help.module.css"

/** `**` around the words that matter. */
function Words({ text }: { text: string }) {
  return text.split("**").map((part, index) => index % 2 ? <strong key={index}>{part}</strong> : <Fragment key={index}>{part}</Fragment>)
}

/** The ways of working of one topic, side by side, to change between them. */
function RoleSwitch({ page }: { page: HelpPage }) {
  return (
    <nav className={styles.roles} aria-label={`${page.topic.title}的身分`}>
      {page.topic.roles?.map((role) => (
        <PortalLink key={role.slug} href={`/help/${page.topic.slug}/${role.slug}`} aria-current={role === page.role ? "page" : undefined}>{role.title}</PortalLink>
      ))}
    </nav>
  )
}

function Step({ step, number }: { step: HelpStep; number: number }) {
  const { shot } = step
  const file = shot && shotFile(shot.name)
  // The pictures are taken at 1.5 times their size on a computer and twice on a phone.
  const width = file ? Math.round(file.width / (shot.phone ? 2 : 1.5)) : 0
  return (
    <section id={`step-${number}`} className={styles.step} tabIndex={-1} aria-labelledby={`step-${number}-title`} data-help-stop>
      <h2 id={`step-${number}-title`}><span className={styles.number}>{number}</span>{step.title}</h2>
      <div className={styles.text}>{step.text.map((text) => <p key={text}><Words text={text} /></p>)}</div>
      {shot && file && (
        <div className={styles.show} data-beside={width < 800 ? "" : undefined} data-phone={shot.phone || undefined} style={{ "--shot-width": `${width}px` } as CSSProperties}>
          <HelpPicture name={shot.name} alt={shot.alt} file={file} width={width} eager={number === 1} />
          <ol className={styles.legend}>
            {shot.marks.map((mark) => <li key={mark}><span>{mark}</span></li>)}
          </ol>
        </div>
      )}
      {step.tip && <p className={styles.tip}><Lightbulb size={22} aria-hidden="true" /><span><Words text={step.tip} /></span></p>}
    </section>
  )
}

/** One guide from its first step to its last. */
export function HelpGuideView({ page, guide }: { page: HelpPage; guide: HelpGuide }) {
  const stops = [...guide.steps.map((step, index) => ({ id: `step-${index + 1}`, title: step.title })), { id: "questions", title: "常見問題" }]
  return (
    <div data-line={page.group.slug} className={styles.guide}>
      <FeatureHeader feature={helpFeature} title={guide.title} back="/help" backLabel="返回使用說明" intro={false} />
      <div className={styles.cover}>
        <div className={styles.coverWords}>
          <p className={styles.summary}>{guide.summary}</p>
          {page.role && <><p className={styles.units}>{page.role.units}</p><RoleSwitch page={page} /></>}
        </div>
        <HelpScene name={page.role?.slug ?? page.topic.slug} className={styles.scene} />
      </div>
      <div className={styles.route}>
        <HelpRail stops={stops} />
        <div className={styles.steps}>
          {guide.steps.map((step, index) => <Step key={step.title} step={step} number={index + 1} />)}
          <section id="questions" className={styles.questions} tabIndex={-1} aria-labelledby="questions-title" data-help-stop>
            <h2 id="questions-title">常見問題</h2>
            <HelpQuestions questions={guide.questions.map(({ ask, answer }) => ({ ask, answer }))} />
          </section>
          <div className={styles.end}>
            <Button className={buttons.basic} data-tone="primary" data-fill render={<PortalLink href={guide.open.href} prefetch={false} />}>
              <span>{guide.open.label}</span><ArrowRight size={20} aria-hidden="true" />
            </Button>
            <Button className={buttons.basic} data-tone="neutral" render={<PortalLink href="/help" />}><span>看其他說明</span></Button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Asks who is reading, for a topic each of them does another way. */
export function HelpRoleChoice({ page }: { page: HelpPage }) {
  const { topic, group } = page
  return (
    <div data-line={group.slug} className={styles.guide}>
      <FeatureHeader feature={helpFeature} title={topic.title} back="/help" backLabel="返回使用說明" intro={false} />
      <h2 className={styles.ask}>請選擇您的身分</h2>
      <ul className={styles.choices}>
        {topic.roles?.map((role) => (
          <li key={role.slug}>
            <PortalLink href={`/help/${topic.slug}/${role.slug}`} className={styles.choice}>
              <HelpScene name={role.slug} className={styles.choiceArt} />
              <span className={styles.choiceWords}>
                <strong>{role.title}</strong>
                <span>{role.summary}</span>
                <span className={styles.choiceUnits}>{role.units}</span>
              </span>
            </PortalLink>
          </li>
        ))}
      </ul>
    </div>
  )
}
