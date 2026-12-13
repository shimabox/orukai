// Orca に依存しない判定のテスト。CI では Orca なしの素の Node で流す（npm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findQuestion } from './question'
import { dictionaryKeys, messages, resolveLocale } from './i18n'
import { findPluginKey } from './open-panel'
import { needsReplyTasks, statusBarFor } from './status'
import { encodeProjectDir, readState } from './agents/claude'
import { AGENTS, findAgent } from './agents/registry'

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
  title: `会話${key}`,
  state,
  stateStartedAt: at,
  question
})

test('ステータスバーに返事が要る会話の数を出し、0件なら灰色で出す', () => {
  const none = statusBarFor([t('a', 'working', null, 1), t('b', 'done', null, 2)], 'ja')
  assert.equal(none.visible, true)
  assert.equal(none.text, '返事が要る 0')
  assert.equal(none.tone, 'neutral')
  const bar = statusBarFor([t('a', 'waiting', null, 1), t('b', 'done', 'push しますか？', 2), t('c', 'working', null, 3)], 'ja')
  assert.equal(bar.visible, true)
  assert.equal(bar.text, '返事が要る 2')
  assert.equal(bar.tone, 'warning')
  // 新しい順に並べ、質問の文も添える
  assert.ok(bar.tooltip.indexOf('会話b「push しますか？」') < bar.tooltip.indexOf('会話a'))
})

test('返事が要る会話を新しい順に返す', () => {
  const keys = needsReplyTasks([t('a', 'waiting', null, 1), t('b', 'done', 'x?', 3), t('c', 'done', null, 5)]).map((x) => x.key)
  assert.deepEqual(keys, ['b', 'a'])
})

test('開くパネルのプラグインの key を、動いているものから選ぶ', () => {
  const list = (plugins: object[]) => JSON.stringify({ ok: true, result: { plugins } })
  assert.equal(
    findPluginKey(list([
      { pluginKey: 'acme.other', status: 'running' },
      { pluginKey: 'someone.orca-ha-orca', status: 'disabled' },
      { pluginKey: 'local.orca-ha-orca', status: 'running' },
      // id が違うものは、名前が似ていても選ばない
      { pluginKey: 'local.ha-orca', status: 'running' }
    ])),
    'local.orca-ha-orca'
  )
  assert.equal(findPluginKey(list([{ pluginKey: 'x.orca-ha-orca', status: 'idle' }])), 'x.orca-ha-orca')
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

test('下の帯の文を英語でも出し、題名のない会話は「題名なし」と訳す', () => {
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
