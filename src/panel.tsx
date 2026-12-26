// すべてのワークスペースのエージェントのセッションを状態ごとに並べ、押すとそのセッションのタブへ移る。
import {
  atom,
  env,
  Badge,
  Box,
  Callout,
  Collapsible,
  EmptyState,
  IconButton,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import { messages, resolveLocale, type Messages } from './i18n'
import { needsReply, type AgentInfo, type Task } from './protocol'
import { loadTargets, StartForm } from './start'

/** Orca の表示言語の辞書。描くたびに読むので、Orca の言語を変えると次に描くときに変わる */
function m(): Messages {
  return messages(resolveLocale(env.locale))
}

const tasks = atom<Task[] | null>(null)
/** 対応するエージェント。一覧と一緒にワーカーから受け取る */
const agents = atom<AgentInfo[]>([])
const failedWorkspaces = atom(0)
const error = atom<string | null>(null)
/** 待機中（1日より前）の欄を開いているか。パネルを開き直しても覚えておく */
const oldOpen = atom('oldOpen', false, { persist: 'plugin' })
/** 待機中（1日以内）の欄を開いているか。初めは開いておく */
const recentOpen = atom('recentOpen', true, { persist: 'plugin' })

/** 畳める欄と、開いているかを覚える入れ物 */
const COLLAPSIBLE = { recent: recentOpen, old: oldOpen } as const

type Group = { id: string; label: keyof Pick<Messages, 'groupNeeds' | 'groupWorking' | 'groupRecent' | 'groupOld'>; match: (task: Task, now: number) => boolean; tone: Tone; icon: IconName }

/** 待機中のセッションを「最近」と「それより前」に分ける境目 */
export const RECENT_MS = 24 * 60 * 60 * 1000

const idle = (t: Task) => t.state === 'done' && !needsReply(t)

const GROUPS: Group[] = [
  { id: 'needs', label: 'groupNeeds', match: needsReply, tone: 'warning', icon: 'bell' },
  { id: 'working', label: 'groupWorking', match: (t) => t.state === 'working', tone: 'accent', icon: 'activity' },
  // 人は直近のセッションを触ることが多いので、1 日以内のものは開いたまま並べる
  { id: 'recent', label: 'groupRecent', match: (t, now) => idle(t) && now - t.stateStartedAt <= RECENT_MS, tone: 'neutral', icon: 'pause' },
  { id: 'old', label: 'groupOld', match: (t, now) => idle(t) && now - t.stateStartedAt > RECENT_MS, tone: 'neutral', icon: 'pause' }
]

let refreshing = false
let again = false
let timers: ReturnType<typeof setTimeout>[] = []

/**
 * 状態が変わってから取り直すまでの間（ミリ秒）。変化はまとめて届くので、少し待ってから取り直す。
 * 返答を出し終えた知らせは、エージェントが最後の返答を会話記録に書き終える前に届くことがある。
 * そのときは 1 つ前の返答を読んでしまうので、間をおいてもう一度取り直す。
 */
export const REFRESH_DELAYS_MS = [400, 3000, 10000]

/**
 * 見えている間、これごとに取り直す。返答を出し終えても、裏で動かしたコマンドが残っていると Orca は
 * working のままで、状態の変化が届かない。会話記録の変化は知らせがないので、ここで拾う
 */
export const POLL_MS = 30000

export async function refresh(): Promise<void> {
  // 取り込み中に来た変化は、終わってから 1 回だけ取り直す
  if (refreshing) {
    again = true
    return
  }
  refreshing = true
  try {
    const answer = await plugin.request('tasks.list', undefined, { timeoutMs: 60000 })
    set(tasks, answer.tasks)
    set(agents, answer.agents)
    set(failedWorkspaces, answer.failedWorkspaces)
    set(error, null)
  } catch (e) {
    set(error, e instanceof Error ? e.message : String(e))
  } finally {
    refreshing = false
    if (again) {
      again = false
      void refresh()
    }
  }
}

function clearTimers(): void {
  timers.forEach(clearTimeout)
  timers = []
}

function scheduleRefresh(): void {
  clearTimers()
  timers = REFRESH_DELAYS_MS.map((ms) => setTimeout(() => void refresh(), ms))
}

async function jump(task: Task): Promise<void> {
  try {
    await plugin.request('tasks.focus', { terminalId: task.terminalId, workspaceId: task.workspaceId })
  } catch (e) {
    set(error, m().focusFailed(e instanceof Error ? e.message : String(e)))
  }
}

export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(
    on('agent.status.changed', scheduleRefresh),
    on('workspace.created', scheduleRefresh),
    on('workspace.removed', scheduleRefresh),
    // タブを開いた・閉じたとき（フォーカス中のワークスペース）。閉じたセッションを一覧から外す
    on('workspace.changed', scheduleRefresh),
    // 新しく頼む欄の「今のワークスペース」と、選べる場所を新しくする
    on('workspace.changed', () => void loadTargets()),
    on('workspace.created', () => void loadTargets()),
    on('workspace.removed', () => void loadTargets())
  )
  void refresh()
  void loadTargets()
  // 下の帯の文の言語を、Orca の表示言語に揃える
  void plugin.request('locale.set', { locale: env.locale }).catch(() => {})
  const poll = setInterval(() => {
    if (read(ctx.visible)) void refresh()
  }, POLL_MS)
  return () => {
    clearInterval(poll)
    clearTimers()
  }
}

