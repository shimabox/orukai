// ステータスバーの「返事が要る N」の中身を決める。Orca に依存しないので、素の Node でもテストできる
import { messages, type Locale } from './i18n'
import { needsReply, type Task } from './protocol'

/** 返事が要るセッションを、新しい順に */
export function needsReplyTasks(tasks: Task[]): Task[] {
  return tasks.filter(needsReply).sort((a, b) => b.stateStartedAt - a.stateStartedAt)
}

/**
 * ステータスバーの表示。0件のときも灰色で出す。隠すと、動いていないのか0件なのかが見分けられない
 */
export function statusBarFor(
  tasks: Task[],
  locale: Locale
): { text: string; tooltip: string; tone: 'neutral' | 'warning'; visible: boolean } {
  const m = messages(locale)
  const needs = needsReplyTasks(tasks)
  if (needs.length === 0) return { text: m.statusText(0), tooltip: m.statusNone, tone: 'neutral', visible: true }
  const lines = needs.slice(0, 5).map((t) => `・${t.title || m.untitled}${t.question ? m.question(t.question) : ''}`)
  if (needs.length > 5) lines.push(m.statusMore(needs.length - 5))
  return { text: m.statusText(needs.length), tooltip: `${m.statusSome}\n${lines.join('\n')}`, tone: 'warning', visible: true }
}
