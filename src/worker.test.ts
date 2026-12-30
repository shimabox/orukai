import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { replaceCommandRunner } from './agents/orca-cli'
import { AGENTS } from './agents/registry'
import * as main from './worker'

/** 登録したエージェントの一覧。登録に足しても、ここを直さずに済むよう登録から作る */
const registeredAgents = AGENTS.map((a) => ({ id: a.id, label: a.label }))

/**
 * orca コマンドの実行を、本物を起動しない偽物に差し替える。ワーカーは起動時にパネルの key を調べる
 * （orca plugin list）ので、差し替えないとテストのたびに本物の orca コマンドが動く。
 * 呼ばれた実行ファイルと引数を cliCalls に残す。答えはテストごとに cliAnswer を差し替えて決める（初めは「見つからない」）
 */
const cliCalls: { cli: string; args: string[] }[] = []
const cliNotFound = (args: string[]): string => {
  throw Object.assign(new Error(`fake orca: ${args.join(' ')}`), { code: 'ENOENT' })
}
let cliAnswer: (args: string[]) => string = cliNotFound
replaceCommandRunner(async (cli, args) => {
  cliCalls.push({ cli, args })
  return cliAnswer(args)
})

/** orca terminal list の答え。t1 は 1 ペインのタブ、t2 と t3 は 1 つのタブを分割したもの */
const TERMINALS = JSON.stringify({
  ok: true,
  result: {
    terminals: [
      { handle: 't1', tabId: 'tab1' },
      { handle: 't2', tabId: 'tab2' },
      { handle: 't3', tabId: 'tab2' }
    ]
  }
})

/** orca terminal … への答えだけを answer にして fn を流し、その間に呼ばれた orca terminal … の引数を返す */
async function withTerminalAnswer(answer: (args: string[]) => string, fn: () => Promise<void>): Promise<string[][]> {
  const before = cliCalls.length
  cliAnswer = (args) => (args[0] === 'terminal' ? answer(args) : cliNotFound(args))
  try {
    await fn()
  } finally {
    cliAnswer = cliNotFound
  }
  return cliCalls.slice(before).filter((c) => c.args[0] === 'terminal').map((c) => c.args)
}

/** 一覧には TERMINALS を、ほかには成功を返す */
const terminalOk = (args: string[]): string => (args[1] === 'list' ? TERMINALS : '{"ok":true}')

/**
 * Orca に起動できるエージェントを聞く処理を、本物の orca コマンドを呼ばない偽物に差し替える。
 * ids は Orca が返す id の一覧（null は「分からない」、Error は失敗）。省くと登録の全部を返す。
 * 聞かれた回数を asked.count に残す
 */
const fakeInstalled = (ids: string[] | null | Error = AGENTS.map((a) => a.id)) => {
  const asked = { count: 0 }
  main.replaceInstalledAgents(async () => {
    asked.count++
    if (ids instanceof Error) throw ids
    return ids ? new Set(ids) : null
  })
  return asked
}
fakeInstalled()

/** 'start.targets' に要る host の答え */
const startTargetsResults = {
  'workspace.list': { workspaces: [], truncated: false },
  'project.list': { projects: [], truncated: false },
  'workspace.readContext': null
}

const ws = (id: string, name: string, terminalCount = 1) => ({
  id,
  kind: 'worktree',
  name,
  project: 'my-app',
  path: `/r/${id}`,
  branch: 'main',
  hostId: 'local',
  status: { state: 'active', unread: false, terminalCount, lastActivityAt: 0 }
})