/** 行の 2 行目。対応するエージェントが 2 つ以上あるときは、どのエージェントのセッションかも出す */
function where(task: Task): string {
  const place = task.project ? `${task.project} / ${task.workspaceName}` : task.workspaceName
  const known = read(agents)
  if (known.length < 2) return place
  const label = known.find((a) => a.id === task.agent)?.label ?? task.agent
  return `${label} · ${place}`
}

function TaskList({ group, items }: { group: Group; items: Task[] }) {
  return (
    <List label={m()[group.label]}>
      {items.map((task) => (
        <ListItem
          key={task.key}
          title={task.title || m().untitled}
          description={where(task)}
          icon={group.icon}
          onPress={() => jump(task)}
        >
          {group.id === 'needs' ? (
            <Text size="xs" tone="warning" truncate>
              {task.question ? m().question(task.question) : m().blocked}
            </Text>
          ) : null}
          <Text muted size="xs">
            <RelativeTime at={task.stateStartedAt} />
          </Text>
        </ListItem>
      ))}
    </List>
  )
}

/** 見出し（状態の名前と件数）と一覧。返事が要る欄は枠で囲んで目立たせる */
function Section({ group, items }: { group: Group; items: Task[] }) {
  const body = (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Text weight="semibold" tone={group.tone}>{m()[group.label]}</Text>
        <Badge tone={group.tone}>{String(items.length)}</Badge>
      </Row>
      <TaskList group={group} items={items} />
    </Stack>
  )
  if (group.id === 'needs') {
    return (
      <Box border="warning" radius="md" padding="sm">
        {body}
      </Box>
    )
  }
  return body
}

export default function Panel() {
  const all = read(tasks)
  const err = read(error)
  const failed = read(failedWorkspaces)

  if (all === null && !err) return <Spinner label={m().loading} />

  const list = all ?? []
  // 30 秒ごとに取り直して描き直すので、境目をまたいだセッションもそのうちに移る
  const now = Date.now()
  const byGroup = GROUPS.map((group) => ({
    group,
    items: list
      .filter((t) => group.match(t, now))
      .sort((a, b) => b.stateStartedAt - a.stateStartedAt)
  }))

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Text muted size="xs">{m().sessionCount(list.length)}</Text>
        <IconButton icon="refresh" label={m().refresh} size="sm" variant="ghost" onPress={refresh} />
      </Row>

      <StartForm onStarted={scheduleRefresh} />

      {err ? <Callout tone="danger" title={m().failedTitle}>{err}</Callout> : null}
      {failed > 0 ? (
        <Text muted size="xs">{m().failedWorkspaces(failed)}</Text>
      ) : null}

      {list.length === 0 && !err ? (
        <EmptyState icon="agent" title={m().emptyTitle} description={m().emptyDescription(read(agents).map((a) => a.label))} />
      ) : null}

      {byGroup.map(({ group, items }) => {
        if (items.length === 0) return null
        if (group.id === 'recent' || group.id === 'old') {
          const openAtom = COLLAPSIBLE[group.id]
          return (
            <Collapsible
              key={group.id}
              title={m().groupCount(m()[group.label], items.length)}
              open={read(openAtom)}
              onChange={(open) => set(openAtom, open)}
            >
              <TaskList group={group} items={items} />
            </Collapsible>
          )
        }
        return <Section key={group.id} group={group} items={items} />
      })}
    </Stack>
  )
}
