import { atom } from 'orca'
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
  // 待機中の欄は、畳める欄の見出しから始まる
  const idleStart = tree.indexOf('待機中 1 件')
  assert.ok(idleStart > 0)
  const needs = tree.slice(tree.indexOf('"border":"warning"'), idleStart)
  assert.ok(needs.includes('確認したい作業'))
  assert.ok(needs.includes('「push してよいですか？」'))
  assert.ok(!needs.includes('終わった作業'))
  const idle = tree.slice(idleStart)
  assert.ok(idle.includes('終わった作業'))
  assert.ok(!idle.includes('確認したい作業'))
  assert.ok(!idle.includes('push してよいですか？'))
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

/** 条件が成り立つまで待つ。操作が終わるのを待てない、途中の表示を見るのに使う */
async function waitFor(done: () => boolean, what: string): Promise<void> {
  const limit = Date.now() + 2000
  while (!done()) {
    if (Date.now() > limit) throw new Error(`${what} が 2000ms で現れない`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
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

/** 名前を変えるテストの下ごしらえ。tasks を書き換えて refresh() すると、一覧が変わる */
async function mountRename(
  initial: Task[],
  rename: (input: { terminalId: string; title: string }) => { title: string | null } | Promise<{ title: string | null }> = ({ title }) => ({
    title: title || null
  }),
  options: { locale?: string; persisted?: Record<string, unknown>; focusFails?: boolean } = {}
) {
  // answer は、一覧の答えの欠けを変えるのに使う
  const state = {
    tasks: initial,
    answer: {} as { failedWorkspaces?: number; truncated?: boolean },
    lists: 0,
    renames: [] as unknown[],
    focused: [] as unknown[]
  }
  const host = mockHost({
    requests: {
      'tasks.list': () => {
        state.lists++
        return { tasks: state.tasks, agents: [CLAUDE], failedWorkspaces: 0, ...state.answer }
      },
      'tasks.focus': (input) => {
        state.focused.push(input)
        if (options.focusFails) throw new Error('移れません')
        return { focused: 'terminal' }
      },
      'tasks.rename': (input) => {
        state.renames.push(input)
        return rename(input)
      }
    }
  })
  const view = await mount(panel, { host, locale: options.locale ?? 'ja', persisted: { plugin: options.persisted ?? {} } })
  /** 一覧を tasks に変えて取り直す */
  const refreshWith = async (tasks: Task[]) => {
    state.tasks = tasks
    await panel.refresh()
    await view.settled()
  }
  return { view, state, refreshWith }
}

const HINT = 'Enterで保存、空なら名前を消します'
const NAME = { type: 'Input', label: '新しいセッション名' }
const CANCEL = { type: 'IconButton', label: 'やめる' }
const pencil = (title: string) => ({ type: 'IconButton', label: `「${title}」のセッション名を変える` })
const row = (title: string) => ({ type: 'ListItem', label: title })

type View = Awaited<ReturnType<typeof mountRename>>['view']

/** 出ているすべての鉛筆の、読み上げ用の名前 */
const pencils = (view: View) =>
  view.findAll({ type: 'IconButton' }).filter((n) => n.props.icon === 'edit').map((n) => n.props.label)

/** 行を押して鉛筆を出し、その鉛筆を押して編集を始める */
async function edit(view: View, title: string): Promise<void> {
  await view.press(row(title))
  await view.press(pencil(title))
}

test('鉛筆は最後に押した行にだけ出る。開いた直後と、変えられない行を押したあとは出ない', async () => {
  const { view, state } = await mountRename([
    task('t1', '直す', 'working'),
    task('t2', 'ほか', 'waiting'),
    { ...task('t3', '頼んだ作業', 'working'), renamable: false },
    { ...task('t4', 'ターミナルなし', 'done'), terminalId: null, renamable: false }
  ])
  try {
    assert.deepEqual(pencils(view), [])
    // 読み上げ用の名前（label）には題名を入れ、ツールチップには入れない
    await view.press(row('直す'))
    assert.deepEqual(pencils(view), ['「直す」のセッション名を変える'])
    assert.equal(view.find(pencil('直す'))?.props.tooltip, 'セッション名を変える')
    assert.equal(view.find(pencil('直す'))?.props.size, 'xs')

    await view.press(row('ほか'))
    assert.deepEqual(pencils(view), ['「ほか」のセッション名を変える'])
    for (const title of ['頼んだ作業', 'ターミナルなし']) {
      await view.press(row('ほか'))
      await view.press(row(title))
      assert.deepEqual(pencils(view), [], title)
    }
    // どの行も、押せば移る
    const to = (terminalId: string | null) => ({ terminalId, workspaceId: 'w1' })
    assert.deepEqual(state.focused, [to('t1'), to('t2'), to('t2'), to('t3'), to('t2'), to(null)])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('移れなくても、押した行に鉛筆が出る', async () => {
  const { view, state } = await mountRename([task('t1', '直す', 'working')], undefined, { focusFails: true })
  try {
    await view.press(row('直す'))
    assert.equal(state.focused.length, 1)
    assert.ok(has(view, '移れません'))
    assert.deepEqual(pencils(view), ['「直す」のセッション名を変える'])
  } finally {
    await view.unmount()
  }
})

test('鉛筆は、押したセッションが別の欄へ移っても付いていき、一覧から消えて戻ったら戻る', async () => {
  const other = task('t2', 'ほか', 'working')
  const { view, refreshWith } = await mountRename([task('t1', '直す', 'working'), other])
  try {
    await view.press(row('直す'))
    await refreshWith([task('t1', '直す', 'waiting'), other])
    assert.deepEqual(pencils(view), ['「直す」のセッション名を変える'])
    await refreshWith([other])
    assert.deepEqual(pencils(view), [])
    await refreshWith([task('t1', '直す', 'done'), other])
    assert.deepEqual(pencils(view), ['「直す」のセッション名を変える'])
  } finally {
    await view.unmount()
  }
})

test('鉛筆を押しても移らない。編集中もほかの行は押せて、鉛筆はそちらに出し、書きかけは残す', async () => {
  const { view, state } = await mountRename([
    task('t1', '直す', 'working'),
    task('t2', 'ほか', 'working'),
    { ...task('t3', '頼んだ作業', 'working'), renamable: false }
  ])
  try {
    await view.press(row('直す'))
    assert.equal(state.focused.length, 1)
    await view.press(pencil('直す'))
    assert.equal(state.focused.length, 1)
    assert.equal(view.findAll(NAME).length, 1)
    assert.deepEqual(pencils(view), [])
    // 押せなくなるのは編集中の行だけ
    assert.equal(view.find(row('直す'))?.props.onPress, undefined)
    for (const title of ['ほか', '頼んだ作業']) assert.notEqual(view.find(row(title))?.props.onPress, undefined, title)

    await view.type(NAME, '書きかけ', { replace: true })
    const key = view.find(NAME)?.key
    await view.press(row('ほか'))
    assert.deepEqual(state.focused.at(-1), { terminalId: 't2', workspaceId: 'w1' })
    assert.deepEqual(pencils(view), ['「ほか」のセッション名を変える'])
    assert.equal(view.find(NAME)?.key, key)
    assert.equal(view.valueOf(NAME), '書きかけ')

    // 名前を変えられない行も押せば移り、鉛筆はどこにも出ず、書きかけは残る
    await view.press(row('頼んだ作業'))
    assert.equal(state.focused.length, 3)
    assert.deepEqual(state.focused.at(-1), { terminalId: 't3', workspaceId: 'w1' })
    assert.deepEqual(pencils(view), [])
    assert.equal(view.find(NAME)?.key, key)
    assert.equal(view.valueOf(NAME), '書きかけ')

    // 編集をやめても、鉛筆は最後に押した行のまま
    await view.press(row('ほか'))
    await view.press(CANCEL)
    assert.deepEqual(pencils(view), ['「ほか」のセッション名を変える'])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

/** パネルのいちばん外側に並ぶ部品ごとに、中に出ている文と名前（title・label）のうち wanted にあるものを、上からの順に返す */
function layoutOf(view: { tree(): unknown }, wanted: string[]): string[][] {
  type Node = { props?: Record<string, unknown>; children?: unknown[] }
  const collect = (node: unknown): unknown[] => {
    if (!node || typeof node !== 'object') return [node]
    const { props, children } = node as Node
    return [props?.title, props?.label, ...(children ?? []).flatMap(collect)]
  }
  return ((view.tree() as Node).children ?? [])
    .map((child) => [...new Set(collect(child))].filter((text): text is string => wanted.includes(text as string)))
    .filter((found) => found.length > 0)
}

test('件数と更新ボタンの行は、「新しく頼む」欄と失敗の知らせの下、一覧のすぐ上に置く', async () => {
  const wanted = [
    '新しく頼む', 'うまくいきませんでした', '1 件のワークスペースは読めませんでした',
    '2 件のセッション', '0 件のセッション', '取り直す',
    '返事が要る', '待機中 1 件', 'セッションはありません'
  ]
  let listed = [task('t1', '直す', 'waiting'), task('t2', '終わった作業', 'done')]
  let fail = false
  const host = mockHost({
    requests: {
      'tasks.list': () => {
        if (fail) throw new Error('読めません')
        return { tasks: listed, agents: [CLAUDE], failedWorkspaces: 1 }
      }
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    const FAILED = ['1 件のワークスペースは読めませんでした']
    assert.deepEqual(layoutOf(view, wanted), [
      ['新しく頼む'], FAILED, ['2 件のセッション', '取り直す'], ['返事が要る'], ['待機中 1 件']
    ])

    // 取得に失敗した知らせは、行の上に出す
    fail = true
    await panel.refresh()
    await view.settled()
    assert.deepEqual(layoutOf(view, wanted), [
      ['新しく頼む'], ['うまくいきませんでした'], FAILED, ['2 件のセッション', '取り直す'], ['返事が要る'], ['待機中 1 件']
    ])

    // セッションがなくても行は出し、案内はその下に出す
    fail = false
    listed = []
    await panel.refresh()
    await view.settled()
    assert.deepEqual(layoutOf(view, wanted), [
      ['新しく頼む'], FAILED, ['0 件のセッション', '取り直す'], ['セッションはありません']
    ])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('鉛筆を押して名前を書き換え、Enter を押すと保存し、一覧を取り直す', async () => {
  const { view, state } = await mountRename([task('t1', '直す', 'waiting')])
  try {
    assert.ok(!has(view, HINT))
    await edit(view, '直す')
    // 描き直すたびに値を渡すと、変換中の文字が上書きされる。value ではなく defaultValue で渡す
    const input = view.find(NAME)
    assert.equal(input?.props.defaultValue, '直す')
    for (const prop of ['value', 'placeholder']) assert.ok(!(prop in (input?.props ?? {})), prop)
    assert.ok(has(view, HINT))
    assert.ok(view.find(CANCEL))
    assert.equal(view.find(pencil('直す')), null)

    const lists = state.lists
    // 保存のあとに取り直したことが分かるよう、取り直しでは別の題名を返す
    state.tasks = [task('t1', '取り直した名前', 'waiting')]
    await view.type(NAME, '  新しい名前 ', { replace: true, submit: true })
    await view.settled()
    assert.deepEqual(state.renames, [{ terminalId: 't1', title: '新しい名前' }])
    assert.equal(state.lists, lists + 1)
    assert.equal(view.find(NAME), null)
    assert.ok(view.find(row('取り直した名前')))
    // 行は元に戻り、また鉛筆が出る
    assert.ok(view.find(pencil('取り直した名前')))
    assert.ok(!has(view, HINT))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('付けた名前は、一覧の取り直しを待たずに出す', async () => {
  let release: () => void = () => {}
  let hold = false
  const listed = [task('t1', '直す', 'working')]
  const host = mockHost({
    requests: {
      'tasks.list': () => {
        const answer = { tasks: listed, agents: [CLAUDE], failedWorkspaces: 0 }
        return hold ? new Promise<typeof answer>((resolve) => (release = () => resolve(answer))) : answer
      },
      'tasks.focus': () => ({ focused: 'terminal' }),
      'tasks.rename': () => ({ title: '新しい名前' })
    }
  })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    await edit(view, '直す')
    hold = true
    const typing = view.type(NAME, '新しい名前', { replace: true, submit: true })
    await waitFor(() => view.find(row('新しい名前')) !== null, '付けた名前の表示')
    assert.equal(view.find(NAME), null)
    hold = false
    release()
    await within(2000, typing, '名前の保存')
  } finally {
    await view.unmount()
  }
})

test('空で保存すると付けた名前を消すよう頼み、書き換えずに Enter を押したら何も頼まずに閉じる', async () => {
  const { view, state, refreshWith } = await mountRename([task('t1', '直す', 'working')])
  try {
    await edit(view, '直す')
    await view.submit(NAME)
    assert.deepEqual(state.renames, [])
    assert.equal(view.find(NAME), null)

    // 編集の間に自動の題名が変わっても、書き換えていない古い題名を付けない
    await view.press(pencil('直す'))
    await refreshWith([task('t1', '変わった題名', 'working')])
    assert.ok(view.find(row('変わった題名')))
    await view.submit(NAME)
    assert.deepEqual(state.renames, [])
    assert.equal(view.find(NAME), null)

    await view.press(pencil('変わった題名'))
    await view.type(NAME, '', { replace: true, submit: true })
    await view.settled()
    assert.deepEqual(state.renames, [{ terminalId: 't1', title: '' }])
    assert.equal(view.find(NAME), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('保存中は入力欄と鉛筆を無効にし、重ねて頼まない', async () => {
  let resolve: () => void = () => {}
  const { view, state } = await mountRename(
    [task('t1', '直す', 'working'), task('t2', 'ほか', 'working')],
    () => new Promise((r) => (resolve = () => r({ title: '新しい名前' })))
  )
  try {
    await edit(view, '直す')
    // 編集中にほかの行を押し、そちらに鉛筆を出しておく
    await view.press(row('ほか'))
    const typing = view.type(NAME, '新しい名前', { replace: true, submit: true })
    await waitFor(() => has(view, '保存しています'), '保存中の表示')
    assert.equal(state.renames.length, 1)
    assert.equal(view.find(NAME)?.disabled, true)
    assert.equal(view.find(pencil('ほか'))?.disabled, true)
    assert.equal(view.find(CANCEL), null)
    // 無効にした表示が間に合わずに届いた操作も、無視する。保存が終わるまで次の操作は始まらないので、直接呼ぶ
    await panel.saveTitle(task('t1', '直す', 'working'), '別の名前')
    panel.startEditing(task('t2', 'ほか', 'working'))
    panel.cancelEditing()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(state.renames.length, 1)
    assert.equal(view.findAll(NAME).length, 1)
    assert.equal(view.find(NAME)?.props.defaultValue, '新しい名前')

    resolve()
    await within(2000, typing, '名前の保存')
    await view.settled()
    assert.deepEqual(state.renames, [{ terminalId: 't1', title: '新しい名前' }])
    assert.equal(view.find(NAME), null)
    assert.equal(view.find(pencil('ほか'))?.disabled, false)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('「やめる」を押すか、ほかのセッションの鉛筆を押すと、何も頼まずに下書きを捨てる', async () => {
  const { view, state } = await mountRename([task('t1', '直す', 'working'), task('t2', 'ほか', 'working')])
  try {
    await edit(view, '直す')
    await view.type(NAME, '書きかけ', { replace: true })
    await view.press(CANCEL)
    assert.equal(view.find(NAME), null)

    // 押した行に鉛筆が戻るので、行を押し直さずに編集し直せる
    await view.press(pencil('直す'))
    assert.equal(view.find(NAME)?.props.defaultValue, '直す')
    await view.type(NAME, '書きかけ', { replace: true })
    await edit(view, 'ほか')
    // 編集中の行は 1 つだけ
    assert.equal(view.findAll(NAME).length, 1)
    assert.equal(view.find(NAME)?.props.defaultValue, 'ほか')

    await edit(view, '直す')
    assert.equal(view.find(NAME)?.props.defaultValue, '直す')
    assert.deepEqual(state.renames, [])
  } finally {
    await view.unmount()
  }
})

test('編集中に取り直してセッションが別の欄へ移っても、下書きは残る。畳んだ欄は編集の間だけ開く', async () => {
  // 待機中の欄は、初めから畳んでおく
  const { view, state, refreshWith } = await mountRename([task('t1', '直す', 'working')], undefined, { persisted: { recentOpen: false } })
  const idle = task('t1', '直す', 'done')
  const recent = { type: 'Collapsible', label: '待機中 1 件' }
  try {
    await edit(view, '直す')
    await view.type(NAME, '書きかけ', { replace: true })
    // 同じ欄のまま取り直しても、入力欄を作り直さない
    const key = view.find(NAME)?.key
    await refreshWith([task('t1', '直す', 'working')])
    assert.equal(view.find(NAME)?.key, key)
    assert.equal(view.valueOf(NAME), '書きかけ')

    await refreshWith([idle])
    assert.equal(view.find(recent)?.props.open, true)
    assert.equal(view.find(NAME)?.props.defaultValue, '書きかけ')
    // 覚えている開閉は書き換えない
    assert.equal(view.persisted.plugin.recentOpen, false)

    await view.press(CANCEL)
    assert.equal(view.find(recent)?.props.open, false)
    assert.equal(view.find(row('直す')), null)
    assert.deepEqual(state.renames, [])
  } finally {
    await view.unmount()
  }
})

test('編集中に畳む操作をしても入力欄は見えたままで、編集が終わったときに畳まれる', async () => {
  const { view } = await mountRename([task('t1', '直す', 'done')])
  const recent = { type: 'Collapsible', label: '待機中 1 件' }
  try {
    await edit(view, '直す')
    await view.toggle(recent)
    assert.equal(view.persisted.plugin.recentOpen, false)
    assert.ok(view.find(NAME))
    await view.press(CANCEL)
    assert.equal(view.find(recent)?.props.open, false)
  } finally {
    await view.unmount()
  }
})

test('編集中にセッションが消えるか、名前を変えられなくなったら入力欄を出さず、戻ったら下書きも戻る', async () => {
  const { view, refreshWith } = await mountRename([task('t1', '直す', 'working')])
  try {
    await edit(view, '直す')
    await view.type(NAME, '書きかけ', { replace: true })
    await refreshWith([])
    assert.equal(view.find(NAME), null)
    await refreshWith([{ ...task('t1', '直す', 'working'), renamable: false }])
    assert.equal(view.find(NAME), null)
    await refreshWith([task('t1', '直す', 'working')])
    assert.equal(view.find(NAME)?.props.defaultValue, '書きかけ')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('名前を変えられなかったら、下書きを残して知らせ、書き始めたら知らせを消す', async () => {
  const { view, state } = await mountRename([task('t1', '直す', 'working')], () => {
    throw new Error('内部のくわしい文')
  })
  try {
    await edit(view, '直す')
    const lists = state.lists
    await view.type(NAME, '新しい名前', { replace: true, submit: true })
    await view.settled()
    assert.ok(has(view, 'セッション名を変えられませんでした'))
    assert.ok(!has(view, '内部のくわしい文'))
    // 失敗の文は、案内の代わりに出す
    assert.ok(!has(view, HINT))
    assert.equal(view.find(NAME)?.props.defaultValue, '新しい名前')
    assert.equal(view.find(NAME)?.disabled, false)
    // 閉じたターミナルのセッションが一覧から外れるよう、失敗しても取り直す
    assert.equal(state.lists, lists + 1)
    await view.type(NAME, '2')
    assert.ok(!has(view, 'セッション名を変えられませんでした'))
    assert.ok(has(view, HINT))
    assert.equal(view.find(NAME)?.props.defaultValue, '新しい名前2')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('保存に失敗したあとは、編集を始めたときの題名に書き直しても頼む。編集し直したら、また書き換えなければ頼まない', async () => {
  let fail = true
  const { view, state } = await mountRename([task('t1', '直す', 'working')], ({ title }) => {
    if (fail) throw new Error('rename failed')
    return { title }
  })
  try {
    await edit(view, '直す')
    await view.type(NAME, '新しい名前', { replace: true, submit: true })
    await view.settled()
    assert.ok(has(view, 'セッション名を変えられませんでした'))
    // 長すぎて頼まなかったときも、頼んだことがあるのは変わらない
    await view.type(NAME, 'x'.repeat(201), { replace: true, submit: true })
    assert.equal(state.renames.length, 1)

    // 途中まで変わっていることがあるので、元の題名でも頼む
    fail = false
    await view.type(NAME, '直す', { replace: true, submit: true })
    await view.settled()
    assert.deepEqual(state.renames, [
      { terminalId: 't1', title: '新しい名前' },
      { terminalId: 't1', title: '直す' }
    ])
    assert.equal(view.find(NAME), null)

    await view.press(pencil('直す'))
    await view.submit(NAME)
    assert.equal(state.renames.length, 2)
    assert.equal(view.find(NAME), null)
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('長すぎる名前は頼まずに知らせる', async () => {
  const { view, state } = await mountRename([task('t1', '直す', 'working')])
  try {
    await edit(view, '直す')
    await view.type(NAME, 'x'.repeat(201), { replace: true, submit: true })
    assert.deepEqual(state.renames, [])
    assert.ok(has(view, 'セッション名が長すぎます（200文字まで）'))
    assert.ok(view.find(NAME))
    await view.type(NAME, 'x'.repeat(200), { replace: true, submit: true })
    await view.settled()
    assert.deepEqual(state.renames, [{ terminalId: 't1', title: 'x'.repeat(200) }])
    assert.equal(view.find(NAME), null)
  } finally {
    await view.unmount()
  }
})

/** setup だけを呼ぶ。mount し直すとテストの側ですべての状態が初めに戻るので、パネルを閉じたときの後始末は、これで確かめる */
function setupOnly() {
  const subscriptions: { dispose(): void }[] = []
  const cleanup = panel.setup({ subscriptions, signal: new AbortController().signal, visible: atom(true), panel: { id: 'orukai' } })
  return { cleanup, subscriptions }
}

test('パネルを閉じる前に始めた保存は、開き直したあとの編集を閉じない', async () => {
  let resolve: () => void = () => {}
  const { view } = await mountRename([task('t1', '直す', 'working'), task('t2', 'ほか', 'working')], () => new Promise((r) => (resolve = () => r({ title: '新しい名前' }))))
  const { cleanup, subscriptions } = setupOnly()
  try {
    await edit(view, '直す')
    const typing = view.type(NAME, '新しい名前', { replace: true, submit: true })
    await waitFor(() => has(view, '保存しています'), '保存中の表示')
    cleanup()
    // 開き直して、ほかのセッションを編集し始める
    panel.startEditing(task('t2', 'ほか', 'working'))
    resolve()
    await within(2000, typing, '名前の保存')
    await view.settled()
    assert.equal(view.find(NAME)?.props.defaultValue, 'ほか')
    assert.equal(view.find(NAME)?.disabled, false)
  } finally {
    subscriptions.forEach((s) => s.dispose())
    await view.unmount()
  }
})

test('パネルを閉じると編集をやめ、下書きも鉛筆も残さない', async () => {
  const { view } = await mountRename([task('t1', '直す', 'working')])
  const { cleanup, subscriptions } = setupOnly()
  try {
    await edit(view, '直す')
    await view.type(NAME, '書きかけ', { replace: true })
    cleanup()
    await view.settled()
    assert.equal(view.find(NAME), null)
    assert.deepEqual(pencils(view), [])
    await edit(view, '直す')
    assert.equal(view.find(NAME)?.props.defaultValue, '直す')
  } finally {
    subscriptions.forEach((s) => s.dispose())
    await view.unmount()
  }
})

test('英語の表示でも名前を変えられる。題名のないセッションの鉛筆には (untitled) と書く', async () => {
  const { view, state } = await mountRename([task('t1', '', 'working')], undefined, { locale: 'en-US' })
  try {
    const button = { type: 'IconButton', label: 'Rename “(untitled)”' }
    assert.equal(view.find(button), null)
    await view.press(row('(untitled)'))
    assert.equal(view.find(button)?.props.label, 'Rename “(untitled)”')
    assert.equal(view.find(button)?.props.tooltip, 'Rename session')
    await view.press(button)
    const name = { type: 'Input', label: 'New session name' }
    assert.equal(view.find(name)?.props.defaultValue, '')
    assert.ok(has(view, 'Press Enter to save. Save empty to clear the name.'))
    assert.ok(view.find({ type: 'IconButton', label: 'Cancel' }))
    await view.type(name, 'Fix login', { submit: true })
    await view.settled()
    assert.deepEqual(state.renames, [{ terminalId: 't1', title: 'Fix login' }])
  } finally {
    await view.unmount()
  }
})

const DAY = 24 * 60 * 60 * 1000
const oldTask = (key: string, title: string): Task => ({ ...task(key, title, 'done'), stateStartedAt: Date.now() - 3 * DAY })
const mark = (terminalId: string, sessionId: string | null = null) => ({ terminalId, sessionId })
const addStar = (title: string) => ({ type: 'IconButton', label: `「${title}」をブックマークする` })
const removeStar = (title: string) => ({ type: 'IconButton', label: `「${title}」のブックマークを外す` })
const stars = (view: View) => view.findAll({ type: 'IconButton' }).filter((n) => n.props.icon === 'star').map((n) => n.props.label)

type Node = { type: string; props?: Record<string, unknown>; children?: (Node | string)[] }
type DrawnRow = { title: unknown; icon: unknown; text: string; buttons: unknown[]; input: boolean }

/**
 * 描いた木から、欄ごとの名前と行を上からの順に返す。畳める欄の名前には件数が付く。
 * 行の buttons は、行の右に並ぶ星と鉛筆のアイコン、input は中に名前の入力欄があるか
 */
function sectionsOf(view: { tree(): unknown }): { name: string; node: Node; rows: DrawnRow[] }[] {
  const textOf = (node: Node | string): string[] => (typeof node === 'string' ? [node] : (node.children ?? []).flatMap(textOf))
  return ((view.tree() as Node).children ?? []).flatMap((node) => {
    const rows: DrawnRow[] = []
    const walk = (n: Node | string): void => {
      if (typeof n === 'string') return
      if (n.type === 'ListItem') rows.push({ title: n.props?.title, icon: n.props?.icon, text: textOf(n).join(' '), buttons: [], input: false })
      const row = rows.at(-1)
      if (row && n.type === 'IconButton' && n.props?.icon !== 'close') row.buttons.push(n.props?.icon)
      if (row && n.type === 'Input') row.input = true
      n.children?.forEach(walk)
    }
    walk(node)
    if (typeof node === 'string' || rows.length === 0) return []
    return [{ name: String(node.props?.title ?? textOf(node)[0]), node, rows }]
  })
}

/** 欄の名前と、その中の行の題名 */
const layout = (view: View) => sectionsOf(view).map((s) => [s.name, ...s.rows.map((r) => r.title)])
/** 欄の中の行。欄か行がなければ失敗にする */
function rowIn(view: View, section: string, title: string): DrawnRow {
  const found = sectionsOf(view).find((s) => s.name === section)?.rows.find((r) => r.title === title)
  if (!found) throw new Error(`「${section}」に「${title}」がない`)
  return found
}

/** すべての欄が出る一覧。どの状態にも、印を付けるものと付けないものがある */
const everyState = () => [
  task2('n1', '聞いている', 'push してよいですか？'),
  task('n2', '許可待ち', 'waiting'),
  task('w1', '作業A', 'working'),
  task('w2', '作業B', 'working'),
  task('r1', '休みA', 'done'),
  task('r2', '休みB', 'done'),
  oldTask('o1', '昔A'),
  oldTask('o2', '昔B')
]

test('印の付いたセッションは「ブックマーク」に付けた順に並べ、返事が要るものだけ「返事が要る」にも出す', async () => {
  const persisted = { bookmarks: [mark('o1'), mark('n1'), mark('w1'), mark('r1')], oldOpen: true }
  const { view, refreshWith } = await mountRename(everyState(), undefined, { persisted })
  try {
    const BOOKMARKS = ['ブックマーク', '昔A', '聞いている', '作業A', '休みA']
    const sorted = layout(view).map(([name, ...titles]) => (name === '返事が要る' ? [name, ...titles.sort()] : [name, ...titles]))
    assert.deepEqual(sorted, [
      ['返事が要る', ...['聞いている', '許可待ち'].sort()],
      ['作業中', '作業B'],
      BOOKMARKS,
      ['待機中 1 件', '休みB'],
      ['待機中（1日より前） 1 件', '昔B']
    ])
    // 2 か所に出ても 1 件と数える
    assert.ok(has(view, '8 件のセッション'))

    // 左のアイコンは今の状態
    assert.deepEqual(sectionsOf(view)[2].rows.map((r) => r.icon), ['pause', 'bell', 'activity', 'pause'])
    // 質問の文は「返事が要る」にだけ出し、経過時間はどちらにも出す
    assert.ok(rowIn(view, '返事が要る', '聞いている').text.includes('「push してよいですか？」'))
    assert.ok(!JSON.stringify(sectionsOf(view)[2].node).includes('push してよいですか？'))
    assert.ok(JSON.stringify(sectionsOf(view)[2].node).includes('RelativeTime'))

    // 状態が変わっても、「ブックマーク」の中の位置は変わらない。「作業中」がなくなっても、残りの順は同じ
    await refreshWith([
      task('w1', '作業A', 'done'),
      task('r1', '休みA', 'waiting'),
      task('n1', '聞いている', 'working'),
      oldTask('o2', '昔B'),
      task('o1', '昔A', 'done'),
      task('r2', '休みB', 'done')
    ])
    assert.deepEqual(layout(view), [['返事が要る', '休みA'], BOOKMARKS, ['待機中 1 件', '休みB'], ['待機中（1日より前） 1 件', '昔B']])
    assert.deepEqual(sectionsOf(view)[1].rows.map((r) => r.icon), ['pause', 'activity', 'pause', 'bell'])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('件数は、「作業中」は青い丸の画像と数字、「返事が要る」と「ブックマーク」は Badge、待機中は見出しの文字で出す', async () => {
  const { view } = await mountRename(everyState(), undefined, { persisted: { bookmarks: [mark('r1')] } })
  try {
    const all = (node: Node | string, type: string): Node[] =>
      typeof node === 'string' ? [] : [...(node.type === type ? [node] : []), ...(node.children ?? []).flatMap((c) => all(c, type))]
    const badges = (node: Node) => all(node, 'Badge').map((b) => [b.props?.tone, b.children])
    const heading = (node: Node) => all(node, 'Text')[0].props?.tone
    const [needs, working, bookmarked, recent, old] = sectionsOf(view)

    assert.equal(heading(needs.node), 'warning')
    assert.deepEqual(badges(needs.node), [['warning', ['2']]])
    // 見出しの文字は「作業中」と同じ色で、件数の Badge だけ緑
    assert.equal(heading(bookmarked.node), 'accent')
    assert.deepEqual(badges(bookmarked.node), [['success', ['1']]])

    assert.equal(heading(working.node), 'accent')
    assert.deepEqual(badges(working.node), [])
    assert.deepEqual(all(working.node, 'Image').map((n) => n.props), [{ src: 'assets/dot-blue.png', alt: '', size: 'full' }])
    const pill = all(working.node, 'Box').find((n) => n.props?.radius === 'full')
    assert.ok(pill)
    assert.equal(all(pill, 'Image').length, 1)
    assert.deepEqual(all(pill, 'Text').map((n) => [n.props?.size, n.props?.weight, n.children]), [['xs', 'medium', ['2']]])

    assert.deepEqual([recent.node.type, recent.name], ['Collapsible', '待機中 1 件'])
    assert.deepEqual([old.node.type, old.name], ['Collapsible', '待機中（1日より前） 2 件'])
    for (const { node } of [recent, old]) assert.deepEqual(badges(node), [])
  } finally {
    await view.unmount()
  }
})

test('一覧に当たる印がないか、保存された値が壊れていれば、「ブックマーク」の欄を出さない', async () => {
  for (const bookmarks of [[], [mark('gone', 's1')], null, 'x', 5, { terminalId: 't1' }, [null, { terminalId: 1 }]]) {
    const { view } = await mountRename([task('t1', '直す', 'working')], undefined, { persisted: { bookmarks } })
    try {
      assert.deepEqual(layout(view), [['作業中', '直す']], JSON.stringify(bookmarks))
      // 読んだだけでは保存し直さない
      assert.deepEqual(view.persisted.plugin.bookmarks, bookmarks)
      assert.deepEqual(view.errors, [])
    } finally {
      await view.unmount()
    }
  }
})

test('保存された値が壊れていても、星を押せば整えた形で保存する', async () => {
  const { view } = await mountRename([task('t1', '直す', 'working')], undefined, { persisted: { bookmarks: 'x' } })
  try {
    await view.press(row('直す'))
    await view.press(addStar('直す'))
    assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t1')])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('星は最後に押した行にだけ、鉛筆の左に出る。ターミナルのない行には出ず、名前を変えられない行には星だけ出る', async () => {
  const { view } = await mountRename([
    task('t1', '直す', 'working'),
    task('t2', 'ほか', 'waiting'),
    { ...task('t3', '頼んだ作業', 'working'), renamable: false },
    { ...task('t4', 'ターミナルなし', 'done'), terminalId: null, renamable: false }
  ])
  try {
    assert.deepEqual(stars(view), [])
    await view.press(row('直す'))
    assert.deepEqual(stars(view), ['「直す」をブックマークする'])
    assert.deepEqual(rowIn(view, '作業中', '直す').buttons, ['star', 'edit'])
    const star = view.find(addStar('直す'))
    assert.deepEqual([star?.props.variant, star?.props.tone, star?.props.size, star?.props.tooltip], ['ghost', undefined, 'xs', 'ブックマークする'])

    await view.press(row('ほか'))
    assert.deepEqual(stars(view), ['「ほか」をブックマークする'])
    await view.press(row('頼んだ作業'))
    assert.deepEqual(rowIn(view, '作業中', '頼んだ作業').buttons, ['star'])
    assert.equal(stars(view).length, 1)
    await view.press(row('ターミナルなし'))
    assert.deepEqual(stars(view), [])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('星を押すとその場で印を保存して「ブックマーク」の末尾へ移し、もう一度押すと外して状態の欄へ戻す。タブへは移らない', async () => {
  const { view, state } = await mountRename(
    [{ ...task('t1', '直す', 'working'), sessionId: 's1' }, task('t2', 'ほか', 'working'), task('t3', '前から', 'done')],
    undefined,
    { persisted: { bookmarks: [mark('t3')] } }
  )
  try {
    await view.press(row('直す'))
    const [focused, lists] = [state.focused.length, state.lists]
    await view.press(addStar('直す'))
    assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t3'), mark('t1', 's1')])
    assert.deepEqual(layout(view), [['作業中', 'ほか'], ['ブックマーク', '前から', '直す']])
    // 移った先の行に星と鉛筆が出る
    assert.deepEqual(rowIn(view, 'ブックマーク', '直す').buttons, ['star', 'edit'])
    const star = view.find(removeStar('直す'))
    assert.deepEqual([star?.props.variant, star?.props.tone, star?.props.size, star?.props.tooltip], ['ghost', 'success', 'xs', 'ブックマークを外す'])

    await view.press(removeStar('直す'))
    assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t3')])
    assert.ok(rowIn(view, '作業中', '直す'))
    assert.deepEqual(layout(view)[1], ['ブックマーク', '前から'])
    assert.deepEqual(rowIn(view, '作業中', '直す').buttons, ['star', 'edit'])
    assert.deepEqual([state.focused.length, state.lists], [focused, lists])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('英語の表示では、ブックマークの欄と星の名前も英語にする', async () => {
  const { view } = await mountRename([task('t1', 'Fix login', 'working')], undefined, { locale: 'en-US' })
  try {
    await view.press(row('Fix login'))
    const add = { type: 'IconButton', label: 'Bookmark “Fix login”' }
    assert.equal(view.find(add)?.props.tooltip, 'Bookmark session')
    await view.press(add)
    assert.deepEqual(layout(view), [['Bookmarks', 'Fix login']])
    assert.equal(view.find({ type: 'IconButton', label: 'Remove bookmark from “Fix login”' })?.props.tooltip, 'Remove bookmark')
  } finally {
    await view.unmount()
  }
})

test('2 か所に出ているとき、星と鉛筆と入力欄は、押した場所の行にだけ出る', async () => {
  const { view, state } = await mountRename([task('t1', '直す', 'waiting')], undefined, { persisted: { bookmarks: [mark('t1')] } })
  const buttons = () => ['返事が要る', 'ブックマーク'].map((name) => rowIn(view, name, '直す').buttons)
  const inputs = () => ['返事が要る', 'ブックマーク'].map((name) => rowIn(view, name, '直す').input)
  try {
    // 行は上からの順に見つかるので、0 が「返事が要る」、1 が「ブックマーク」
    const pressRow = (i: number) => view.press(view.findAll(row('直す'))[i])
    await pressRow(0)
    assert.deepEqual(buttons(), [['star', 'edit'], []])
    await pressRow(1)
    assert.deepEqual(buttons(), [[], ['star', 'edit']])

    await view.press(pencil('直す'))
    assert.deepEqual(inputs(), [false, true])
    // 編集中は、どちらの場所にも星と鉛筆を出さない。もう一方の行はふつうの行のままで、押せば移る
    assert.deepEqual(buttons(), [[], []])
    const before = state.focused.length
    await pressRow(0)
    assert.equal(state.focused.length, before + 1)
    assert.deepEqual(buttons(), [[], []])
    assert.deepEqual(inputs(), [false, true])
    // 編集をやめると、最後に押した行に出る
    await view.press(CANCEL)
    assert.deepEqual(buttons(), [['star', 'edit'], []])

    // 「返事が要る」の行から編集すると、入力欄もそちらに出て、保存できる
    await view.press(pencil('直す'))
    assert.deepEqual(inputs(), [true, false])
    await view.type(NAME, '新しい名前', { replace: true, submit: true })
    await view.settled()
    assert.deepEqual(state.renames, [{ terminalId: 't1', title: '新しい名前' }])
    assert.equal(view.find(NAME), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('編集中に名前を変えられなくなっても、編集が終わるまで星は出さない', async () => {
  const { view, refreshWith } = await mountRename([task('t1', '直す', 'working')])
  const drawn = () => rowIn(view, '作業中', '直す')
  try {
    await edit(view, '直す')
    assert.deepEqual([drawn().input, drawn().buttons], [true, []])
    // 入力欄は隠れるが、編集は続いているので、星も鉛筆も出さない
    await refreshWith([{ ...task('t1', '直す', 'working'), renamable: false }])
    assert.deepEqual([drawn().input, drawn().buttons], [false, []])
    assert.deepEqual(stars(view), [])
    // 名前を変えられるように戻ると入力欄が戻り、やめると星と鉛筆が出る
    await refreshWith([task('t1', '直す', 'working')])
    assert.deepEqual([drawn().input, drawn().buttons], [true, []])
    await view.press(CANCEL)
    assert.deepEqual([drawn().input, drawn().buttons], [false, ['star', 'edit']])
    assert.deepEqual(stars(view), ['「直す」をブックマークする'])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
})

test('「作業中」で星を付けたセッションが返事待ちになっても、星は「ブックマーク」の行に残る', async () => {
  const { view, refreshWith } = await mountRename([task('t1', '直す', 'working')])
  try {
    await view.press(row('直す'))
    await view.press(addStar('直す'))
    await refreshWith([task('t1', '直す', 'waiting')])
    assert.deepEqual(rowIn(view, '返事が要る', '直す').buttons, [])
    assert.deepEqual(rowIn(view, 'ブックマーク', '直す').buttons, ['star', 'edit'])
    // 外すと、残ったほうの行に出る
    await view.press(removeStar('直す'))
    assert.deepEqual(layout(view), [['返事が要る', '直す']])
    assert.deepEqual(rowIn(view, '返事が要る', '直す').buttons, ['star', 'edit'])
  } finally {
    await view.unmount()
  }
})

test('「返事が要る」の行で星を付けると、星と鉛筆はその行に残り、「ブックマーク」にも行が出る', async () => {
  const { view, refreshWith } = await mountRename([task('t1', '直す', 'waiting')])
  try {
    await view.press(row('直す'))
    await view.press(addStar('直す'))
    assert.deepEqual(layout(view), [['返事が要る', '直す'], ['ブックマーク', '直す']])
    assert.deepEqual(rowIn(view, '返事が要る', '直す').buttons, ['star', 'edit'])
    assert.deepEqual(rowIn(view, 'ブックマーク', '直す').buttons, [])
    assert.deepEqual(stars(view), ['「直す」のブックマークを外す'])
    // 返事が要らなくなったら、出ているほうの行に出る
    await refreshWith([task('t1', '直す', 'working')])
    assert.deepEqual(layout(view), [['ブックマーク', '直す']])
    assert.deepEqual(rowIn(view, 'ブックマーク', '直す').buttons, ['star', 'edit'])
  } finally {
    await view.unmount()
  }
})

test('ほかのセッションの名前を保存している間も、星は押せる', async () => {
  let resolve: () => void = () => {}
  const other = task('t2', 'ほか', 'working')
  const { view } = await mountRename([task('t1', '直す', 'working'), other], () => new Promise((r) => (resolve = () => r({ title: '新しい名前' }))))
  try {
    await edit(view, '直す')
    await view.press(row('ほか'))
    const typing = view.type(NAME, '新しい名前', { replace: true, submit: true })
    await waitFor(() => has(view, '保存しています'), '保存中の表示')
    assert.equal(view.find(pencil('ほか'))?.disabled, true)
    assert.equal(view.find(addStar('ほか'))?.disabled, false)
    // 保存が終わるまで view.press は始まらないので、直接呼ぶ
    panel.toggleBookmark(other)
    // 直接呼んだ変更は、settled を呼ぶと描かれる。保存が終わるまで解けないので、ここでは待たない
    const settled = view.settled()
    await waitFor(() => view.find(removeStar('ほか')) !== null, '星の付いた表示')
    await waitFor(() => view.persisted.plugin.bookmarks !== undefined, '印の保存')
    assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t2')])
    assert.deepEqual(layout(view), [['作業中', '直す'], ['ブックマーク', 'ほか']])
    // まだ保存中
    assert.ok(has(view, '保存しています'))
    assert.equal(rowIn(view, '作業中', '直す').input, true)
    resolve()
    await within(2000, Promise.all([typing, settled]), '名前の保存')
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('待機中（1日より前）のセッションの星を外すと畳んだ欄へ戻り、覚えている開閉は変わらない', async () => {
  const { view } = await mountRename([oldTask('t1', '昔の作業')], undefined, { persisted: { bookmarks: [mark('t1')], oldOpen: false } })
  const old = { type: 'Collapsible', label: '待機中（1日より前） 1 件' }
  try {
    await view.press(row('昔の作業'))
    await view.press(removeStar('昔の作業'))
    assert.equal(view.find(old)?.props.open, false)
    assert.equal(view.find(row('昔の作業')), null)
    assert.equal(view.persisted.plugin.oldOpen, false)
    // 開けば、その行に星と鉛筆が出ている
    await view.toggle(old)
    assert.ok(view.find(addStar('昔の作業')))
    assert.ok(view.find(pencil('昔の作業')))
  } finally {
    await view.unmount()
  }
})

test('取り直しでセッションが見当たらなくても印は残り、次に現れたら「ブックマーク」に出る', async () => {
  const listed = [task('t1', '直す', 'working')]
  for (const failedWorkspaces of [0, 1]) {
    const { view, state, refreshWith } = await mountRename(listed, undefined, { persisted: { bookmarks: [mark('t1', 's1')] } })
    try {
      state.answer = { failedWorkspaces }
      await refreshWith([])
      assert.deepEqual(layout(view), [])
      assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t1', 's1')])
      await refreshWith(listed)
      assert.deepEqual(layout(view), [['ブックマーク', '直す']], String(failedWorkspaces))
    } finally {
      await view.unmount()
    }
  }
})

test('欠けのある取り直しでは印は別のターミナルへ移らず、次の欠けのない取り直しで移る', async () => {
  const reopened = [{ ...task('t2', '直す', 'working'), sessionId: 's1' }]
  for (const answer of [{ truncated: true }, { failedWorkspaces: 1 }]) {
    const { view, state, refreshWith } = await mountRename([{ ...task('t1', '直す', 'working'), sessionId: 's1' }], undefined, {
      persisted: { bookmarks: [mark('t1')] }
    })
    try {
      // 印の sessionId は、一覧を取り直したときに新しくなる
      assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t1', 's1')])
      state.answer = answer
      await refreshWith(reopened)
      assert.deepEqual(layout(view), [['作業中', '直す']], JSON.stringify(answer))
      assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t1', 's1')])
      state.answer = {}
      await refreshWith(reopened)
      assert.deepEqual(layout(view), [['ブックマーク', '直す']])
      assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t2', 's1')])
    } finally {
      await view.unmount()
    }
  }
})

test('一覧の取り直しに失敗したら、保存された印は変わらない', async () => {
  let listed = [{ ...task('t1', '直す', 'working'), sessionId: 's1' }]
  let fail = false
  const host = mockHost({
    requests: {
      'tasks.list': () => {
        if (fail) throw new Error('読めません')
        return { tasks: listed, agents: [CLAUDE], failedWorkspaces: 0 }
      }
    }
  })
  // gone は一覧にない印
  const marks = [mark('gone', 's9'), mark('t1', 's1')]
  const view = await mount(panel, { host, locale: 'ja', persisted: { plugin: { bookmarks: marks } } })
  try {
    assert.deepEqual(view.persisted.plugin.bookmarks, marks)

    // 成功すれば印が t2 へ移る一覧にしてから、失敗させる
    listed = [{ ...task('t2', '直す', 'working'), sessionId: 's1' }]
    fail = true
    await panel.refresh()
    await view.settled()
    assert.ok(has(view, '読めません'))
    assert.deepEqual(view.persisted.plugin.bookmarks, marks)
    assert.deepEqual(layout(view), [['ブックマーク', '直す']])

    fail = false
    await panel.refresh()
    await view.settled()
    assert.deepEqual(view.persisted.plugin.bookmarks, [mark('gone', 's9'), mark('t2', 's1')])
    assert.deepEqual(view.errors, [])
  } finally {
    await view.unmount()
  }
})

test('パネルを閉じても印は残り、星はどの行にも出なくなる', async () => {
  const { view } = await mountRename([task('t1', '直す', 'working')])
  const { cleanup, subscriptions } = setupOnly()
  try {
    await view.press(row('直す'))
    await view.press(addStar('直す'))
    cleanup()
    await view.settled()
    assert.deepEqual(stars(view), [])
    assert.deepEqual(layout(view), [['ブックマーク', '直す']])
    assert.deepEqual(view.persisted.plugin.bookmarks, [mark('t1')])
  } finally {
    subscriptions.forEach((s) => s.dispose())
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
