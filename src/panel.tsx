// すべてのワークスペースのエージェントのセッションを状態ごとに並べ、押すとそのセッションのタブへ移る。
// 最後に押した行の右端には、星（ブックマークの付け外し）と鉛筆（その場でセッション名を変える）が出る。
import {
  atom,
  env,
  Badge,
  Box,
  Callout,
  Collapsible,
  EmptyState,
  IconButton,
  Image,
  Input,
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
  type OrcaNode,
  type PanelContext,
  type Tone
} from 'orca'
import {
  addBookmark,
  isBookmarked,
  parseBookmarks,
  placeOf,
  reconcileBookmarks,
  removeBookmark,
  splitBookmarked,
  type Bookmark,
  type Place
} from './bookmarks'
import { messages, resolveLocale, type Messages } from './i18n'
import { needsReply, normalizeTitle, RENAME_TITLE_MAX, type AgentInfo, type Task } from './protocol'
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

/** ブックマークの印。付けた順に並ぶ。保存された値は形が違うことがあるので、直に読まず readBookmarks を通す */
const bookmarks = atom<Bookmark[]>('bookmarks', [], { persist: 'plugin' })

function readBookmarks(): Bookmark[] {
  return parseBookmarks(read(bookmarks))
}

/**
 * 編集中のセッション。place は鉛筆を押した場所、original は編集を始めたときの題名、draft は下書き、
 * error は入力欄の下に出す失敗の文。
 * attempted は、この編集で保存を頼んだことがあるか。一度 true にしたら、編集が終わるまで戻さない。
 * 次の renaming・picked と一緒に、パネルを閉じたら初めに戻す
 */
const editing = atom<{ key: string; place: Place; original: string; draft: string; error: string | null; attempted: boolean } | null>(null)
/** 名前を保存中か */
const renaming = atom(false)
/**
 * 最後に押した行の key と、押した場所。星と鉛筆はこの行にだけ出す。すべての行に並べると一覧が読みにくく、部品には
 * マウスが載ったことを知る仕組みもないため。セッションが一覧から消えても残し、戻ったら星と鉛筆も戻す
 */
const picked = atom<{ key: string; place: Place } | null>(null)
/** 保存の番号。パネルを閉じるときに進め、閉じる前に始めた保存が、開き直したあとの編集を閉じないようにする */
let saveNumber = 0

/** 状態の欄。「ブックマーク」に入るかはセッションだけでなく印で決まるので、ここには並べない */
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
    const marks = readBookmarks()
    const next = reconcileBookmarks(marks, answer.tasks, { complete: answer.failedWorkspaces === 0 && !answer.truncated })
    if (next !== marks) set(bookmarks, next)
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

/** 行を押したとき。移れたかどうかにかかわらず、星と鉛筆はこの行に出す */
async function jump(task: Task, place: Place): Promise<void> {
  set(picked, { key: task.key, place })
  try {
    await plugin.request('tasks.focus', { terminalId: task.terminalId, workspaceId: task.workspaceId })
  } catch (e) {
    set(error, m().focusFailed(e instanceof Error ? e.message : String(e)))
  }
}

// 次の toggleBookmark・startEditing・cancelEditing・saveTitle は、テストで保存を待つ間の操作を作るのにも使う

/** 覚えた場所 remembered から、このセッションの星・鉛筆・入力欄を出す場所を決める */
function shownPlace(task: Task, remembered: Place): Place {
  return placeOf(remembered, isBookmarked(readBookmarks(), task), needsReply(task))
}

/** 星を押したとき。ワーカーには頼まず、その場で印を付け外しする。タブへは移らない */
export function toggleBookmark(task: Task): void {
  const marks = readBookmarks()
  const sessions = read(tasks) ?? []
  const now = read(picked)
  const pressed = now?.key === task.key ? shownPlace(task, now.place) : null
  set(bookmarks, isBookmarked(marks, task) ? removeBookmark(marks, task, sessions) : addBookmark(marks, task, sessions))
  // 押した行が別の欄へ移ったら、覚えた場所も移った先にする。残ったら、押した場所のままにする
  if (pressed) set(picked, { key: task.key, place: shownPlace(task, pressed) })
}

