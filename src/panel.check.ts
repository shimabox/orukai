// `orca plugin check` は場面ごとにパネルを描く。会話がある場面とない場面を用意する
import { defineCheck } from 'orca/testing'
import type { Task } from './protocol'

const now = Date.now()
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE

const CLAUDE = { id: 'claude', label: 'Claude' }
const CODEX = { id: 'codex', label: 'Codex' }

const task = (
  key: string,
  title: string,
  where: [string, string],
  state: Task['state'],
  ago: number,
  question: string | null = null,
  agent: string = 'claude'
): Task => ({
  key,
  agent,
  terminalId: key,
  sessionId: null,
  workspaceId: `w-${key}`,
  workspaceName: where[1],
  project: where[0],
  branch: 'main',
  title,
  state,
  stateStartedAt: now - ago,
  question
})

export default defineCheck({
  empty: {
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  },
  some: {
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'w1', kind: 'worktree', name: 'レビュー', project: 'my-app', path: '/r/w1', branch: 'main', hostId: 'local', status: { state: 'working', unread: false, terminalCount: 2, lastActivityAt: now } }
        ],
        truncated: false
      },
      'agents.list': {
        agents: [
          { terminalId: 't1', title: 'PR をレビューする', agent: 'claude', state: 'waiting', stateStartedAt: now - 60000 },
          { terminalId: 't2', title: 'テストを直す', agent: 'claude', state: 'working', stateStartedAt: now - 300000 },
          // 対応していないエージェントは並べない
          { terminalId: 't3', title: 'ほかのエージェントの作業', agent: 'unknown-agent', state: 'working', stateStartedAt: now }
        ]
      }
    }
  },
  // README のスクリーンショット用。ワーカーの答えを差し替えて、すべての欄が出る場面を作る
  demo: {
    requests: {
      'tasks.list': () => ({
        agents: [CLAUDE, CODEX],
        failedWorkspaces: 0,
        tasks: [
          task('d1', 'ログイン画面のエラー表示を直す', ['my-app', 'fix/login-error'], 'done', 3 * MINUTE, 'この内容で push してよいですか？'),
          task('d2', '依存パッケージの更新', ['my-app', 'chore/deps'], 'done', 8 * MINUTE, 'メジャー更新も含めますか？', 'codex'),
          task('d3', '検索 API のテストを足す', ['my-app', 'test/search-api'], 'working', 2 * MINUTE),
          task('d4', 'README の手順を書き直す', ['docs', 'main'], 'working', 12 * MINUTE, null, 'codex'),
          task('d5', '設定画面のリファクタリング', ['my-app', 'refactor/settings'], 'done', 40 * MINUTE),
          task('d6', 'CI が遅い原因を調べる', ['my-app', 'main'], 'done', 5 * HOUR, null, 'codex'),
          task('d7', 'リリースノートの下書き', ['docs', 'release-notes'], 'done', 30 * HOUR),
          task('d8', '古いブランチの整理', ['my-app', 'main'], 'done', 50 * HOUR)
        ]
      }),
      'start.targets': () => ({
        agents: [CLAUDE, CODEX],
        workspaces: [
          { id: 'w-d1', label: 'my-app / fix/login-error' },
          { id: 'w-d6', label: 'my-app / main' }
        ],
        projects: [{ id: 'p1', label: 'my-app', hostId: 'local' }],
        focusedWorkspaceId: 'w-d6'
      })
    }
  }
})
