// Orca に依存しない判定のテスト。CI では Orca なしの素の Node で流す（npm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addBookmark,
  BOOKMARK_MAX,
  isBookmarked,
  parseBookmarks,
  placeOf,
  reconcileBookmarks,
  removeBookmark,
  splitBookmarked,
  type Bookmark
} from './bookmarks'
import { findQuestion } from './question'
import { dictionaryKeys, messages, resolveLocale } from './i18n'
import { findPluginKey, openOwnPanel } from './open-panel'
import { normalizeTitle } from './protocol'
import { isSplitTab, RENAME_TIMEOUT_MS, renameTerminal } from './rename'
import { needsReplyTasks, statusBarFor } from './status'
import fsPromises, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeProjectDir, readState } from './agents/claude'
import { codex, codexSessionsRoot, findRollout, NOT_FOUND_TTL_MS, readCodexState } from './agents/codex'
import { AGENTS, findAgent } from './agents/registry'
import {
  createInstalledAgents,
  INSTALLED_ARGS,
  INSTALLED_KILL_SIGNAL,
  INSTALLED_TIMEOUT_MS,
  INSTALLED_TTL_MS,
  parseInstalledAgents,
  selectableAgents,
  type InstalledAgentsDeps
} from './agents/availability'
import { latestOnly } from './agents/latest-only'
import { createOrcaCli, FALLBACK_CLI, replaceCommandRunner, type KillSignal, type OrcaCliDeps } from './agents/orca-cli'

const lastAssistantText = (jsonl: string) => readState(jsonl).lastReply

test('最後の段落の質問を拾う', () => {
  assert.equal(findQuestion('直しました。\n\nレビュー結果のファイルをこの内容に直してよいですか？'), 'レビュー結果のファイルをこの内容に直してよいですか？')
  assert.equal(findQuestion('push しますか'), 'push しますか')
  assert.equal(findQuestion('質問を減らすなら、どこまで省くか指示してください。'), '質問を減らすなら、どこまで省くか指示してください。')
  assert.equal(findQuestion('終わったら声をかけてください。'), '終わったら声をかけてください。')
  assert.equal(findQuestion('- **どうしますか？**'), 'どうしますか？')
  assert.equal(findQuestion('`a.go` を直しました。これで `make test?` を流してよいですか？'), 'これで `make test?` を流してよいですか？')
  // 長い行からは、当てはまる 1 文だけを返す
  assert.equal(findQuestion('ログインは有効です。10:15 に進むはずです。終わったら声をかけてください。ログも見ます。'), '終わったら声をかけてください。')
})

test('質問でないものは拾わない', () => {
  assert.equal(findQuestion('v0.1.2 を push しました。'), null)
  assert.equal(findQuestion('返信するなら文を作ります。'), null)
  assert.equal(findQuestion('ここを見てください: https://example.com/?a=1'), null)
  assert.equal(findQuestion('`a ? b : c` を直しました。'), null)
  assert.equal(findQuestion('```\nok?\n```\n終わりました。'), null)
  // 質問が前のほうにあり、最後の段落にはない
  assert.equal(findQuestion('これでよいですか？\n\n1\n\n2\n\n3\n\n直しました。'), null)
  assert.equal(findQuestion(''), null)
})

test('Claude Code の会話記録から本筋の最後の返答を取り出す', () => {
  const jsonl = [
    '{"broken": tru', // 末尾から読んだときに切れる先頭の行
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '前の返答' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '最後の返答ですか？' }, { type: 'tool_use' }] } }),
    JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'サブエージェント' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use' }] } }),
    JSON.stringify({ type: 'system', subtype: 'x' }),
    ''
  ].join('\n')
  assert.equal(lastAssistantText(jsonl), '最後の返答ですか？')
  assert.equal(lastAssistantText(''), null)
})

test('作業場所のパスを Claude Code のフォルダ名にする', () => {
  assert.equal(encodeProjectDir('/Users/a.b/orca/Orcaダッシュボード'), '-Users-a-b-orca-Orca-------')
})