test('ワークスペースをまたいで、対応するエージェントのセッションだけを集める', async () => {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws('w1', 'A'), ws('w2', 'B'), ws('w3', 'C', 0), ws('w4', 'D')], truncated: false },
      'agents.list': ({ workspaceId }: { workspaceId: string }) => {
        if (workspaceId === 'w4') throw hostError('action_failed')
        return {
          agents:
            workspaceId === 'w1'
              ? [
                  { terminalId: 't1', title: 'レビュー', agent: 'claude', state: 'waiting', stateStartedAt: 10 },
                  { terminalId: 't2', title: 'x', agent: 'unknown-agent', state: 'working', stateStartedAt: 10 },
                  // エージェントでないターミナル
                  { terminalId: 't5', title: 'y', agent: null, state: 'working', stateStartedAt: 10 }
                ]
              : [{ terminalId: 't3', title: null, agent: 'claude', state: 'done', stateStartedAt: 5, task: { title: '頼んだ作業' } }]
        }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const { tasks, agents, failedWorkspaces } = await worker.request('tasks.list')
  assert.deepEqual(
    tasks.map((t) => [t.key, t.agent, t.title, t.workspaceName, t.state]),
    [
      ['t1', 'claude', 'レビュー', 'A', 'waiting'],
      ['t3', 'claude', '頼んだ作業', 'B', 'done']
    ]
  )
  assert.deepEqual(agents, registeredAgents)
  assert.equal(failedWorkspaces, 1)
  // ターミナルのない w3 には聞かない
  assert.ok(!host.calls.some((c) => c.method === 'agents.list' && (c.params as { workspaceId: string }).workspaceId === 'w3'))
  await worker.deactivate()
})

test('ワークスペースの一覧が打ち切られたときだけ、答えに truncated を付ける', async () => {
  for (const truncated of [true, false]) {
    const host = mockHost({ results: { 'workspace.list': { workspaces: [ws('w1', 'A')], truncated }, 'agents.list': { agents: [] } } })
    const worker = await mountWorker(main, { host })
    const answer = await worker.request('tasks.list')
    assert.deepEqual(answer, { tasks: [], agents: registeredAgents, failedWorkspaces: 0, ...(truncated ? { truncated: true } : {}) })
    assert.equal('truncated' in answer, truncated)
    await worker.deactivate()
  }
})

test('ワーカーの起動時に調べるパネルの key は、差し替えた orca コマンドに聞く', async () => {
  const worker = await mountWorker(main, { host: mockHost({ results: startTargetsResults }) })
  // key の調べは裏で進むので、依頼を 1 つ済ませてから見る
  await worker.request('start.targets')
  // 本物の orca コマンドでなく偽物に向いている。呼ぶ回数は ORCA_CLI_COMMAND で変わる（アプリに入っているものを
  // 直に指していればやり直さない）ので数えず、受け取ったことだけを見る。やり直しの回数は src/logic.test.ts で確かめる
  assert.ok(cliCalls.some((c) => c.args.join(' ') === 'plugin list --json'))
  await worker.deactivate()
})

test('ターミナルに移れなければワークスペースを開く', async () => {
  const host = mockHost({
    results: {
      'terminal.focus': () => {
        throw hostError('action_failed')
      },
      'workspace.open': { opened: true }
    }
  })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('tasks.focus', { terminalId: 't1', workspaceId: 'w1' }), { focused: 'workspace' })
  assert.ok(host.calls.some((c) => c.method === 'workspace.open'))
  await worker.deactivate()
})

test('ターミナルに移れたらワークスペースは開かない', async () => {
  const host = mockHost({ results: { 'terminal.focus': { focused: true } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('tasks.focus', { terminalId: 't1', workspaceId: 'w1' }), { focused: 'terminal' })
  assert.ok(!host.calls.some((c) => c.method === 'workspace.open'))
  await worker.deactivate()
})

test('名前を変えられるのは、ターミナルがあり、タスク名の付いていないセッションだけ', async () => {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws('w1', 'A')], truncated: false },
      'agents.list': {
        agents: [
          { terminalId: 't1', title: 'レビュー', agent: 'claude', state: 'waiting', stateStartedAt: 10 },
          { terminalId: 't2', title: 'タブ名', agent: 'claude', state: 'waiting', stateStartedAt: 10, task: { title: '頼んだ作業' } },
          { terminalId: null, title: 'ターミナルなし', agent: 'claude', state: 'waiting', stateStartedAt: 10 }
        ]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const { tasks } = await worker.request('tasks.list')
  assert.deepEqual(
    tasks.map((t) => [t.title, t.renamable]),
    [
      ['レビュー', true],
      ['頼んだ作業', false],
      ['ターミナルなし', false]
    ]
  )
  await worker.deactivate()
})

test('セッション名を変えると、1 ペインのタブではタブ名を、分割したタブではそのセッションの題名だけを変え、付けた名前を返す。空なら null を返す', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const titles = ['  新しい名前  ', '  ', '--json', '"a" $HOME', 'a\nb', 'x'.repeat(200)]
  const sent = ['新しい名前', '', '--json', '"a" $HOME', 'a b', 'x'.repeat(200)]
  const list = ['terminal', 'list', '--json']
  const renameAll = async (terminalId: string) => {
    const answers: unknown[] = []
    const calls = await withTerminalAnswer(terminalOk, async () => {
      for (const title of titles) answers.push(await worker.request('tasks.rename', { terminalId, title }))
    })
    assert.deepEqual(answers, sent.map((title) => ({ title: title || null })), terminalId)
    return calls
  }
  assert.deepEqual(
    await renameAll('t1'),
    sent.flatMap((title) => [
      list,
      ['terminal', 'rename', '--terminal', 't1', `--title=${title}`, '--json'],
      ['terminal', 'set-pane-title', '--terminal', 't1', '--title=', '--json']
    ])
  )
  assert.deepEqual(
    await renameAll('t2'),
    sent.flatMap((title) => [list, ['terminal', 'set-pane-title', '--terminal', 't2', `--title=${title}`, '--json']])
  )
  await worker.deactivate()
})