/** 鉛筆を押したとき。place は押した場所。ほかのセッションを編集中なら、その下書きは捨てて移る */
export function startEditing(task: Task, place: Place = 'status'): void {
  if (read(renaming)) return
  set(editing, { key: task.key, place, original: task.title, draft: task.title, error: null, attempted: false })
}

/** 「やめる」を押したとき。何も頼まずに閉じる */
export function cancelEditing(): void {
  if (read(renaming)) return
  set(editing, null)
}

/** 名前の欄に書いたとき。書き始めたら、前の失敗の文は消す */
function editTitle(draft: string): void {
  const now = read(editing)
  if (now) set(editing, { ...now, draft, error: null })
}

/** 名前の欄で Enter を押したとき。空なら付けた名前を消す */
export async function saveTitle(task: Task, draft: string): Promise<void> {
  const now = read(editing)
  if (read(renaming) || now?.key !== task.key || !task.terminalId) return
  const title = normalizeTitle(draft)
  // 今の題名でなく、編集を始めたときの題名と比べる。編集の間に自動の題名が変わっても、
  // 書き換えていない古い題名を、手で付けた名前として固定しないため。
  // 一度頼んだあとは、失敗しても名前が途中まで変わっていることがあるので、同じでも頼んで元の名前に戻せるようにする
  if (!now.attempted && title === normalizeTitle(now.original)) {
    set(editing, null)
    return
  }
  if (title.length > RENAME_TITLE_MAX) {
    set(editing, { ...now, draft, error: m().renameTooLong(RENAME_TITLE_MAX) })
    return
  }
  const number = ++saveNumber
  set(renaming, true)
  set(editing, { ...now, draft, error: null, attempted: true })
  try {
    const answer = await plugin.request('tasks.rename', { terminalId: task.terminalId, title }, { timeoutMs: 10000 })
    // 取り直しを待たずに、付けた名前を出す。空にしたあとの題名は分からないので、取り直しに任せる
    const renamed = answer.title
    if (renamed !== null) set(tasks, read(tasks)?.map((t) => (t.key === task.key ? { ...t, title: renamed } : t)) ?? null)
    if (number === saveNumber) set(editing, null)
  } catch {
    const current = read(editing)
    if (number === saveNumber && current) set(editing, { ...current, error: m().renameFailed })
  } finally {
    if (number === saveNumber) set(renaming, false)
    // 失敗したときも取り直す。閉じたターミナルのセッションを一覧から外し、時間切れのあとに変わった名前を拾う
    void refresh()
  }
}

/** 名前を編集中のセッションか。2 か所に出ているときは、入力欄のないほうの行でも true */
function isEditing(task: Task): boolean {
  return task.renamable && read(editing)?.key === task.key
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
    saveNumber++
    set(editing, null)
    set(renaming, false)
    set(picked, null)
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

/** 編集中の行の中身。名前の欄と「やめる」、その下に案内か失敗の文 */
function RenameForm({ task }: { task: Task }) {
  const now = read(editing)
  const busy = read(renaming)
  if (!now) return null
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Box grow>
          {/* 取り直して描き直しても変換中の文字が消えないよう、value ではなく defaultValue で渡し、key も変えない */}
          <Input
            label={m().renameInput}
            labelHidden
            key={`rename-${task.key}`}
            defaultValue={now.draft}
            disabled={busy}
            onChange={editTitle}
            onSubmit={(v) => void saveTitle(task, v)}
          />
        </Box>
        {busy ? (
          <Text muted size="xs">{m().renameSaving}</Text>
        ) : (
          <IconButton icon="close" label={m().renameCancel} size="sm" variant="ghost" onPress={cancelEditing} />
        )}
      </Row>
      {now.error ? <Text size="xs" tone="danger">{now.error}</Text> : <Text muted size="xs">{m().renameHint}</Text>}
    </Stack>
  )
}