const line = (entry: object) => JSON.stringify(entry)
const reply = (text: string) => line({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
const turnEnd = line({ type: 'system', subtype: 'turn_duration', durationMs: 1 })

test('Claude Code の会話記録で、最後のターンが終わっているかを見る', () => {
  // 返答のあとに turn_duration があれば終わっている（裏のコマンドが残っていても）
  assert.deepEqual(readState([reply('了解です。'), line({ type: 'system', subtype: 'stop_hook_summary' }), turnEnd, ''].join('\n')), {
    lastReply: '了解です。',
    turnEnded: true,
    turnEndedAt: null
  })
  const ended = line({ type: 'system', subtype: 'turn_duration', timestamp: '2026-12-12T07:59:53.767Z' })
  assert.equal(readState([reply('了解です。'), ended].join('\n')).turnEndedAt, Date.parse('2026-12-12T07:59:53.767Z'))
  // そのあとに利用者の発言が来ていれば、まだ終わっていない
  assert.equal(readState([reply('push しますか？'), turnEnd, line({ type: 'user', message: { content: 'はい' } })].join('\n')).turnEnded, false)
  // ツールを使っている途中
  assert.equal(readState([reply('調べます。'), line({ type: 'assistant', message: { content: [{ type: 'tool_use' }] } })].join('\n')).turnEnded, false)
  // サブエージェントの記録は数えない
  assert.equal(readState([turnEnd, line({ type: 'user', isSidechain: true, message: { content: 'x' } })].join('\n')).turnEnded, true)
  assert.equal(readState('').turnEnded, false)
})

const t = (key: string, state: 'working' | 'waiting' | 'done', question: string | null, at: number) => ({
  key,
  agent: 'claude',
  terminalId: key,
  sessionId: null,
  workspaceId: 'w1',
  workspaceName: 'A',
  project: 'my-app',
  branch: 'main',
  title: `セッション${key}`,
  state,
  stateStartedAt: at,
  question,
  renamable: true
})

test('ステータスバーに返事が要るセッションの数を出し、0件なら灰色で出す', () => {
  const none = statusBarFor([t('a', 'working', null, 1), t('b', 'done', null, 2)], 'ja')
  assert.equal(none.visible, true)
  assert.equal(none.text, '返事が要る 0')
  assert.equal(none.tone, 'neutral')
  const bar = statusBarFor([t('a', 'waiting', null, 1), t('b', 'done', 'push しますか？', 2), t('c', 'working', null, 3)], 'ja')
  assert.equal(bar.visible, true)
  assert.equal(bar.text, '返事が要る 2')
  assert.equal(bar.tone, 'warning')
  // 新しい順に並べ、質問の文も添える
  assert.ok(bar.tooltip.indexOf('セッションb「push しますか？」') < bar.tooltip.indexOf('セッションa'))
})

test('返事が要るセッションを新しい順に返す', () => {
  const keys = needsReplyTasks([t('a', 'waiting', null, 1), t('b', 'done', 'x?', 3), t('c', 'done', null, 5)]).map((x) => x.key)
  assert.deepEqual(keys, ['b', 'a'])
})

test('開くパネルのプラグインの key を、動いているものから選ぶ', () => {
  const list = (plugins: object[]) => JSON.stringify({ ok: true, result: { plugins } })
  assert.equal(
    findPluginKey(list([
      { pluginKey: 'acme.other', status: 'running' },
      { pluginKey: 'someone.orukai', status: 'disabled' },
      { pluginKey: 'local.orukai', status: 'running' },
      // id が違うものは、名前が似ていても選ばない
      { pluginKey: 'local.not-orukai', status: 'running' }
    ])),
    'local.orukai'
  )
  assert.equal(findPluginKey(list([{ pluginKey: 'x.orukai', status: 'idle' }])), 'x.orukai')
  assert.equal(findPluginKey(list([{ pluginKey: 'acme.other', status: 'running' }])), null)
})

test('英語の返答の質問と頼みごとも拾い、申し出は拾わない', () => {
  assert.equal(findQuestion('I updated the README. Should I push it?'), 'Should I push it?')
  assert.equal(findQuestion('Tests pass. Let me know which option you prefer.'), 'Let me know which option you prefer.')
  assert.equal(findQuestion('Please confirm the branch name.'), 'Please confirm the branch name.')
  assert.equal(findQuestion('Pushed v0.4.4. If you want, I can also update the docs.'), null)
  assert.equal(findQuestion('Released v0.4.4 to main.'), null)
})

test('辞書は日本語と英語でキーがそろっている', () => {
  const keys = dictionaryKeys()
  assert.deepEqual(keys.ja, keys.en)
})

test('Orcaの表示言語がjaで始まれば日本語、それ以外は英語にする', () => {
  assert.equal(resolveLocale('ja'), 'ja')
  assert.equal(resolveLocale('ja-JP'), 'ja')
  assert.equal(resolveLocale('en-US'), 'en')
  assert.equal(resolveLocale('fr'), 'en')
  assert.equal(resolveLocale(undefined), 'en')
  assert.equal(messages('en').groupNeeds, 'Needs reply')
})

test('下の帯の文を英語でも出し、題名のないセッションは「題名なし」と訳す', () => {
  assert.equal(statusBarFor([], 'en').text, 'Needs reply 0')
  const bar = statusBarFor([{ ...t('a', 'waiting', null, 1), title: '' }], 'en')
  assert.equal(bar.text, 'Needs reply 1')
  assert.ok(bar.tooltip.includes('(untitled)'))
  assert.ok(statusBarFor([{ ...t('a', 'waiting', null, 1), title: '' }], 'ja').tooltip.includes('（題名なし）'))
})

test('「〜しょうか。」や判断を求める言い方も拾う', () => {
  assert.equal(findQuestion('直しました。このまま進めましょうか。'), 'このまま進めましょうか。')
  assert.equal(findQuestion('v0.5.1としてpushしましょうか'), 'v0.5.1としてpushしましょうか')
  assert.equal(findQuestion('どちらにするか、ご判断ください。'), 'どちらにするか、ご判断ください。')
  assert.equal(findQuestion('内容を見て、承認をお願いします。'), '内容を見て、承認をお願いします。')
  assert.equal(findQuestion('進め方を確認させてください。'), '進め方を確認させてください。')
  assert.equal(findQuestion('ここで止めて、指示を待っています。'), 'ここで止めて、指示を待っています。')
  assert.equal(findQuestion('Ready to merge. Waiting for your approval.'), 'Waiting for your approval.')
  assert.equal(findQuestion('Both options work. Your call.'), 'Your call.')
  assert.equal(findQuestion('This needs your decision before I continue.'), 'This needs your decision before I continue.')
})

test('判断を求めない報告や申し出は拾わない', () => {
  assert.equal(findQuestion('確認しました。テストは通っています。'), null)
  assert.equal(findQuestion('承認されたので、マージしました。'), null)
  assert.equal(findQuestion('どうしようか迷いましたが、案Aにしました。'), null)
  assert.equal(findQuestion('I got your approval and merged it.'), null)
})

test('かぎかっこや引用符の中に例として書いた言い回しは拾わない', () => {
  // 実際に「返事が要る」に入ってしまった返答
  assert.equal(
    findQuestion('`v0.5.1` を push しました。「〜しょうか。」や判断を求める言い方も「返事が要る」に入る版です。`main` と `v0.5.1` の CI は、どちらも通っています。\n\nhttps://example.com/x/y'),
    null
  )
  assert.equal(findQuestion('「push してよいですか？」と聞かれたら、はいと答えてください。'), null)
  assert.equal(findQuestion('`ますか` を判定に足しました。'), null)
  assert.equal(findQuestion('Added "Should I" to the patterns.'), null)
  // かぎかっこの外で聞いていれば拾う
  assert.equal(findQuestion('「待機中」の名前を変えますか？'), '「待機中」の名前を変えますか？')
})

test('Orca が呼ぶ名前からエージェントのアダプタを引く', () => {
  assert.equal(findAgent('claude')?.label, 'Claude')
  // 対応していないエージェントと、エージェントでないターミナル
  assert.equal(findAgent('unknown-agent'), null)
  assert.equal(findAgent(null), null)
  // 登録を差し替えれば、会話記録を読まないエージェントも足せる
  const agents = [...AGENTS, { id: 'other', label: 'Other' }]
  assert.equal(findAgent('other', agents)?.label, 'Other')
  // id は重ならない
  assert.equal(new Set(AGENTS.map((a) => a.id)).size, AGENTS.length)
})

test('Claude と Codex をこの順に登録し、Codex のアダプタを引ける', () => {
  assert.deepEqual(AGENTS.map((a) => a.id), ['claude', 'codex'])
  assert.equal(findAgent('codex'), codex)
  assert.equal(findAgent('codex')?.label, 'Codex')
})

// Codex の会話記録の行
const cx = (type: string, payload: object, timestamp = '2026-12-13T01:00:00.000Z') => JSON.stringify({ timestamp, type, payload })
const cxStarted = cx('event_msg', { type: 'task_started', turn_id: 't' })
const cxComplete = (last_agent_message?: string | null, timestamp?: string) =>
  cx('event_msg', { type: 'task_complete', turn_id: 't', last_agent_message, completed_at: 1, duration_ms: 1 }, timestamp)
const cxMessage = (role: string, text: string, kind = role === 'assistant' ? 'output_text' : 'input_text') =>
  cx('response_item', { type: 'message', role, content: [{ type: kind, text }], ...(role === 'assistant' ? { phase: 'final_answer' } : {}) })
const cxLines = (...lines: string[]) => [...lines, ''].join('\n')

test('Codex の会話記録で、task_complete で終わったターンの返答と時刻を読む', () => {
  // (a)
  const jsonl = cxLines(
    cxStarted,
    cxMessage('user', 'README を直して'),
    cxMessage('assistant', '途中の報告'),
    cx('event_msg', { type: 'token_count', info: null }),
    cxComplete('直しました。push しますか？', '2026-12-13T02:03:04.567Z')
  )
  assert.deepEqual(readCodexState(jsonl), {
    lastReply: '直しました。push しますか？',
    turnEnded: true,
    turnEndedAt: Date.parse('2026-12-13T02:03:04.567Z')
  })
  // 時刻が読めなければ null
  assert.equal(readCodexState(cxLines(cxStarted, cxComplete('了解です。', 'not a date'))).turnEndedAt, null)
})

test('Codex の会話記録で、次のターンが始まっていれば終わっていないとし、前のターンの質問を拾わない', () => {
  // (b) task_complete のあとに task_started
  assert.deepEqual(readCodexState(cxLines(cxMessage('assistant', 'push しますか？'), cxComplete('push しますか？'), cxStarted)), {
    lastReply: null,
    turnEnded: false,
    turnEndedAt: null
  })
  // (b) task_complete のあとに利用者の発言だけがある（利用者はもう答えた）
  assert.deepEqual(readCodexState(cxLines(cxStarted, cxMessage('assistant', 'push しますか？'), cxComplete('push しますか？'), cxMessage('user', 'はい'))), {
    lastReply: null,
    turnEnded: false,
    turnEndedAt: null
  })
  // (i) 前のターンが終わり、次のターンが始まっただけ
  assert.deepEqual(readCodexState(cxLines(cxStarted, cxMessage('user', 'x'), cxComplete('終わりました。'), cxStarted)), {
    lastReply: null,
    turnEnded: false,
    turnEndedAt: null
  })
  // (h) 前のターンの質問のあと、返答のないターンが終わった
  const ended = readCodexState(
    cxLines(cxMessage('assistant', 'push しますか？'), cxComplete('push しますか？'), cxStarted, cxComplete('', '2026-12-13T05:00:00.000Z'))
  )
  assert.deepEqual(ended, { lastReply: null, turnEnded: true, turnEndedAt: Date.parse('2026-12-13T05:00:00.000Z') })
})

test('Codex の会話記録で、task_complete がなければ終わっていないとし、assistant の発言を返答にする', () => {
  // (c)
  assert.deepEqual(readCodexState(cxLines(cxStarted, cxMessage('user', '調べて'), cxMessage('assistant', '調べます。'))), {
    lastReply: '調べます。',
    turnEnded: false,
    turnEndedAt: null
  })
  // ターンの始まりも利用者の発言もなければ、読めた範囲の全部から取る
  assert.deepEqual(readCodexState(cxLines(cxMessage('assistant', '前の返答'), cxMessage('assistant', '最後の返答'))), {
    lastReply: '最後の返答',
    turnEnded: false,
    turnEndedAt: null
  })
})

test('Codex の task_complete に返答の文がなければ、同じターンの assistant の発言を使う', () => {
  // (d) 空、欠けている、null
  for (const message of ['', '   ', undefined, null]) {
    const state = readCodexState(
      cxLines(
        cxStarted,
        cxMessage('user', '直して'),
        cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: ' 直しました。' }, { type: 'output_text', text: 'push しますか？ ' }] }),
        // 文のない発言は飛ばす
        cxMessage('assistant', '   '),
        cxComplete(message)
      )
    )
    assert.equal(state.lastReply, '直しました。\npush しますか？', String(message))
    assert.equal(state.turnEnded, true)
  }
})

