// パネルの依頼に答えるワーカー。ワークスペースをまたいでセッションを集めるのと、タブへ移るのは
// ワーカーにしかできない（パネルの agents.list はフォーカス中のワークスペースだけ）。
import type { OrcaWorkerApi } from 'orca/worker'
import { normalizeTitle, RENAME_TITLE_MAX, type AgentInfo, type StartInput, type StartTargets, type Task } from './protocol'
import { AGENTS, findAgent } from './agents/registry'
import type { AgentAdapter } from './agents/types'
import { createInstalledAgents, selectableAgents, type InstalledAgentsLookup } from './agents/availability'
import { resolveLocale, type Locale } from './i18n'
import { statusBarFor } from './status'
import { findQuestion } from './question'
import { openOwnPanel, warmPluginKey } from './open-panel'
import { renameTerminal } from './rename'

/** 一度に agents.list を投げる数。ワークスペースが多くても Orca を詰まらせない */
const CONCURRENCY = 6

function agentInfos(agents: readonly AgentAdapter[] = AGENTS): AgentInfo[] {
  return agents.map(({ id, label }) => ({ id, label }))
}

/** Orca がこのマシンで起動できると検出したエージェントの一覧を聞く。結果はしばらく覚えておく */
let installedAgents: InstalledAgentsLookup = createInstalledAgents()

/** 一覧の聞き方を差し替える。テストで、本物の orca コマンドを呼ばずに済ませるため */
export function replaceInstalledAgents(next: InstalledAgentsLookup): void {
  installedAgents = next
}

async function listTasks(
  orca: OrcaWorkerApi
): Promise<{ tasks: Task[]; agents: AgentInfo[]; failedWorkspaces: number; truncated?: boolean }> {
  const { workspaces, truncated } = await orca.host.call('workspace.list', { includeStatus: true })
  // ターミナルのないワークスペースにはセッションもない
  const targets = workspaces.filter((w) => (w.status?.terminalCount ?? 1) > 0)

  const found: { task: Task; workspacePath: string }[] = []
  let failedWorkspaces = 0
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    const chunk = targets.slice(i, i + CONCURRENCY)
    const results = await Promise.allSettled(
      chunk.map((w) => orca.host.call('agents.list', { workspaceId: w.id }))
    )
    results.forEach((result, j) => {
      const w = chunk[j]
      if (result.status === 'rejected') {
        failedWorkspaces++
        return
      }
      for (const a of result.value.agents) {
        // 対応していないエージェントのセッションは並べない
        const adapter = findAgent(a.agent)
        if (!adapter) continue
        const title = a.task?.title || a.title || ''
        found.push({ workspacePath: w.path, task: {
          key: a.terminalId ?? `${w.id}:${title}`,
          agent: adapter.id,
          terminalId: a.terminalId,
          sessionId: a.sessionId ?? null,
          workspaceId: w.id,
          workspaceName: w.name,
          project: w.project ?? null,
          branch: w.branch,
          title,
          state: a.state,
          stateStartedAt: a.stateStartedAt,
          question: null,
          // タスク名が付いていると、タブ名やペインの題名を変えても一覧の題名は変わらない
          renamable: Boolean(a.terminalId) && !a.task?.title
        } })
      }
    })
  }
  await Promise.all(
    found.map(async ({ task, workspacePath }) => {
      if ((task.state !== 'done' && task.state !== 'working') || !task.sessionId) return
      const transcript = await findAgent(task.agent)?.readTranscript?.(task.sessionId, workspacePath)
      if (!transcript) return
      // 裏で動かしたコマンドが残っていると、返答を出し終えても Orca は working のまま。
      // 会話記録でターンが終わっていれば、返答を出し終えたものとして扱う
      if (task.state === 'working') {
        if (!transcript.turnEnded) return
        task.state = 'done'
        // Orca の時刻は作業を始めたときのものなので、ターンが終わった時刻に直す
        if (transcript.turnEndedAt) task.stateStartedAt = transcript.turnEndedAt
      }
      // 返答を出し終えたセッションは、最後の返答が質問で終わっていないかを見る
      task.question = transcript.lastReply ? findQuestion(transcript.lastReply) : null
    })
  )
  return {
    tasks: found.map(({ task }) => task),
    agents: agentInfos(),
    failedWorkspaces,
    ...(truncated === true ? { truncated: true } : {})
  }
}

