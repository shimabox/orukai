import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { SUCCESS_MESSAGE_MS, editBranch, editPrompt, replaceScheduler } from './start'
import type { Task } from './protocol'

const task2 = (key: string, title: string, question: string): Task => ({ ...task(key, title, 'done'), question })

const CLAUDE = { id: 'claude', label: 'Claude' }
const CODEX = { id: 'codex', label: 'Codex' }

const has = (view: { tree(): unknown }, text: string) => JSON.stringify(view.tree()).includes(text)

const task = (key: string, title: string, state: Task['state']): Task => ({
  key,
  agent: 'claude',
  terminalId: key,
  sessionId: null,
  workspaceId: 'w1',
  workspaceName: 'レビュー',
  project: 'my-app',
  branch: 'main',
  title,
  state,
  stateStartedAt: Date.now(),
  question: null,
  renamable: true
})

test('状態ごとに並べ、押すとそのセッションへ移る', async () => {
  const focused: unknown[] = []
  const host = mockHost({
    requests: {
      'tasks.list': () => ({
        tasks: [task('t1', 'PR をレビューする', 'waiting'), task('t2', 'テストを直す', 'working'), task('t3', '終わった作業', 'done')],
        agents: [CLAUDE], failedWorkspaces: 0
      }),
      'tasks.focus': (input) => {
        focused.push(input)
        return { focused: 'terminal' }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  assert.ok(has(view, '返事が要る'))
  assert.ok(has(view, '"border":"warning"'))
  assert.ok(has(view, 'PR をレビューする'))
  assert.ok(has(view, 'テストを直す'))

  await view.press({ type: 'ListItem', label: 'PR をレビューする' })
  assert.deepEqual(focused, [{ terminalId: 't1', workspaceId: 'w1' }])
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('質問で終わったセッションは返事が要るに入れ、質問の文を出す', async () => {
  const host = mockHost({
    requests: {
      'tasks.list': () => ({
        tasks: [task2('q1', '確認したい作業', 'push してよいですか？'), task('t3', '終わった作業', 'done')],
        agents: [CLAUDE], failedWorkspaces: 0
      })
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  const tree = JSON.stringify(view.tree())
  const needs = tree.slice(tree.indexOf('"border":"warning"'), tree.indexOf('"label":"待機中"'))
  assert.ok(needs.includes('確認したい作業'))
  assert.ok(needs.includes('「push してよいですか？」'))
  assert.ok(!needs.includes('終わった作業'))
  await view.unmount()
})

test('待機中は 1 日以内とそれより前に分け、前のものは畳む', async () => {
  const old = { ...task('o1', '先週の作業', 'done'), stateStartedAt: Date.now() - 3 * 24 * 60 * 60 * 1000 }
  const host = mockHost({
    requests: { 'tasks.list': () => ({ tasks: [task('r1', 'さっきの作業', 'done'), old], agents: [CLAUDE], failedWorkspaces: 0 }) }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  const tree = JSON.stringify(view.tree())
  const recent = tree.slice(0, tree.indexOf('待機中（1日より前）'))
  assert.ok(recent.includes('さっきの作業'))
  assert.ok(!recent.includes('先週の作業'))
  assert.ok(tree.includes('待機中（1日より前） 1 件'))
  await view.unmount()
})

test('セッションがなければそう出す', async () => {
  const host = mockHost({ requests: { 'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }) } })
  const view = await mount(panel, { host, locale: 'ja' })
  assert.ok(has(view, 'セッションはありません'))
  assert.ok(has(view, 'Orca のターミナルで Claude を動かすと、ここに出ます。'))
  await view.unmount()
})

test('新しく頼む欄から、フォーカス中のワークスペースで頼む', async () => {
  const started: unknown[] = []
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({
        agents: [CLAUDE],
        workspaces: [
          { id: 'w1', label: 'my-app / A' },
          { id: 'w2', label: 'my-app / B' }
        ],
        projects: [{ id: 'p1', label: 'my-app', hostId: 'local' }],
        focusedWorkspaceId: 'w2'
      }),
      'start.run': (input) => {
        started.push(input)
        return { workspaceId: 'w2', terminalId: 't9' }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  await view.type({ label: '頼むこと' }, 'PR をレビューして')
  await view.press({ text: 'Claudeに頼む' })
  assert.deepEqual(started, [{ mode: 'workspace', agent: 'claude', workspaceId: 'w2', prompt: 'PR をレビューして' }])
  assert.ok(has(view, '頼みました'))
  // 次を書き始めたら消える
  await view.type({ label: '頼むこと' }, '次')
  assert.ok(!has(view, '頼みました'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('「頼みました」は5秒で消え、失敗の知らせは残る', async () => {
  // 時間を待たずに進めるため、タイマーを差し替える
  const pending: { fn: () => void; ms: number }[] = []
  replaceScheduler({
    set: (fn, ms) => pending.push({ fn, ms }) - 1,
    clear: (handle) => {
      pending[handle as number] = { fn: () => {}, ms: -1 }
    }
  })
  let fail = false
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' }),
      'start.run': () => {
        if (fail) throw new Error('起動できません')
        return { workspaceId: 'w1', terminalId: 't1' }
      }
    }
  })
  try {
    const view = await mount(panel, { host, locale: 'ja' })
    await view.type({ label: '頼むこと' }, 'A')
    await view.press({ text: 'Claudeに頼む' })
    assert.ok(has(view, '頼みました'))
    const timer = pending.at(-1)
    assert.equal(timer?.ms, SUCCESS_MESSAGE_MS)
    timer?.fn() // 5秒たった
    await view.settled()
    assert.ok(!has(view, '頼みました'))

    // 失敗の知らせには、消すタイマーを掛けない
    fail = true
    const before = pending.length
    await view.type({ label: '頼むこと' }, 'B')
    await view.press({ text: 'Claudeに頼む' })
    assert.ok(has(view, '頼めませんでした'))
    assert.equal(pending.length, before)
    await view.unmount()
  } finally {
    replaceScheduler()
  }
})

test('Orcaが英語なら英語で出す', async () => {
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [task('t1', 'Review PR', 'waiting'), { ...task('t2', '', 'working') }], agents: [CLAUDE], failedWorkspaces: 0 })
    }
  })
  const view = await mount(panel, { host, locale: 'en-US' })
  assert.ok(has(view, 'Needs reply'))
  assert.ok(has(view, 'Working'))
  assert.ok(has(view, '(untitled)'))
  assert.ok(has(view, 'Waiting for a permission prompt'))
  assert.ok(!has(view, '返事が要る'))
  await view.unmount()
})

/** 描いた木から、最初に見つかった type の部品の props を返す */
function propsOf(view: { tree(): unknown }, type: string): Record<string, unknown> | null {
  const walk = (node: unknown): Record<string, unknown> | null => {
    if (!node || typeof node !== 'object') return null
    const n = node as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
    if (n.type === type) return n.props ?? {}
    for (const child of n.children ?? []) {
      const found = walk(child)
      if (found) return found
    }
    return null
  }
  return walk(view.tree())
}

test('入力欄に値を渡し直さず、下書きは残し、頼んだら空にする', async () => {
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' }),
      'start.run': () => ({ workspaceId: 'w1', terminalId: 't1' })
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    // 描画し直すたびに値を渡すと、変換中の文字が上書きされる。value ではなく defaultValue で渡す
    assert.ok(!('value' in (propsOf(view, 'Textarea') ?? {})))

    await view.type({ label: '頼むこと' }, 'PR をレビュー')
    // パネルを閉じても残るよう、下書きを覚えておく
    assert.equal(view.persisted.plugin.startPrompt, 'PR をレビュー')

    await view.press({ text: 'Claudeに頼む' })
    assert.equal(view.persisted.plugin.startPrompt, '')
    assert.equal(propsOf(view, 'Textarea')?.defaultValue, '')
  } finally {
    await view.unmount()
  }
})

test('頼むことの欄で Cmd+Enter を押すと、ボタンと同じように頼む。空のときは頼まない', async () => {
  const started: unknown[] = []
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' }),
      'start.run': (input) => {
        started.push(input)
        return { workspaceId: 'w1', terminalId: 't1' }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    await view.submit({ label: '頼むこと' })
    assert.deepEqual(started, [])

    await view.type({ label: '頼むこと' }, 'PR をレビュー')
    await view.submit({ label: '頼むこと' })
    assert.deepEqual(started, [{ mode: 'workspace', agent: 'claude', workspaceId: 'w1', prompt: 'PR をレビュー' }])
    assert.equal(view.persisted.plugin.startPrompt, '')
    assert.ok(has(view, '頼みました'))
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

/** 'start.run' の答えを、resolve を呼ぶまで遅らせる。called は 'start.run' が呼ばれたら解ける */
function deferredRun() {
  let resolve: () => void = () => {}
  let markCalled: () => void = () => {}
  const called = new Promise<void>((r) => {
    markCalled = r
  })
  const started: unknown[] = []
  const run = (input: unknown) => {
    started.push(input)
    markCalled()
    return new Promise<{ workspaceId: string; terminalId: string }>((r) => {
      resolve = () => r({ workspaceId: 'w1', terminalId: 't1' })
    })
  }
  return { run, started, called, resolve: () => resolve() }
}

/** 終わらないまま止まらないよう、時間を区切る */
function within<T>(ms: number, p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} が ${ms}ms で終わらない`)), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

// 押したボタンの処理が終わるまで、view.type などの次の操作は始まらない。
// 起動を待つ間の入力は、欄の onChange と同じ editPrompt・editBranch を直接呼んで作る

test('起動を待つ間に頼むことを書き換えたら、頼めても書き換えた内容を残す', async () => {
  const deferred = deferredRun()
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' }),
      'start.run': deferred.run
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    await view.type({ label: '頼むこと' }, 'PR をレビュー')
    const pressing = view.press({ text: 'Claudeに頼む' })
    await within(2000, deferred.called, 'start.run の呼び出し')
    assert.equal(deferred.started.length, 1)
    const keyBefore = view.find({ label: '頼むこと' })?.key
    assert.ok(keyBefore)
    // 待っている間に、次の依頼を書き始める
    editPrompt('次の依頼')
    deferred.resolve()
    await within(2000, pressing, '頼むボタン')
    assert.ok(has(view, '頼みました'))
    assert.equal(view.persisted.plugin.startPrompt, '次の依頼')
    // 書いている途中の文字を消さないよう、欄を作り直さない
    assert.equal(view.find({ label: '頼むこと' })?.key, keyBefore)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('新しい worktree での起動を待つ間、書き換えなかった欄は空にし、書き換えた欄は残す', async () => {
  const deferred = deferredRun()
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({
        agents: [CLAUDE],
        workspaces: [{ id: 'w1', label: 'my-app / A' }],
        projects: [{ id: 'p1', label: 'my-app', hostId: 'local' }],
        focusedWorkspaceId: 'w1'
      }),
      'start.run': deferred.run
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    await view.select({ label: '場所' }, 'new')
    await view.type({ label: 'ブランチ名' }, 'fix/a')
    await view.type({ label: '頼むこと' }, '直して')
    const pressing = view.press({ text: 'Claudeに頼む' })
    await within(2000, deferred.called, 'start.run の呼び出し')
    assert.deepEqual(deferred.started, [
      { mode: 'new', agent: 'claude', projectId: 'p1', hostId: 'local', name: 'fix/a', prompt: '直して' }
    ])
    const promptKey = view.find({ label: '頼むこと' })?.key
    const branchKey = view.find({ label: 'ブランチ名' })?.key
    assert.ok(promptKey && branchKey)
    // 待っている間に、ブランチ名だけ書き換える
    editBranch('fix/b')
    deferred.resolve()
    await within(2000, pressing, '頼むボタン')
    assert.ok(has(view, '頼みました'))
    // 書き換えなかった頼むことは、今までどおり空にして作り直す
    assert.equal(view.persisted.plugin.startPrompt, '')
    assert.equal(propsOf(view, 'Textarea')?.defaultValue, '')
    assert.notEqual(view.find({ label: '頼むこと' })?.key, promptKey)
    // 書き換えたブランチ名は残し、作り直さない
    assert.equal(view.persisted.plugin.startBranch, 'fix/b')
    assert.equal(view.find({ label: 'ブランチ名' })?.key, branchKey)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('パネルを開き直しても、下書きが残っている', async () => {
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' })
    }
  })
  const view = await mount(panel, { host, locale: 'ja', persisted: { plugin: { startPrompt: '書きかけの依頼' } } })
  try {
    assert.equal(propsOf(view, 'Textarea')?.defaultValue, '書きかけの依頼')
  } finally {
    await view.unmount()
  }
})

test('待機中も畳め、畳んだことを覚える', async () => {
  const host = mockHost({
    requests: { 'tasks.list': () => ({ tasks: [task('r1', 'さっきの作業', 'done')], agents: [CLAUDE], failedWorkspaces: 0 }) }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    // 初めは開いている
    assert.equal(propsOf(view, 'Collapsible') && has(view, 'さっきの作業'), true)
    await view.toggle({ type: 'Collapsible', label: '待機中 1 件' })
    assert.equal(view.persisted.plugin.recentOpen, false)
  } finally {
    await view.unmount()
  }
})

test('エージェントが 1 つなら、選ぶ欄もエージェントの名前も出さない', async () => {
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [task('t1', 'テストを直す', 'working')], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' })
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    assert.ok(!has(view, '"label":"エージェント"'))
    assert.ok(has(view, 'my-app / レビュー'))
    assert.ok(!has(view, 'Claude · '))
  } finally {
    await view.unmount()
  }
})

test('エージェントが 2 つ以上なら、行にエージェントの名前を出し、頼む相手を選べる', async () => {
  const started: unknown[] = []
  const host = mockHost({
    requests: {
      'tasks.list': () => ({
        tasks: [task('t1', 'テストを直す', 'working'), { ...task('t2', '型を直す', 'working'), agent: 'codex' }],
        agents: [CLAUDE, CODEX],
        failedWorkspaces: 0
      }),
      'start.targets': () => ({ agents: [CLAUDE, CODEX], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' }),
      'start.run': (input) => {
        started.push(input)
        return { workspaceId: 'w1', terminalId: 't9' }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    assert.ok(has(view, 'Claude · my-app / レビュー'))
    assert.ok(has(view, 'Codex · my-app / レビュー'))
    // 初めは先頭のエージェント
    assert.ok(has(view, 'Claudeに頼む'))
    await view.select({ label: 'エージェント' }, 'codex')
    assert.ok(has(view, 'Codexに頼む'))
    // 選んだエージェントは覚えておく
    assert.equal(view.persisted.plugin.startAgent, 'codex')
    await view.type({ label: '頼むこと' }, '直して')
    await view.press({ text: 'Codexに頼む' })
    assert.deepEqual(started, [{ mode: 'workspace', agent: 'codex', workspaceId: 'w1', prompt: '直して' }])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('覚えていたエージェントがもう選べなければ、先頭のエージェントにする', async () => {
  const host = mockHost({
    requests: {
      'tasks.list': () => ({ tasks: [], agents: [CLAUDE], failedWorkspaces: 0 }),
      'start.targets': () => ({ agents: [CLAUDE], workspaces: [{ id: 'w1', label: 'my-app / A' }], projects: [], focusedWorkspaceId: 'w1' })
    }
  })
  const view = await mount(panel, { host, locale: 'ja', persisted: { plugin: { startAgent: 'gone' } } })
  try {
    assert.ok(has(view, 'Claudeに頼む'))
  } finally {
    await view.unmount()
  }
})
