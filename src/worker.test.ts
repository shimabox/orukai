import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { replaceCommandRunner } from './agents/orca-cli'
import { AGENTS } from './agents/registry'
import * as main from './worker'

/** 登録したエージェントの一覧。登録に足しても、ここを直さずに済むよう登録から作る */
const registeredAgents = AGENTS.map((a) => ({ id: a.id, label: a.label }))

/**
 * orca コマンドの実行を、本物を起動しない偽物に差し替える。ワーカーは起動時にパネルの key を調べる
 * （orca plugin list）ので、差し替えないとテストのたびに本物の orca コマンドが動く。
 * 呼ばれた実行ファイルと引数を cliCalls に残す
 */
const cliCalls: { cli: string; args: string[] }[] = []
replaceCommandRunner(async (cli, args) => {
  cliCalls.push({ cli, args })
  throw Object.assign(new Error(`fake orca: ${args.join(' ')}`), { code: 'ENOENT' })
})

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

test('ワークスペースをまたいで、対応するエージェントの会話だけを集める', async () => {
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