/** この Mac の外の起動先か。'local' と、何も記録していない null（この Mac のフォルダ）のほかは外とみなす */
function isRemoteHost(hostId: string | null | undefined): boolean {
  return hostId != null && hostId !== 'local'
}

async function startTargets(orca: OrcaWorkerApi): Promise<StartTargets> {
  const [{ workspaces }, { projects }, context] = await Promise.all([
    orca.host.call('workspace.list', {}),
    orca.host.call('project.list', {}),
    orca.host.call('workspace.readContext', {})
  ])
  const projectName = new Map(projects.map((p) => [p.id, p.name]))
  const startableProjects = projects.filter((p) => p.kind === 'git' && !p.hidden)
  const list = workspaces
    .map((w) => {
      const project = w.project ?? (w.projectId ? projectName.get(w.projectId) : null)
      return { id: w.id, label: project ? `${project} / ${w.name}` : w.name }
    })
    .sort((a, b) => a.label.localeCompare(b.label, 'ja'))
  const focusedId = context?.workspaceId ?? null
  // 起動できないエージェントを選べないよう、Orca がこのマシンで起動できると検出したものだけを出す。
  // ただし、この Mac の外の起動先（SSH 先など）があれば、そこで起動できるかは分からないので、聞かずに全部を出す
  const agents = [...workspaces, ...startableProjects].some((t) => isRemoteHost(t.hostId))
    ? AGENTS
    : selectableAgents(AGENTS, await installedAgents().catch(() => null))
  return {
    agents: agentInfos(agents),
    workspaces: list,
    projects: startableProjects
      .map((p) => ({ id: p.id, label: p.name, hostId: p.hostId }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ja')),
    focusedWorkspaceId: list.some((w) => w.id === focusedId) ? focusedId : null
  }
}

export async function start(orca: OrcaWorkerApi, input: StartInput): Promise<{ workspaceId: string; terminalId: string | null }> {
  const prompt = input.prompt.trim()
  // 文はパネルが訳すので、ワーカーはコードだけを返す
  if (!prompt) throw Object.assign(new Error('empty prompt'), { code: 'empty_prompt' })
  const agent = findAgent(input.agent)?.id
  if (!agent) throw Object.assign(new Error(`unknown agent: ${input.agent}`), { code: 'unknown_agent' })
  if (input.mode === 'workspace') {
    const { terminalId } = await orca.host.call('agent.launch', { workspaceId: input.workspaceId, agent, prompt })
    return { workspaceId: input.workspaceId, terminalId }
  }
  // 新しい worktree を作って、そこで起動する。open しないので、今の画面に留まる
  const name = input.name?.trim()
  const created = await orca.host.call('workspace.create', {
    projectId: input.projectId,
    ...(input.hostId ? { hostId: input.hostId } : {}),
    ...(name ? { name } : {}),
    agent,
    prompt
  })
  return { workspaceId: created.workspaceId, terminalId: created.terminalId ?? null }
}

/** セッションのタブへ移る。ターミナルに移れなければワークスペースを開く */
async function focusTask(orca: OrcaWorkerApi, terminalId: string | null, workspaceId: string): Promise<'terminal' | 'workspace'> {
  if (terminalId) {
    try {
      const { focused } = await orca.host.call('terminal.focus', { terminalId })
      if (focused) return 'terminal'
    } catch {
      // ターミナルが閉じられたなど。ワークスペースを開くところまではやる
    }
  }
  await orca.host.call('workspace.open', { workspaceId })
  return 'workspace'
}

/** セッション名を整えて変える。空なら付けた名前を消し、null を返す */
async function renameTask(terminalId: string, raw: string): Promise<{ title: string | null }> {
  // start と同じく、文はパネルが訳すので、コードだけを返す
  if (!terminalId) throw Object.assign(new Error('no terminal'), { code: 'no_terminal' })
  const title = normalizeTitle(raw)
  if (title.length > RENAME_TITLE_MAX) throw Object.assign(new Error('title too long'), { code: 'title_too_long' })
  try {
    await renameTerminal(terminalId, title)
  } catch {
    // 元のメッセージにはコマンド行と入力した名前が入るので、パネルへ渡さない
    throw Object.assign(new Error('rename failed'), { code: 'rename_failed' })
  }
  return { title: title || null }
}

/** 状態が変わってから数え直すまでの間（ミリ秒）。パネルと同じく、会話記録が遅れて書かれる分を待つ */
const STATUS_DELAYS_MS = [400, 3000, 10000]
/** 知らせが来ない変化（裏のコマンドが残っているセッション、ほかのワークスペースで閉じたタブ）を拾う間隔 */
const STATUS_POLL_MS = 30000

let poll: ReturnType<typeof setInterval> | null = null

/**
 * 下の帯の文の言語。ワーカーには Orca の表示言語が渡されないので、パネルが開いたときに教えてもらう。
 * それまでは Mac の言語を使う。ワーカーが動いている間だけ覚える
 */
let workerLocale: Locale = resolveLocale(process.env.LANG ?? Intl.DateTimeFormat().resolvedOptions().locale)
let statusTimers: ReturnType<typeof setTimeout>[] = []

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('start.targets', () => startTargets(orca))
  orca.panels.handle('start.run', (input) => start(orca, input))

  orca.panels.handle('tasks.list', () => listTasks(orca))

  orca.panels.handle('tasks.focus', async ({ terminalId, workspaceId }) => ({
    focused: await focusTask(orca, terminalId, workspaceId)
  }))

  orca.panels.handle('tasks.rename', ({ terminalId, title }) => renameTask(terminalId, title))

  // ステータスバーの「返事が要る N」。右のサイドバーを閉じていても気づけるようにする
  let updating = false
  const updateStatusBar = async (): Promise<void> => {
    if (updating) return
    updating = true
    try {
      const { tasks } = await listTasks(orca)
      await orca.host.call('statusBar.update', { id: 'needs', ...statusBarFor(tasks, workerLocale) })
    } catch {
      // 数え直せなくても、次の知らせか 30 秒後にまた試す
    } finally {
      updating = false
    }
  }
  const schedule = (): void => {
    statusTimers.forEach(clearTimeout)
    statusTimers = STATUS_DELAYS_MS.map((ms) => setTimeout(() => void updateStatusBar(), ms))
  }
  orca.events.on('agent.status.changed', schedule)
  orca.events.on('workspace.changed', schedule)
  orca.events.on('workspace.created', schedule)
  orca.events.on('workspace.removed', schedule)
  poll = setInterval(() => void updateStatusBar(), STATUS_POLL_MS)
  orca.panels.handle('locale.set', ({ locale }) => {
    const next = resolveLocale(locale)
    if (next !== workerLocale) {
      workerLocale = next
      void updateStatusBar()
    }
    return { ok: true as const }
  })
  void updateStatusBar()

  // ステータスバーを押したら、右のサイドバーにこのパネルを開く。押したときに速く開けるよう、key を先に調べておく
  warmPluginKey()
  orca.commands.register('panel.open', async () => {
    if (await openOwnPanel()) return undefined
    // orca コマンドが見つからないなど。右のサイドバーを開け閉めするところまではやる
    await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
    return undefined
  })
}

export function deactivate(): void {
  if (poll) clearInterval(poll)
  poll = null
  statusTimers.forEach(clearTimeout)
  statusTimers = []
}