test('Codex の developer の発言は数えない', () => {
  // (e) 利用者の発言としても、返答としても扱わない
  assert.deepEqual(readCodexState(cxLines(cxStarted, cxMessage('assistant', '終わりました。'), cxComplete('終わりました。'), cxMessage('developer', '指示'))), {
    lastReply: '終わりました。',
    turnEnded: true,
    turnEndedAt: Date.parse('2026-12-13T01:00:00.000Z')
  })
  assert.equal(readCodexState(cxLines(cxStarted, cxMessage('developer', '指示', 'output_text'))).lastReply, null)
})

test('Codex の会話記録の読めない行は読み飛ばす', () => {
  // (f)
  // 切れた先頭の行より後ろに task_started も利用者の発言もないので、先頭の行まで読む
  const jsonl = cxLines(
    '_message","role":"user"}}', // 末尾から読んだときに切れる先頭の行
    'not json',
    JSON.stringify({ timestamp: 'x', type: 'event_msg' }), // payload がない
    JSON.stringify({ type: 'event_msg', payload: 'task_complete' }), // payload の型が違う
    JSON.stringify(null),
    JSON.stringify([1, 2]),
    cx('response_item', { type: 'message', role: 'assistant', content: 'not array' }),
    cx('response_item', { type: 'message', role: 'assistant', content: [null, { type: 'output_text', text: 1 }] }),
    cx('world_state', { anything: true }),
    cx('turn_context', { cwd: '/x' }),
    cxMessage('assistant', '読めた返答です。'),
    cx('event_msg', { type: 'item_completed' }),
    cx('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text' }] }),
    // 返答の文がないので、ここで止まらずに先頭の行まで読む
    cxComplete('', '2026-12-13T03:00:00.000Z')
  )
  // 例外を投げずに、読める行から結果を作る
  assert.deepEqual(readCodexState(jsonl), {
    lastReply: '読めた返答です。',
    turnEnded: true,
    turnEndedAt: Date.parse('2026-12-13T03:00:00.000Z')
  })
  // (g)
  assert.deepEqual(readCodexState(''), { lastReply: null, turnEnded: false, turnEndedAt: null })
})

test('Codex の会話記録の根のフォルダは、CODEX_HOME があればその下にする', () => {
  // (b)
  assert.equal(codexSessionsRoot({ CODEX_HOME: '/c/home' }, '/h'), join('/c/home', 'sessions'))
  assert.equal(codexSessionsRoot({}, '/h'), join('/h', '.codex', 'sessions'))
})

const ID = '019b1a2b-3c4d-7e8f-9a0b-1c2d3e4f5a6b'

