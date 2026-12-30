import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { HelpGuideView, HelpRoleChoice } from "../../../components/help-guide"
import { HelpShell } from "../../../components/help-shell"
import { findGuide } from "../../../lib/help"

export async function generateMetadata({ params }: PageProps<"/help/[...path]">): Promise<Metadata> {
  const page = findGuide((await params).path)
  return page ? { title: `${page.guide?.title ?? page.topic.title}｜使用說明` } : {}
}

export default async function HelpTopicPage({ params }: PageProps<"/help/[...path]">) {
  const page = findGuide((await params).path)
  if (!page) notFound()
  return <HelpShell>{page.guide ? <HelpGuideView page={page} guide={page.guide} /> : <HelpRoleChoice page={page} />}</HelpShell>
}