/** 押した行の右端に出す星と鉛筆。名前を変えられないセッションには星だけを出す */
function RowActions({ task, title, place }: { task: Task; title: string; place: Place }) {
  const marked = isBookmarked(readBookmarks(), task)
  return (
    // そのままだと題名より少し上にずれるので、上下に余白を足して高さをそろえる
    <Box direction="row" gap="xs" paddingY="xs" shrink={false}>
      <IconButton
        icon="star"
        // label は読み上げ用の名前。どのセッションの星か分かるよう題名を入れ、見て分かるツールチップは短くする。
        // 星のアイコンは 1 種類なので、付いているかは色と名前で見分ける
        label={marked ? m().bookmarkRemove(title) : m().bookmarkAdd(title)}
        tooltip={marked ? m().bookmarkRemoveTooltip : m().bookmarkAddTooltip}
        size="xs"
        variant="ghost"
        tone={marked ? 'success' : undefined}
        onPress={() => toggleBookmark(task)}
      />
      {task.renamable ? (
        <IconButton
          icon="edit"
          label={m().renameEdit(title)}
          tooltip={m().renameTooltip}
          size="xs"
          variant="ghost"
          disabled={read(renaming)}
          onPress={() => startEditing(task, place)}
        />
      ) : null}
    </Box>
  )
}

/** 欄ごとの、行の見せ方。asking は、聞かれている文を出すか */
type RowStyle = { place: Place; icon: (task: Task) => IconName; asking?: boolean }

/**
 * 1 つのセッションの行と、最後に押した行ならその右端の星と鉛筆。押せる ListItem の中にはほかの操作を置けず、List の直下に ListItem 以外を置くと
 * Orca が「表示できないレイアウト」として描かない。そのため行ごとに List で包み、星と鉛筆はその外に並べる
 */
function TaskRow({ task, place, icon, asking }: { task: Task } & RowStyle) {
  const title = task.title || m().untitled
  const editingNow = read(editing)
  const pickedNow = read(picked)
  // 同じセッションが 2 か所に出ていても、入力欄・星・鉛筆は 1 か所にだけ出す
  const editingThis = isEditing(task) && editingNow !== null && shownPlace(task, editingNow.place) === place
  const pickedThis = pickedNow?.key === task.key && shownPlace(task, pickedNow.place) === place
  // 編集中に名前を変えられなくなって入力欄が出ていない間も、編集と下書きは残っている。星と鉛筆を隠すかは、入力欄の有無でなく、編集中かで決める
  const editingSession = editingNow?.key === task.key
  return (
    <Row gap="xs" align="start">
      <Box grow>
        <List label={title}>
          <ListItem
            title={title}
            description={where(task)}
            icon={icon(task)}
            // 編集中は中に入力欄を置くので、押せなくする
            onPress={editingThis ? undefined : () => jump(task, place)}
          >
            {editingThis ? (
              <RenameForm task={task} />
            ) : (
              <>
                {asking ? (
                  <Text size="xs" tone="warning" truncate>
                    {task.question ? m().question(task.question) : m().blocked}
                  </Text>
                ) : null}
                <Text muted size="xs">
                  <RelativeTime at={task.stateStartedAt} />
                </Text>
              </>
            )}
          </ListItem>
        </List>
      </Box>
      {/* ターミナルのないセッションは、題名が変わると別のセッションと区別できないので、印も名前も付けられない。
          編集中に星を押すと行が別の欄へ移り、確定前の文字が消えるので、編集中のセッションにはどちらの場所にも出さない */}
      {task.terminalId && pickedThis && !editingSession ? <RowActions task={task} title={title} place={place} /> : null}
    </Row>
  )
}

function TaskList({ items, ...style }: { items: Task[] } & RowStyle) {
  return (
    <Stack gap="none">
      {items.map((task) => (
        <TaskRow key={task.key} task={task} {...style} />
      ))}
    </Stack>
  )
}

/** 畳めない欄。見出し（名前と件数）と一覧 */
function Section({ title, tone, count, children }: { title: string; tone: Tone; count: OrcaNode; children?: OrcaNode }) {
  return (
    <Stack gap="xs">
      <Row gap="xs" align="center">
        <Text weight="semibold" tone={tone}>{title}</Text>
        {count}
      </Row>
      {children}
    </Stack>
  )
}

/** 青い丸の大きさ（px）。Orca の画面で測った、ほかの欄の Badge の丸と同じ大きさ */
const DOT_SIZE = 6

/**
 * 「作業中」の件数。部品の色に青がなく、Badge の中には画像を置けない（置くとパネル全体が描かれない）ので、
 * 青い丸の画像と数字を並べて Badge と同じ形にする。Image の大きさは xs でも大きすぎるので、Box で決める
 */