/** 一時フォルダに Codex の sessions を作って fn に渡し、終わったら消す */
async function withSessions(files: Record<string, string>, fn: (root: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'orukai-codex-'))
  try {
    const root = join(home, 'sessions')
    for (const [path, body] of Object.entries(files)) {
      const parts = path.split('/')
      await mkdir(join(root, ...parts.slice(0, -1)), { recursive: true })
      await writeFile(join(root, ...parts), body)
    }
    await fn(root)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

test('Codex の会話記録を、セッションの id で日付のフォルダの下から探す', async () => {
  await withSessions(
    {
      '2026/12/13/rollout-2026-12-13T10-00-00-aaaaaaaa-0000-0000-0000-000000000000.jsonl': '',
      [`2026/11/30/rollout-2026-11-30T09-08-07-${ID}.jsonl`]: '',
      '2026/11/30/notes.txt': '',
      '2025/01/01/rollout-2025-01-01T00-00-00-bbbbbbbb-0000-0000-0000-000000000000.jsonl': ''
    },
    async (root) => {
      // (a) 大文字と小文字は区別しない
      const expected = join(root, '2026', '11', '30', `rollout-2026-11-30T09-08-07-${ID}.jsonl`)
      assert.equal(await findRollout(ID, root), expected)
      assert.equal(await findRollout(ID.toUpperCase(), root), expected)
      // (c)
      assert.equal(await findRollout('cccccccc-0000-0000-0000-000000000000', root), null)
    }
  )
})

test('Codex の圧縮した会話記録と、末尾だけが同じ別のセッションの会話記録は選ばない', async () => {
  const other = `ffffffff-ffff-ffff-ffff-${ID.slice(-12)}`
  await withSessions(
    {
      [`2026/12/01/rollout-2026-12-01T00-00-00-${ID}.jsonl.zst`]: '',
      [`2026/12/02/rollout-2026-12-02T00-00-00-${other}.jsonl`]: '',
      [`2026/12/03/rollout-2026-12-03T00-00-00-x${ID}.jsonl`]: ''
    },
    async (root) => {
      // (d) .jsonl.zst しかない
      assert.equal(await findRollout(ID, root), null)
      // (f) 末尾の区画だけが同じ別の UUID
      assert.equal(await findRollout(`00000000-0000-0000-0000-${ID.slice(-12)}`, root), null)
    }
  )
})

test('Codex の会話記録は、rollout- のあとが開始時刻の形の名前だけを選ぶ', async () => {
  const id = '12345678-0000-0000-0000-000000000000'
  const right = `2026/12/10/rollout-2026-12-10T08-09-10-${id}.jsonl`
  await withSessions(
    {
      [right]: '',
      // 正しい名前の記録より新しい日付のフォルダにある
      [`2026/12/12/rollout-backup-${id}.jsonl`]: '',
      [`2026/12/13/rollout-2026-12-13-${id}.jsonl`]: '',
      [`2026/12/13/rollout-2026-12-13T1-02-03-${id}.jsonl`]: ''
    },
    async (root) => {
      assert.equal(await findRollout(id, root), join(root, ...right.split('/')))
    }
  )
  const only = '23456789-0000-0000-0000-000000000000'
  await withSessions(
    {
      [`2026/12/12/rollout-backup-${only}.jsonl`]: '',
      [`2026/12/13/rollout-x2026-12-13T10-00-00-${only}.jsonl`]: ''
    },
    async (root) => {
      assert.equal(await findRollout(only, root), null)
    }
  )
})

test('Codex のセッションの id が UUID の形でなければ、探さずに null を返す', async () => {
  // (e)
  await withSessions({ [`2026/12/13/rollout-2026-12-13T00-00-00-${ID}.jsonl`]: '' }, async (root) => {
    for (const id of ['', ID.slice(-12), `../${ID}`, `2026/12/13/${ID}`, `${ID}/..`, `${ID}.jsonl`, ` ${ID}`]) {
      assert.equal(await findRollout(id, root), null, id)
    }
  })
})

/** fn を流すあいだ node:fs/promises の readdir を数える関数に差し替え、呼ばれた回数を返す */
async function countReaddir(fn: () => Promise<void>): Promise<number> {
  const original = fsPromises.readdir
  let calls = 0
  fsPromises.readdir = (path) => {
    calls++
    return original(path)
  }
  syncBuiltinESMExports()
  try {
    await fn()
  } finally {
    fsPromises.readdir = original
    syncBuiltinESMExports()
  }
  return calls
}

test('Codex のセッションの id が UUID の形でなければ、フォルダを列挙しない', async () => {
  await withSessions({ [`2026/12/13/rollout-2026-12-13T00-00-00-${ID}.jsonl`]: '' }, async (root) => {
    for (const id of ['', ID.slice(-12), `../${ID}`, `2026/12/13/${ID}`, `${ID}/..`, `${ID}.jsonl`, ` ${ID}`]) {
      assert.equal(await countReaddir(async () => void (await findRollout(id, root))), 0, id)
    }
    // 同じ数え方で、UUID の形の id ではフォルダを列挙することを確かめる（ほかのテストと重ならない id を使い、覚えた結果に当てない）
    const uuid = '4567890a-0000-0000-0000-000000000000'
    assert.ok((await countReaddir(async () => void (await findRollout(uuid, root)))) > 0)
  })
})

test('Codex の見つからなかった id は、しばらく探し直さない。見つけた場所は覚えておく', async () => {
  await withSessions({}, async (root) => {
    const id = 'dddddddd-0000-0000-0000-000000000000'
    const now = 1_000_000
    assert.equal(await findRollout(id, root, now), null)
    const file = join(root, '2026', '12', '13', `rollout-2026-12-13T00-00-00-${id}.jsonl`)
    await mkdir(join(root, '2026', '12', '13'), { recursive: true })
    await writeFile(file, '')
    assert.equal(await findRollout(id, root, now + NOT_FOUND_TTL_MS - 1), null)
    assert.equal(await findRollout(id, root, now + NOT_FOUND_TTL_MS), file)
    // 見つけたあとは、ファイルがある限りそれを使う
    assert.equal(await findRollout(id, root, now), file)
  })
})

test('Codex のアダプタは CODEX_HOME の下の会話記録を読み、見つからなければ null を返す', async () => {
  const saved = process.env.CODEX_HOME
  await withSessions(
    {
      [`2026/12/13/rollout-2026-12-13T00-00-00-${ID}.jsonl`]: cxLines(cxStarted, cxMessage('user', '直して'), cxComplete('直しました。push しますか？', '2026-12-13T02:00:00.000Z'))
    },
    async (root) => {
      process.env.CODEX_HOME = join(root, '..')
      try {
        assert.deepEqual(await codex.readTranscript?.(ID, '/unused'), {
          lastReply: '直しました。push しますか？',
          turnEnded: true,
          turnEndedAt: Date.parse('2026-12-13T02:00:00.000Z')
        })
        assert.equal(await codex.readTranscript?.('eeeeeeee-0000-0000-0000-000000000000', '/unused'), null)
      } finally {
        if (saved === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = saved
      }
    }
  )
})

test('Codex のアダプタは、判定に使う行が 1 つもない記録では null を返す', async () => {
  const saved = process.env.CODEX_HOME
  const unknown = '34567890-0000-0000-0000-000000000000'
  const assistantOnly = '45678901-0000-0000-0000-000000000000'
  const empty = '56789012-0000-0000-0000-000000000000'
  await withSessions(
    {
      [`2026/12/13/rollout-2026-12-13T00-00-00-${unknown}.jsonl`]: cxLines(
        cx('session_meta', { id: unknown }),
        cx('turn_context', { cwd: '/x' }),
        cx('event_msg', { type: 'token_count', info: null }),
        cxMessage('developer', '指示'),
        'not json'
      ),
      [`2026/12/13/rollout-2026-12-13T00-00-01-${assistantOnly}.jsonl`]: cxLines(cx('session_meta', { id: assistantOnly }), cxMessage('assistant', '途中の報告')),
      [`2026/12/13/rollout-2026-12-13T00-00-02-${empty}.jsonl`]: ''
    },
    async (root) => {
      process.env.CODEX_HOME = join(root, '..')
      try {
        assert.equal(await codex.readTranscript?.(unknown, '/unused'), null)
        assert.equal(await codex.readTranscript?.(empty, '/unused'), null)
        // 判定に使う行があれば、今までどおりの値
        assert.deepEqual(await codex.readTranscript?.(assistantOnly, '/unused'), {
          lastReply: '途中の報告',
          turnEnded: false,
          turnEndedAt: null
        })
      } finally {
        if (saved === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = saved
      }
    }
  )
  // 純粋な関数の戻り値は変えない
  assert.deepEqual(readCodexState(cxLines(cx('turn_context', { cwd: '/x' }))), { lastReply: null, turnEnded: false, turnEndedAt: null })
})

/** `orca agent installed --json` の出力の形 */
const installedJson = (agents: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ ok: true, result: { agents }, ...extra })

test('orca agent installed の出力から、エージェントの id の集合を読む', () => {
  const json = installedJson([
    { id: 'claude', name: 'Claude', default: true },
    { id: 'codex', name: 'Codex', default: false },
    { id: 'gemini', name: 'Gemini', default: false }
  ])
  assert.deepEqual([...(parseInstalledAgents(json) ?? [])], ['claude', 'codex', 'gemini'])
  // 空の一覧は「どれもない」として読む（分からないとは区別する）
  assert.deepEqual(parseInstalledAgents(installedJson([])), new Set())
})

test('orca agent installed の出力が読めなければ「分からない」（null）とする', () => {
  const cases: Record<string, string> = {
    'ok が false': JSON.stringify({ ok: false, error: { code: 'x' } }),
    'ok がない': JSON.stringify({ result: { agents: [{ id: 'claude' }] } }),
    'result がない': JSON.stringify({ ok: true }),
    'result が null': JSON.stringify({ ok: true, result: null }),
    'result が配列': JSON.stringify({ ok: true, result: [{ id: 'claude' }] }),
    'agents がない': JSON.stringify({ ok: true, result: {} }),
    'agents が配列でない': JSON.stringify({ ok: true, result: { agents: { id: 'claude' } } }),
    'id が文字列でない要素': installedJson([{ id: 'claude' }, { id: 1 }]),
    'id がない要素': installedJson([{ id: 'claude' }, { name: 'Codex' }]),
    'オブジェクトでない要素': installedJson(['claude']),
    'JSON として読めない': 'not json',
    '空の文字列': '',
    '途中で切れた JSON': '{"ok":true,"result":{"agents":[',
    'JSON の null': 'null'
  }
  for (const [label, json] of Object.entries(cases)) assert.equal(parseInstalledAgents(json), null, label)
})

/**
 * orca コマンドの呼び出しの偽物。answers を呼ばれた順に返し（関数なら呼んだ結果）、呼ばれた引数を残す。
 * 時刻は time を書き換えて進める。締め切りのタイマーは掛かっているものを timers に残し、fire() で
 * 時刻を進めて鳴らす（本物の時間は待たない）
 */
function fakeInstalledDeps(...answers: (string | (() => Promise<string>))[]) {
  const calls: string[][] = []
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let nextHandle = 1
  const deps: InstalledAgentsDeps & { time: number; fire(): void } = {
    time: 1_000_000,
    async run(args) {
      calls.push(args)
      const answer = answers.shift()
      if (answer === undefined) throw new Error('no answer')
      return typeof answer === 'string' ? answer : answer()
    },
    now: () => deps.time,
    timer: {
      set(fn, ms) {
        const handle = nextHandle++
        timers.set(handle, { fn, ms })
        return handle
      },
      clear(handle) {
        timers.delete(handle as number)
      }
    },
    fire() {
      for (const [handle, timer] of [...timers]) {
        timers.delete(handle)
        deps.time += timer.ms
        timer.fn()
      }
    }
  }
  return { deps, calls, timers }
}

/** 実行中の非同期処理（Promise の then の連なり）を済ませる */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

test('Orca に起動できるエージェントを聞くときは orca agent installed --json を呼ぶ', async () => {
  const { deps, calls } = fakeInstalledDeps(installedJson([{ id: 'claude' }]))
  assert.deepEqual([...((await createInstalledAgents(deps)()) ?? [])], ['claude'])
  assert.deepEqual(calls, [['agent', 'installed', '--json']])
  assert.deepEqual(INSTALLED_ARGS, ['agent', 'installed', '--json'])
})

test('聞いた結果は 1 分の間覚えておき、過ぎたら聞き直す', async () => {
  const { deps, calls } = fakeInstalledDeps(installedJson([{ id: 'claude' }]), installedJson([{ id: 'codex' }]))
  const lookup = createInstalledAgents(deps)
  assert.equal(INSTALLED_TTL_MS, 60 * 1000)
  assert.deepEqual([...((await lookup()) ?? [])], ['claude'])
  deps.time += INSTALLED_TTL_MS - 1
  assert.deepEqual([...((await lookup()) ?? [])], ['claude'])
  assert.equal(calls.length, 1)
  deps.time += 1
  assert.deepEqual([...((await lookup()) ?? [])], ['codex'])
  assert.equal(calls.length, 2)
})

test('分からない結果（失敗、時間切れ、読めない出力）は覚えずに、次は聞き直す', async () => {
  const { deps, calls } = fakeInstalledDeps(
    async () => Promise.reject(new Error('timed out')),
    'not json',
    JSON.stringify({ ok: false }),
    installedJson([{ id: 'codex' }])
  )
  const lookup = createInstalledAgents(deps)
  assert.equal(await lookup(), null)
  assert.equal(await lookup(), null)
  assert.equal(await lookup(), null)
  assert.deepEqual([...((await lookup()) ?? [])], ['codex'])
  assert.equal(calls.length, 4)
  // 読めた結果は覚える
  assert.deepEqual([...((await lookup()) ?? [])], ['codex'])
  assert.equal(calls.length, 4)
})

test('覚えた結果が古くなってから聞き直して分からなければ、古い結果は使わずに「分からない」とする', async () => {
  const { deps } = fakeInstalledDeps(installedJson([{ id: 'claude' }]), 'not json')
  const lookup = createInstalledAgents(deps)
  assert.deepEqual([...((await lookup()) ?? [])], ['claude'])
  deps.time += INSTALLED_TTL_MS
  assert.equal(await lookup(), null)
})

test('聞いている最中に重ねて呼ばれたら、orca コマンドを 1 回だけ呼んで同じ結果を待つ', async () => {
  let release: (json: string) => void = () => {}
  const { deps, calls } = fakeInstalledDeps(() => new Promise<string>((resolve) => (release = resolve)))
  const lookup = createInstalledAgents(deps)
  const first = lookup()
  const second = lookup()
  release(installedJson([{ id: 'claude' }]))
  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b)
  assert.deepEqual([...(a ?? [])], ['claude'])
  assert.equal(calls.length, 1)
  // 分からない結果を待っている最中でも、重ねて呼ばれたら 1 回だけ
  const failing = fakeInstalledDeps(async () => Promise.reject(new Error('x')))
  const failingLookup = createInstalledAgents(failing.deps)
  assert.deepEqual(await Promise.all([failingLookup(), failingLookup()]), [null, null])
  assert.equal(failing.calls.length, 1)
})

test('orca コマンドが締め切りまでに決着しなければ「分からない」とし、次の要求ではもう一度聞く。遅れて届いた結果は覚えない', async () => {
  const late = deferred<string>()
  const { deps, calls, timers } = fakeInstalledDeps(() => late.promise, installedJson([{ id: 'codex' }]))
  const lookup = createInstalledAgents(deps)
  const first = lookup()
  // 締め切りは 5 秒。聞いている最中に重ねて呼ばれたものも、同じ締め切りで決着する
  const second = lookup()
  assert.equal(INSTALLED_TIMEOUT_MS, 5000)
  assert.deepEqual([...timers.values()].map((t) => t.ms), [INSTALLED_TIMEOUT_MS])
  deps.fire()
  assert.deepEqual(await Promise.all([first, second]), [null, null])
  assert.equal(calls.length, 1)
  // 締め切りのあとに遅れて届いた結果は覚えない
  late.resolve(installedJson([{ id: 'claude' }]))
  await flush()
  // 締め切りで返したあとは、聞いている最中の扱いを解いているので、次の要求でもう一度聞く
  assert.deepEqual([...((await lookup()) ?? [])], ['codex'])
  assert.equal(calls.length, 2)
  // 2 回目の結果は覚える
  assert.deepEqual([...((await lookup()) ?? [])], ['codex'])
  assert.equal(calls.length, 2)
})

test('orca コマンドが締め切りより先に決着したら、締め切りのタイマーを止める', async () => {
  const answer = deferred<string>()
  const { deps, timers } = fakeInstalledDeps(() => answer.promise, async () => Promise.reject(new Error('x')))
  const lookup = createInstalledAgents(deps)
  const first = lookup()
  assert.equal(timers.size, 1)
  answer.resolve(installedJson([{ id: 'claude' }]))
  assert.deepEqual([...((await first) ?? [])], ['claude'])
  assert.equal(timers.size, 0)
  // 失敗で決着したときも止める
  deps.time += INSTALLED_TTL_MS
  assert.equal(await lookup(), null)
  assert.equal(timers.size, 0)
})

test('「新しく頼む」で選べるエージェントは、Orca の一覧にあるものを登録の順に並べる', () => {
  const agents = [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
    { id: 'c', label: 'C' }
  ]
  const ids = (list: { id: string }[]) => list.map((a) => a.id)
  // 一覧の順でなく登録の順。一覧にあって登録にないものは出さない
  assert.deepEqual(ids(selectableAgents(agents, new Set(['c', 'x', 'a']))), ['a', 'c'])
  // 分からないときと、登録のどれも一覧にないときは、登録の全部
  assert.deepEqual(ids(selectableAgents(agents, null)), ['a', 'b', 'c'])
  assert.deepEqual(ids(selectableAgents(agents, new Set())), ['a', 'b', 'c'])
  assert.deepEqual(ids(selectableAgents(agents, new Set(['x']))), ['a', 'b', 'c'])
  // 登録したアダプタの id は、Orca の一覧の id と同じ名前
  assert.deepEqual(ids(selectableAgents(AGENTS, new Set(['codex']))), ['codex'])
})

/** execFile が返す失敗の形。見つからない（ENOENT）、終了コードが 0 でない、時間切れ（kill された） */
const notFound = () => Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn orca' })
const exitFailure = () => Object.assign(new Error('Command failed'), { code: 1 })
const timedOut = () => Object.assign(new Error('Command failed'), { code: null, killed: true, signal: 'SIGTERM' })

/**
 * コマンドの実行の偽物。answers を呼ばれた順に使い（Error なら reject、関数なら呼んだ結果）、
 * 呼ばれた実行ファイルと待ち時間を残す。実行には elapsedMs だけ時刻が進む
 */
function fakeCliDeps(answers: (string | Error | (() => Promise<string>))[], elapsedMs = 0) {
  const calls: { cli: string; args: string[]; timeoutMs: number }[] = []
  const deps: OrcaCliDeps & { time: number } = {
    time: 1_000_000,
    env: {},
    async run(cli, args, timeoutMs) {
      calls.push({ cli, args, timeoutMs })
      deps.time += elapsedMs
      const answer = answers.shift()
      if (answer === undefined) throw new Error('no answer')
      if (answer instanceof Error) throw answer
      return typeof answer === 'string' ? answer : answer()
    },
    now: () => deps.time
  }
  return { deps, calls }
}

test('orca コマンドが時間切れになったら、アプリに入っているものでやり直さずに失敗にする', async () => {
  const { deps, calls } = fakeCliDeps([timedOut()], 5000)
  const orcaCli = createOrcaCli(deps)
  await assert.rejects(orcaCli(['agent', 'installed', '--json'], { timeoutMs: 5000, retry: 'not-found' }), { killed: true })
  assert.deepEqual(calls, [{ cli: 'orca', args: ['agent', 'installed', '--json'], timeoutMs: 5000 }])
})

test('orca コマンドが見つからなければ、残りの時間でアプリに入っているものを試す', async () => {
  const { deps, calls } = fakeCliDeps([notFound(), '{"ok":true}'], 300)
  const orcaCli = createOrcaCli(deps)
  assert.equal(await orcaCli(['agent', 'installed', '--json'], { timeoutMs: 5000, retry: 'not-found' }), '{"ok":true}')
  assert.deepEqual(
    calls.map((c) => [c.cli, c.timeoutMs]),
    [
      ['orca', 5000],
      [FALLBACK_CLI, 4700]
    ]
  )
  assert.deepEqual(calls[1].args, ['agent', 'installed', '--json'])
  // 見つからないと分かるまでに時間を使い切っていれば、試さない
  const spent = fakeCliDeps([notFound(), '{"ok":true}'], 5000)
  await assert.rejects(createOrcaCli(spent.deps)(['agent', 'installed', '--json'], { timeoutMs: 5000, retry: 'not-found' }), { code: 'ENOENT' })
  assert.equal(spent.calls.length, 1)
})

test('orca コマンドが見つからない以外の理由で失敗したら、やり直さずに失敗にする', async () => {
  const { deps, calls } = fakeCliDeps([exitFailure()])
  await assert.rejects(createOrcaCli(deps)(['agent', 'installed', '--json'], { timeoutMs: 5000, retry: 'not-found' }), { code: 1 })
  assert.equal(calls.length, 1)
  // ORCA_CLI_COMMAND でアプリに入っているものを直に指しているときは、見つからなくてもやり直さない
  const direct = fakeCliDeps([notFound()])
  direct.deps.env = { ORCA_CLI_COMMAND: FALLBACK_CLI }
  await assert.rejects(createOrcaCli(direct.deps)(['agent', 'installed', '--json'], { timeoutMs: 5000, retry: 'not-found' }), { code: 'ENOENT' })
  assert.deepEqual(direct.calls.map((c) => c.cli), [FALLBACK_CLI])
})

test('やり直しの条件を指定しなければ、どんな失敗でも待ち時間をまるごと使ってアプリに入っているものを試す', async () => {
  for (const failure of [notFound(), exitFailure(), timedOut()]) {
    const { deps, calls } = fakeCliDeps([failure, 'opened'], 10000)
    assert.equal(await createOrcaCli(deps)(['plugin', 'open', 'x.orukai']), 'opened', failure.message)
    assert.deepEqual(
      calls.map((c) => [c.cli, c.timeoutMs]),
      [
        ['orca', 10000],
        [FALLBACK_CLI, 10000]
      ],
      failure.message
    )
  }
  // ORCA_CLI_COMMAND があればそれを先に使う。アプリに入っているものもだめなら、その失敗で reject する
  const { deps, calls } = fakeCliDeps([exitFailure(), timedOut()])
  deps.env = { ORCA_CLI_COMMAND: '/opt/bin/orca' }
  await assert.rejects(createOrcaCli(deps)(['plugin', 'list', '--json'], { timeoutMs: 3000 }), { killed: true })
  assert.deepEqual(calls.map((c) => c.cli), ['/opt/bin/orca', FALLBACK_CLI])
})

/**
 * コマンドの実行の偽物。answers を呼ばれた順に使い（Error なら reject）、
 * 時間切れのときに子プロセスへ送るシグナルとして渡されたものを signals に残す
 */
function fakeSignalDeps(answers: (string | Error)[]) {
  const signals: (KillSignal | undefined)[] = []
  const deps: OrcaCliDeps = {
    env: {},
    now: () => 1_000_000,
    async run(_cli, _args, _timeoutMs, killSignal) {
      signals.push(killSignal)
      const answer = answers.shift()
      if (answer === undefined) throw new Error('no answer')
      if (answer instanceof Error) throw answer
      return answer
    }
  }
  return { deps, signals }
}

test('時間切れのシグナルを指定したら、実行とアプリに入っているものでのやり直しの両方に渡す', async () => {
  // 見つからないときだけやり直す呼び方
  const notFoundRetry = fakeSignalDeps([notFound(), '{"ok":true}'])
  assert.equal(
    await createOrcaCli(notFoundRetry.deps)(['agent', 'installed', '--json'], { timeoutMs: 5000, retry: 'not-found', killSignal: 'SIGKILL' }),
    '{"ok":true}'
  )
  assert.deepEqual(notFoundRetry.signals, ['SIGKILL', 'SIGKILL'])
  // どんな失敗でもやり直す呼び方
  const anyRetry = fakeSignalDeps([exitFailure(), 'opened'])
  assert.equal(await createOrcaCli(anyRetry.deps)(['plugin', 'open', 'x.orukai'], { killSignal: 'SIGKILL' }), 'opened')
  assert.deepEqual(anyRetry.signals, ['SIGKILL', 'SIGKILL'])
})

test('時間切れのシグナルを指定しなければ、実行には渡さない（execFile の既定の SIGTERM になる）', async () => {
  const { deps, signals } = fakeSignalDeps([exitFailure(), 'opened'])
  assert.equal(await createOrcaCli(deps)(['plugin', 'open', 'x.orukai']), 'opened')
  assert.deepEqual(signals, [undefined, undefined])
})

/** 差し替えた実行に渡されたもの。実行ファイルは ORCA_CLI_COMMAND で変わるので残さない */
type RecordedRun = { args: string[]; timeoutMs: number; killSignal: KillSignal | undefined }

test('起動できるエージェントの一覧の取得は、時間切れのときに子プロセスへ SIGKILL を送る', async () => {
  const calls: RecordedRun[] = []
  replaceCommandRunner(async (_cli, args, timeoutMs, killSignal) => {
    calls.push({ args, timeoutMs, killSignal })
    return installedJson([{ id: 'claude' }])
  })
  try {
    assert.deepEqual([...((await createInstalledAgents()()) ?? [])], ['claude'])
  } finally {
    replaceCommandRunner(null)
  }
  assert.equal(INSTALLED_KILL_SIGNAL, 'SIGKILL')
  assert.deepEqual(calls, [{ args: ['agent', 'installed', '--json'], timeoutMs: INSTALLED_TIMEOUT_MS, killSignal: 'SIGKILL' }])
})

test('パネルを開く呼び出しは、時間切れのシグナルを指定しない（今までどおり）', async () => {
  const calls: RecordedRun[] = []
  replaceCommandRunner(async (_cli, args, timeoutMs, killSignal) => {
    calls.push({ args, timeoutMs, killSignal })
    return args[1] === 'list' ? JSON.stringify({ result: [{ pluginKey: 'local.orukai', status: 'running' }] }) : 'opened'
  })
  try {
    assert.equal(await openOwnPanel(), true)
  } finally {
    replaceCommandRunner(null)
  }
  assert.deepEqual(
    calls.map((c) => [c.args[1], c.killSignal]),
    [
      ['list', undefined],
      ['open', undefined]
    ]
  )
})

test('セッション名は、制御文字の並びを空白 1 つにして前後の空白を落とし、途中の空白は残す', () => {
  assert.equal(normalizeTitle('  レビュー  '), 'レビュー')
  assert.equal(normalizeTitle('a\r\n\tb'), 'a b')
  assert.equal(normalizeTitle('a\u0000b\u001f\u007fc'), 'a b c')
  assert.equal(normalizeTitle('\n名前\n'), '名前')
  assert.equal(normalizeTitle('a  b   c'), 'a  b   c')
  assert.equal(normalizeTitle(' \n\t '), '')
  assert.equal(normalizeTitle('--json "x" $HOME'), '--json "x" $HOME')
})

/** `orca terminal list --json` の出力。tabs は [ターミナルの id, タブの id] の並び */
const terminalListJson = (tabs: [string, string][]) =>
  JSON.stringify({ ok: true, result: { terminals: tabs.map(([handle, tabId]) => ({ handle, tabId, title: 'x' })) } })
/** t1 が 1 ペインのタブにある一覧と、分割したタブにある一覧 */
const SINGLE = terminalListJson([['t1', 'tab1'], ['t2', 'tab2'], ['t3', 'tab2']])
const SPLIT = terminalListJson([['t0', 'tab0'], ['t1', 'tab1'], ['t2', 'tab1']])

test('同じタブのターミナルが 2 つ以上あれば分割とし、一覧が読めないかターミナルがなければ分からないとする', () => {
  assert.equal(isSplitTab(SINGLE, 't1'), false)
  assert.equal(isSplitTab(SPLIT, 't1'), true)
  assert.equal(isSplitTab(SPLIT, 't2'), true)
  assert.equal(isSplitTab(SPLIT, 'gone'), null)
  for (const output of ['', 'not json', 'null', '[]', '{}', '{"result":null}', '{"result":{}}', '{"result":{"terminals":{}}}', '{"result":{"terminals":[]}}', '{"result":{"terminals":[null,{"handle":"t1"}]}}']) {
    assert.equal(isSplitTab(output, 't1'), null, output)
  }
})

/**
 * 差し替えた実行で renameTerminal を呼び、呼ばれた引数・待ち時間・シグナルを返す。answers は呼ばれた順に使う。
 * 時刻は、1 回の実行ごとに elapsedMs だけ進む
 */
async function recordRename(title: string, answers: (string | Error)[], elapsedMs = 0): Promise<{ calls: RecordedRun[]; error: unknown }> {
  const calls: RecordedRun[] = []
  let time = 1_000_000
  const saved = process.env.ORCA_CLI_COMMAND
  // アプリに入っているものを直に指しているとやり直さないので、環境変数の影響を除く
  delete process.env.ORCA_CLI_COMMAND
  replaceCommandRunner(async (_cli, args, timeoutMs, killSignal) => {
    calls.push({ args, timeoutMs, killSignal })
    time += elapsedMs
    const answer = answers.shift()
    if (answer === undefined) throw new Error('no answer')
    if (answer instanceof Error) throw answer
    return answer
  })
  try {
    await renameTerminal('t1', title, () => time)
    return { calls, error: null }
  } catch (error) {
    return { calls, error }
  } finally {
    replaceCommandRunner(null)
    if (saved !== undefined) process.env.ORCA_CLI_COMMAND = saved
  }
}

const LIST_ARGS = ['terminal', 'list', '--json']
const renameArgs = (title: string) => ['terminal', 'rename', '--terminal', 't1', `--title=${title}`, '--json']
const paneTitleArgs = (title: string) => ['terminal', 'set-pane-title', '--terminal', 't1', `--title=${title}`, '--json']

test('1 ペインのタブではタブ名を変えてペインの題名を消し、分割したタブではペインの題名だけを変える', async () => {
  // 名前は --title=<値> の 1 引数で渡す
  for (const title of ['新しい名前', '', '--json', `"a" 'b' $HOME \`x\``]) {
    // rename と set-pane-title の出力は読まない
    const single = await recordRename(title, [SINGLE, 'not json', ''])
    assert.equal(single.error, null, title)
    assert.deepEqual(single.calls.map((c) => c.args), [LIST_ARGS, renameArgs(title), paneTitleArgs('')], title)

    const split = await recordRename(title, [SPLIT, 'not json'])
    assert.equal(split.error, null, title)
    assert.deepEqual(split.calls.map((c) => c.args), [LIST_ARGS, paneTitleArgs(title)], title)
    // シグナルは既定のまま
    assert.deepEqual([...single.calls, ...split.calls].map((c) => c.killSignal), Array(5).fill(undefined))
  }
})

test('セッション名を変える途中でどれかが失敗したら、続きを呼ばずに失敗にする', async () => {
  for (const output of ['not json', terminalListJson([['t2', 'tab2']])]) {
    const unknown = await recordRename('x', [output, '', ''])
    assert.ok(unknown.error instanceof Error, output)
    assert.equal(unknown.calls.length, 1, output)
  }
  // 見つからない以外の失敗なので、やり直しもしない
  for (const failure of [exitFailure(), timedOut()]) {
    for (const before of [[], [SINGLE], [SINGLE, ''], [SPLIT]]) {
      const failed = await recordRename('x', [...before, failure, '', ''])
      assert.equal(failed.error, failure)
      assert.equal(failed.calls.length, before.length + 1)
    }
  }
})

test('セッション名を変える時間は、すべての呼び出しで 5 秒を分け合う。残りがなければ続きを呼ばない', async () => {
  assert.equal(RENAME_TIMEOUT_MS, 5000)
  const single = await recordRename('x', [SINGLE, '', ''], 1500)
  assert.equal(single.error, null)
  assert.deepEqual(single.calls.map((c) => c.timeoutMs), [5000, 3500, 2000])
  const split = await recordRename('x', [SPLIT, ''], 1500)
  assert.equal(split.error, null)
  assert.deepEqual(split.calls.map((c) => c.timeoutMs), [5000, 3500])

  const spentByTwo = await recordRename('x', [SINGLE, '', ''], 2500)
  assert.ok(spentByTwo.error instanceof Error)
  assert.deepEqual(spentByTwo.calls.map((c) => c.args), [LIST_ARGS, renameArgs('x')])
  const spentByList = await recordRename('x', [SPLIT, ''], 5000)
  assert.ok(spentByList.error instanceof Error)
  assert.deepEqual(spentByList.calls.map((c) => c.args), [LIST_ARGS])
})

test('セッション名を変えるコマンドは、見つからないときだけアプリに入っているものでやり直す', async () => {
  const retried = await recordRename('x', [notFound(), SINGLE, notFound(), '', notFound(), ''])
  assert.equal(retried.error, null)
  assert.deepEqual(
    retried.calls.map((c) => c.args),
    [LIST_ARGS, LIST_ARGS, renameArgs('x'), renameArgs('x'), paneTitleArgs(''), paneTitleArgs('')]
  )
})

/** 外から解決できる Promise */
function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('重ねて出した要求は、いちばん新しく出したものの応答だけをいちばん新しいとする', async () => {
  const pending = [deferred<string>(), deferred<string>(), deferred<string>()]
  let calls = 0
  const request = latestOnly(() => pending[calls++].promise)
  const first = request()
  const second = request()
  // 新しいほうが先に届き、古いほうがあとから届いても、古いほうはいちばん新しいとしない
  pending[1].resolve('new')
  pending[0].resolve('old')
  assert.deepEqual(await second, { latest: true, value: 'new' })
  assert.deepEqual(await first, { latest: false, value: 'old' })
  // 届いたあとに出した要求は、また番号を進める
  const third = request()
  pending[2].resolve('next')
  assert.deepEqual(await third, { latest: true, value: 'next' })
  assert.equal(calls, 3)
})

test('重ねずに出した要求の応答は、いちばん新しいとする。失敗はそのまま返す', async () => {
  const request = latestOnly(async () => 'only')
  assert.deepEqual(await request(), { latest: true, value: 'only' })
  assert.deepEqual(await request(), { latest: true, value: 'only' })
  const failing = latestOnly(async () => Promise.reject(new Error('boom')))
  await failing().then(
    () => assert.ok(false, 'reject するはず'),
    (error: unknown) => assert.equal((error as Error).message, 'boom')
  )
})

/** ブックマークの印 */
const mark = (terminalId: string, sessionId: string | null = null): Bookmark => ({ terminalId, sessionId })
/** 印の決まりに要る分だけのセッション */
const session = (terminalId: string | null, sessionId: string | null = null, stateStartedAt = 0) => ({ terminalId, sessionId, stateStartedAt })
const COMPLETE = { complete: true }
const PARTIAL = { complete: false }

test('保存された印が配列でなければ 0 件とみなし、例外を投げない', () => {
  for (const raw of [null, undefined, 'x', 1, true, {}, { terminalId: 't1', sessionId: null }]) assert.deepEqual(parseBookmarks(raw), [], String(raw))
})

test('保存された印は、形の違うものを捨て、sessionId の形が違えば null にし、同じターミナルは先のものだけ残す', () => {
  const broken = [null, undefined, 't0', 0, [], {}, { sessionId: 's' }, { terminalId: '' }, { terminalId: 1 }, { terminalId: null, sessionId: 's' }]
  assert.deepEqual(parseBookmarks(broken), [])
  assert.deepEqual(
    parseBookmarks([
      ...broken,
      // 知らない項目は残さない
      { terminalId: 't1', sessionId: 's1', title: '題名' },
      { terminalId: 't2', sessionId: 5 },
      { terminalId: 't3', sessionId: '' },
      { terminalId: 't4' },
      { terminalId: 't1', sessionId: 's9' }
    ]),
    [mark('t1', 's1'), mark('t2'), mark('t3'), mark('t4')]
  )
})

test('印は末尾に付き、外すとほかの順は変わらない。ターミナルのないセッションには付かない', () => {
  const sessions = [session('t1', 's1'), session('t2'), session('t3', 's3')]
  let marks: Bookmark[] = []
  for (const s of [sessions[2], sessions[0], sessions[1]]) marks = addBookmark(marks, s, sessions)
  assert.deepEqual(marks, [mark('t3', 's3'), mark('t1', 's1'), mark('t2')])
  // もう付いていれば変わらない
  assert.equal(addBookmark(marks, sessions[0], sessions), marks)
  assert.deepEqual(removeBookmark(marks, sessions[0], sessions), [mark('t3', 's3'), mark('t2')])
  assert.equal(addBookmark(marks, session(null, 's4'), sessions), marks)
  assert.equal(isBookmarked(marks, session(null, 's1')), false)
})

test('印が上限に達していたら、一覧にない印を先頭から捨てて足す。一覧にある印は上限を超えても捨てない', () => {
  assert.equal(BOOKMARK_MAX, 200)
  const full = Array.from({ length: BOOKMARK_MAX }, (_, i) => mark(`t${i}`))
  const added = session('new', 's')
  // t0 は一覧にあるので残し、一覧にない印のうち先頭の t1 だけを捨てる
  const next = addBookmark(full, added, [session('t0'), added])
  assert.deepEqual(next, [full[0], ...full.slice(2), mark('new', 's')])
  // 1 件少なければ捨てない
  assert.equal(addBookmark(full.slice(1), added, [added]).length, BOOKMARK_MAX)
  const listed = [...full.map((b) => session(b.terminalId)), added]
  assert.deepEqual(addBookmark(full, added, listed), [...full, mark('new', 's')])
})

test('印を外すと、同じ sessionId で一覧に行のない印も消え、突き合わせても戻らない', () => {
  const b = session('B', 's1')
  const left = removeBookmark([mark('A', 's1'), mark('C', 's2'), mark('B', 's1')], b, [b])
  assert.deepEqual(left, [mark('C', 's2')])
  assert.equal(reconcileBookmarks(left, [b], COMPLETE), left)
  // セッションの sessionId がまだ分からなくても、外す印の sessionId で見つける
  const unknown = session('B')
  assert.deepEqual(removeBookmark([mark('A', 's1'), mark('B', 's1')], unknown, [unknown]), [])
  // sessionId が null どうしは、同じセッションとみなさない
  assert.deepEqual(removeBookmark([mark('A'), mark('B')], unknown, [unknown]), [mark('A')])
})

test('印を外しても、一覧に行のある別のターミナルの印は、同じ sessionId でも残る', () => {
  const [a, b] = [session('A', 's1'), session('B', 's1')]
  assert.deepEqual(removeBookmark([mark('A', 's1'), mark('B', 's1')], b, [a, b]), [mark('A', 's1')])
})

test('同じターミナルで sessionId が変わったら印の sessionId を新しくし、null では上書きしない', () => {
  const marks = [mark('t1', 's1'), mark('t2')]
  for (const options of [COMPLETE, PARTIAL]) {
    assert.deepEqual(reconcileBookmarks(marks, [session('t1', 's9'), session('t2', 's2')], options), [mark('t1', 's9'), mark('t2', 's2')])
    assert.equal(reconcileBookmarks(marks, [session('t1'), session('t2')], options), marks)
  }
})

test('ターミナルが見当たらなければ、同じ sessionId のセッションへ位置を変えずに引っ越す', () => {
  const marks = [mark('t0'), mark('old', 's1'), mark('t2')]
  assert.deepEqual(reconcileBookmarks(marks, [session('new', 's1'), session('t2'), session(null, 's1', 9)], COMPLETE), [
    mark('t0'),
    mark('new', 's1'),
    mark('t2')
  ])
  // 元のターミナルの行があれば、同じ sessionId の別の行へは移らない
  const both = [mark('A', 's1')]
  assert.equal(reconcileBookmarks(both, [session('B', 's1', 9), session('A', 's1', 1)], COMPLETE), both)
  assert.equal(reconcileBookmarks(both, [session('B', 's1', 9), session('A', null, 1)], COMPLETE), both)
})

test('引っ越し先の候補が 2 つなら、状態の変わった時刻の新しいほう、同じならターミナルの id の小さいほうを選ぶ', () => {
  const marks = [mark('old', 's1')]
  const moved = (...sessions: ReturnType<typeof session>[]) => reconcileBookmarks(marks, sessions, COMPLETE)[0].terminalId
  assert.equal(moved(session('a', 's1', 1), session('b', 's1', 2)), 'b')
  assert.equal(moved(session('b', 's1', 2), session('a', 's1', 1)), 'b')
  assert.equal(moved(session('b', 's1', 1), session('a', 's1', 1)), 'a')
  assert.equal(moved(session('a', 's1', 1), session('b', 's1', 1)), 'a')
})

test('ほかの印が当たっている行へは引っ越さず、2 つの印が同じ行を取り合わない', () => {
  // B の行には、あとに並ぶ印がターミナルで当たっている
  const taken = [mark('A', 's1'), mark('B', 's1')]
  assert.equal(reconcileBookmarks(taken, [session('B', 's1')], COMPLETE), taken)
  // どちらも当たる行がなければ、先の印だけが引っ越す
  assert.deepEqual(reconcileBookmarks([mark('A', 's1'), mark('B', 's1')], [session('C', 's1')], COMPLETE), [mark('C', 's1'), mark('B', 's1')])
})

test('読み取りに欠けがあれば引っ越さない。見当たらない印は、欠けの有無にかかわらず残る', () => {
  const marks = [mark('old', 's1'), mark('gone', 's2'), mark('unknown')]
  assert.equal(reconcileBookmarks(marks, [session('new', 's1')], PARTIAL), marks)
  for (const options of [COMPLETE, PARTIAL]) {
    assert.equal(reconcileBookmarks(marks, [], options), marks)
    assert.equal(reconcileBookmarks(marks, [session('other', 's9'), session('none')], options), marks)
  }
})

test('印の付いたセッションを印の順に、残りを元の順に分ける', () => {
  const [a, b, c, none] = [session('a'), session('b'), session('c'), session(null)]
  assert.deepEqual(splitBookmarked([mark('c'), mark('gone'), mark('a')], [a, none, b, c]), { marked: [c, a], rest: [none, b] })
  assert.deepEqual(splitBookmarked([], [a, b]), { marked: [], rest: [a, b] })
})

test('星と鉛筆は、覚えた場所にその行が出ていればそこ、出ていなければ出ているほうに出す', () => {
  // [覚えた場所, 印があるか, 返事が要るか, 出す場所]
  const cases = [
    ['status', false, false, 'status'],
    ['status', false, true, 'status'],
    ['status', true, false, 'bookmark'],
    ['status', true, true, 'status'],
    ['bookmark', false, false, 'status'],
    ['bookmark', false, true, 'status'],
    ['bookmark', true, false, 'bookmark'],
    ['bookmark', true, true, 'bookmark']
  ] as const
  for (const [remembered, marked, needs, shown] of cases) {
    assert.equal(placeOf(remembered, marked, needs), shown, `${remembered} ${marked} ${needs}`)
  }
})