/** 失敗の code を返す。失敗しなければ null */
const codeOf = (promise: Promise<unknown>): Promise<{ code: string | undefined; message: string } | null> =>
  promise.then(
    () => null,
    (e: Error & { code?: string }) => ({ code: e.code, message: e.message })
  )

test('長すぎる名前と空のターミナルは、orca コマンドを呼ばずに失敗にする', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const calls = await withTerminalAnswer(terminalOk, async () => {
    assert.equal((await codeOf(worker.request('tasks.rename', { terminalId: 't1', title: 'x'.repeat(201) })))?.code, 'title_too_long')
    assert.equal((await codeOf(worker.request('tasks.rename', { terminalId: '', title: 'x' })))?.code, 'no_terminal')
  })
  assert.deepEqual(calls, [])
  await worker.deactivate()
})

test('orca コマンドのどれかが失敗したら続きを呼ばずに失敗にし、コマンド行と名前は渡さない', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  const commands = ['list', 'rename', 'set-pane-title']
  for (const [i, failing] of commands.entries()) {
    const calls = await withTerminalAnswer(
      (args) => {
        if (args[1] === failing) throw Object.assign(new Error(`Command failed: orca ${args.join(' ')}`), { code: 1 })
        return terminalOk(args)
      },
      async () => {
        const failure = await codeOf(worker.request('tasks.rename', { terminalId: 't1', title: '秘密の名前' }))
        assert.equal(failure?.code, 'rename_failed', failing)
        assert.ok(!failure?.message.includes('秘密の名前'))
        assert.ok(!failure?.message.includes('--title'))
      }
    )
    // 見つからない以外の失敗なので、やり直さない
    assert.deepEqual(calls.map((args) => args[1]), commands.slice(0, i + 1))
  }
  await worker.deactivate()
})

test('ターミナルの一覧が読めないか、一覧にターミナルがなければ、名前を変えずに失敗にする', async () => {
  const worker = await mountWorker(main, { host: mockHost() })
  for (const [terminalId, output] of [['t1', 'not json'], ['gone', TERMINALS]]) {
    const calls = await withTerminalAnswer(
      (args) => (args[1] === 'list' ? output : terminalOk(args)),
      async () => {
        assert.equal((await codeOf(worker.request('tasks.rename', { terminalId, title: 'x' })))?.code, 'rename_failed', terminalId)
      }
    )
    assert.deepEqual(calls, [['terminal', 'list', '--json']])
  }
  await worker.deactivate()
})