function WorkingCount({ n }: { n: number }) {
  return (
    <Box direction="row" align="center" gap="xs" border radius="full" paddingX="sm">
      <Box width={DOT_SIZE} height={DOT_SIZE} shrink={false}>
        <Image src="assets/dot-blue.png" alt="" size="full" />
      </Box>
      <Text size="xs" weight="medium">{String(n)}</Text>
    </Box>
  )
}

/** 1 つの状態の欄。返事が要る欄は枠で囲んで目立たせ、待機中の欄は畳めるようにする */
function StatusGroup({ group, items }: { group: Group; items: Task[] }) {
  const title = m()[group.label]
  const list = <TaskList items={items} place="status" icon={() => group.icon} asking={group.id === 'needs'} />
  if (group.id === 'recent' || group.id === 'old') {
    const openAtom = COLLAPSIBLE[group.id]
    return (
      <Collapsible
        title={m().groupCount(title, items.length)}
        // 編集中のセッションが畳んだ欄へ移っても、入力欄と失敗の文が隠れないよう、編集の間は開いて見せる。
        // 覚えている開閉は書き換えないので、編集が終わると元に戻る
        open={read(openAtom) || items.some(isEditing)}
        onChange={(open) => set(openAtom, open)}
      >
        {list}
      </Collapsible>
    )
  }
  if (group.id === 'working') {
    return <Section title={title} tone={group.tone} count={<WorkingCount n={items.length} />}>{list}</Section>
  }
  return (
    <Box border="warning" radius="md" padding="sm">
      <Section title={title} tone={group.tone} count={<Badge tone={group.tone}>{String(items.length)}</Badge>}>{list}</Section>
    </Box>
  )
}

/** 今の状態のアイコン。状態の欄のものと同じ */
function stateIcon(task: Task): IconName {
  if (needsReply(task)) return 'bell'
  return task.state === 'working' ? 'activity' : 'pause'
}

/** 印の付いたセッションの欄。いつも見える場所に置くためのものなので、畳めない。聞かれている文は「返事が要る」に出す */
function BookmarkGroup({ items }: { items: Task[] }) {
  return (
    <Section title={m().groupBookmarks} tone="accent" count={<Badge tone="success">{String(items.length)}</Badge>}>
      <TaskList items={items} place="bookmark" icon={stateIcon} />
    </Section>
  )
}

export default function Panel() {
  const all = read(tasks)
  const err = read(error)
  const failed = read(failedWorkspaces)

  if (all === null && !err) return <Spinner label={m().loading} />

  const list = all ?? []
  // 30 秒ごとに取り直して描き直すので、境目をまたいだセッションもそのうちに移る
  const now = Date.now()
  // 印の付いたセッションは「ブックマーク」に並べる。返事が要るものだけは、見逃さないよう「返事が要る」にも出す
  const { marked, rest } = splitBookmarked(readBookmarks(), list)
  const byGroup = GROUPS.map((group) => ({
    group,
    items: (group.id === 'needs' ? list : rest)
      .filter((t) => group.match(t, now))
      .sort((a, b) => b.stateStartedAt - a.stateStartedAt)
  }))
  const statusGroups = (...ids: string[]) =>
    byGroup.map(({ group, items }) =>
      ids.includes(group.id) && items.length > 0 ? <StatusGroup key={group.id} group={group} items={items} /> : null
    )

  return (
    <Stack gap="md">
      <StartForm onStarted={scheduleRefresh} />

      {err ? <Callout tone="danger" title={m().failedTitle}>{err}</Callout> : null}
      {failed > 0 ? (
        <Text muted size="xs">{m().failedWorkspaces(failed)}</Text>
      ) : null}

      {/* 件数も更新も一覧に対するものなので、一覧のすぐ上に置く */}
      <Row justify="between" align="center">
        <Text muted size="xs">{m().sessionCount(list.length)}</Text>
        <IconButton icon="refresh" label={m().refresh} size="sm" variant="ghost" onPress={refresh} />
      </Row>

      {list.length === 0 && !err ? (
        <EmptyState icon="agent" title={m().emptyTitle} description={m().emptyDescription(read(agents).map((a) => a.label))} />
      ) : null}

      {statusGroups('needs', 'working')}
      {marked.length > 0 ? <BookmarkGroup items={marked} /> : null}
      {statusGroups('recent', 'old')}
    </Stack>
  )
}