test('今あるワークスペースでエージェントを起動して、最初の依頼を送る', async () => {
  const host = mockHost({ results: { 'agent.launch': { terminalId: 'tnew' } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('start.run', { mode: 'workspace', agent: 'claude', workspaceId: 'w1', prompt: '  PR をレビューして  ' }), {
    workspaceId: 'w1',
    terminalId: 'tnew'
  })
  const call = host.calls.find((c) => c.method === 'agent.launch')
  assert.deepEqual(call?.params, { workspaceId: 'w1', agent: 'claude', prompt: 'PR をレビューして' })
  assert.ok(!host.calls.some((c) => c.method === 'workspace.open' || c.method === 'terminal.focus'))
  await worker.deactivate()
})

test('新しい worktree を作ってエージェントを起動する。ブランチ名が空なら渡さない', async () => {
  const host = mockHost({ results: { 'workspace.create': { workspaceId: 'wnew', terminalId: 'tnew' } } })
  const worker = await mountWorker(main, { host })
  await worker.request('start.run', { mode: 'new', agent: 'claude', projectId: 'p1', hostId: null, name: '  ', prompt: '直して' })
  await worker.request('start.run', { mode: 'new', agent: 'claude', projectId: 'p1', hostId: 'local', name: 'fix/x', prompt: '直して' })
  const calls = host.calls.filter((c) => c.method === 'workspace.create').map((c) => c.params)
  assert.deepEqual(calls, [
    { projectId: 'p1', agent: 'claude', prompt: '直して' },
    { projectId: 'p1', hostId: 'local', name: 'fix/x', agent: 'claude', prompt: '直して' }
  ])
  await worker.deactivate()
})

test('頼むことが空なら起動しない', async () => {
  const host = mockHost({ results: { 'agent.launch': { terminalId: 't' } } })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('start.run', { mode: 'workspace', agent: 'claude', workspaceId: 'w1', prompt: '  ' }))
  assert.ok(!host.calls.some((c) => c.method === 'agent.launch'))
  await worker.deactivate()
})

test('対応していないエージェントは起動しない', async () => {
  const host = mockHost({ results: { 'agent.launch': { terminalId: 't' }, 'workspace.create': { workspaceId: 'w', terminalId: 't' } } })
  const worker = await mountWorker(main, { host })
  await assert.rejects(worker.request('start.run', { mode: 'workspace', agent: 'unknown-agent', workspaceId: 'w1', prompt: '直して' }))
  await assert.rejects(worker.request('start.run', { mode: 'new', agent: 'unknown-agent', projectId: 'p1', hostId: null, prompt: '直して' }))
  assert.ok(!host.calls.some((c) => c.method === 'agent.launch' || c.method === 'workspace.create'))
  await worker.deactivate()
})

test('選べる場所とエージェントを返し、フォーカス中のワークスペースを既定にする', async () => {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws('w2', 'B'), ws('w1', 'A')], truncated: false },
      'project.list': {
        projects: [
          { id: 'p1', name: 'my-app', kind: 'git', hostId: 'local', path: '/r' },
          { id: 'p2', name: 'notes', kind: 'folder', hostId: 'local', path: '/n' },
          { id: 'p3', name: 'hidden', kind: 'git', hostId: 'local', path: '/h', hidden: true }
        ],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w2', branch: 'main', displayName: 'B', terminals: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  const t = await worker.request('start.targets')
  assert.deepEqual(t.workspaces.map((w) => w.label), ['my-app / A', 'my-app / B'])
  assert.deepEqual(t.projects, [{ id: 'p1', label: 'my-app', hostId: 'local' }])
  assert.equal(t.focusedWorkspaceId, 'w2')
  assert.deepEqual(t.agents, registeredAgents)
  await worker.deactivate()
})

test('「新しく頼む」には、Orca が起動できると検出したエージェントだけを出す', async () => {
  const asked = fakeInstalled(['codex'])
  const worker = await mountWorker(main, { host: mockHost({ results: startTargetsResults }) })
  const t = await worker.request('start.targets')
  assert.deepEqual(t.agents, [{ id: 'codex', label: 'Codex' }])
  assert.equal(asked.count, 1)
  await worker.deactivate()
  fakeInstalled()
})

test('「新しく頼む」のエージェントは、Orca の一覧の順でなく登録の順に並べる', async () => {
  fakeInstalled([...AGENTS.map((a) => a.id)].reverse())
  const worker = await mountWorker(main, { host: mockHost({ results: startTargetsResults }) })
  assert.deepEqual((await worker.request('start.targets')).agents, registeredAgents)
  await worker.deactivate()
  fakeInstalled()
})

test('「新しく頼む」で、Orca に確かめられなければ、全部を出す', async () => {
  for (const ids of [null, new Error('orca not found')]) {
    fakeInstalled(ids)
    const worker = await mountWorker(main, { host: mockHost({ results: startTargetsResults }) })
    assert.deepEqual((await worker.request('start.targets')).agents, registeredAgents, String(ids))
    await worker.deactivate()
  }
  fakeInstalled()
})

test('「新しく頼む」で、登録のどのエージェントも Orca の一覧になければ、全部を出す', async () => {
  for (const ids of [[], ['gemini']]) {
    fakeInstalled(ids)
    const worker = await mountWorker(main, { host: mockHost({ results: startTargetsResults }) })
    assert.deepEqual((await worker.request('start.targets')).agents, registeredAgents, ids.join(','))
    await worker.deactivate()
  }
  fakeInstalled()
})

/** 'start.targets' に要る host の答えを、起動先のワークスペースとプロジェクトを決めて作る */
const targetsWith = (workspaces: unknown[], projects: unknown[]) => ({
  'workspace.list': { workspaces, truncated: false },
  'project.list': { projects, truncated: false },
  'workspace.readContext': null
})
const project = (id: string, hostId: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'git',
  hostId,
  path: `/r/${id}`,
  ...extra
})

test('「新しく頼む」で、SSH 先のワークスペースがあれば、Orca に聞かずに全部を出す', async () => {
  const asked = fakeInstalled(['claude'])
  const workspaces = [ws('w1', 'A'), { ...ws('w2', 'B'), hostId: 'ssh:dev-box' }]
  const worker = await mountWorker(main, { host: mockHost({ results: targetsWith(workspaces, [project('p1', 'local')]) }) })
  assert.deepEqual((await worker.request('start.targets')).agents, registeredAgents)
  assert.equal(asked.count, 0)
  await worker.deactivate()
  fakeInstalled()
})

test('「新しく頼む」で、この Mac の外のプロジェクトだけがあっても、Orca に聞かずに全部を出す', async () => {
  for (const hostId of ['ssh:dev-box', 'runtime:r1']) {
    const asked = fakeInstalled(['claude'])
    const worker = await mountWorker(main, { host: mockHost({ results: targetsWith([], [project('p1', hostId)]) }) })
    assert.deepEqual((await worker.request('start.targets')).agents, registeredAgents, hostId)
    assert.equal(asked.count, 0, hostId)
    await worker.deactivate()
  }
  fakeInstalled()
})

test('「新しく頼む」で、起動先が全部この Mac のものなら、Orca の一覧にないエージェントを外す', async () => {
  const asked = fakeInstalled(['claude'])
  // hostId を記録していないワークスペース（null）も、この Mac のものとみなす
  const workspaces = [ws('w1', 'A'), { ...ws('w2', 'B'), hostId: null }]
  // 選択肢に出さないプロジェクト（フォルダ、隠したもの）は、外のものでも起動先に数えない
  const projects = [
    project('p1', 'local'),
    project('p2', 'ssh:dev-box', { kind: 'folder' }),
    project('p3', 'ssh:dev-box', { hidden: true })
  ]
  const worker = await mountWorker(main, { host: mockHost({ results: targetsWith(workspaces, projects) }) })
  const t = await worker.request('start.targets')
  assert.deepEqual(t.agents, [{ id: 'claude', label: 'Claude' }])
  assert.equal(asked.count, 1)
  assert.deepEqual(t.projects, [{ id: 'p1', label: 'p1', hostId: 'local' }])
  await worker.deactivate()
  fakeInstalled()
})

test('一覧の agents は、Orca の一覧にないエージェントも含めて登録の全部を返し、Orca には聞かない', async () => {
  const asked = fakeInstalled(['claude'])
  const host = mockHost({ results: { 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual((await worker.request('tasks.list')).agents, registeredAgents)
  await worker.deactivate()
  assert.equal(asked.count, 0)
  fakeInstalled()
})

test('Orca の一覧にないエージェントを指定されても、起動を試みる', async () => {
  fakeInstalled(['claude'])
  const host = mockHost({ results: { 'agent.launch': { terminalId: 'tnew' } } })
  const worker = await mountWorker(main, { host })
  await worker.request('start.run', { mode: 'workspace', agent: 'codex', workspaceId: 'w1', prompt: '直して' })
  assert.deepEqual(host.calls.find((c) => c.method === 'agent.launch')?.params, { workspaceId: 'w1', agent: 'codex', prompt: '直して' })
  await worker.deactivate()
  fakeInstalled()
})
