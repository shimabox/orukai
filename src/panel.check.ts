// `orca plugin check` は場面ごとにパネルを描く。セッションがある場面とない場面を用意する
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
  question,
  renamable: true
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
  // 印の付いた場面。b1 は返事が要るので 2 か所に出る。gone は一覧にない印
  bookmarked: {
    persisted: {
      plugin: {
        bookmarks: [
          { terminalId: 'b3', sessionId: null },
          { terminalId: 'gone', sessionId: 's-gone' },
          { terminalId: 'b1', sessionId: null },
          { terminalId: 'b2', sessionId: null }
        ]
      }
    },
    requests: {
      'tasks.list': () => ({
        agents: [CLAUDE],
        failedWorkspaces: 0,
        tasks: [
          task('b1', 'PR をレビューする', ['my-app', 'main'], 'done', 3 * MINUTE, 'push してよいですか？'),
          task('b2', 'テストを直す', ['my-app', 'main'], 'working', 5 * MINUTE),
          task('b3', '古いブランチの整理', ['my-app', 'main'], 'done', 50 * HOUR),
          task('b4', '型を直す', ['my-app', 'main'], 'working', 2 * MINUTE)
        ]
      })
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
  },
  // README（英語）のスクリーンショット用。demo と同じ並びで、題と質問を英語にしたもの
  demoEn: {
    requests: {
      'tasks.list': () => ({
        agents: [CLAUDE, CODEX],
        failedWorkspaces: 0,
        tasks: [
          task('e1', 'Fix the error message on the login page', ['my-app', 'fix/login-error'], 'done', 3 * MINUTE, 'Is it OK to push this?'),
          task('e2', 'Update dependencies', ['my-app', 'chore/deps'], 'done', 8 * MINUTE, 'Should I include major updates as well?', 'codex'),
          task('e3', 'Add tests for the search API', ['my-app', 'test/search-api'], 'working', 2 * MINUTE),
          task('e4', 'Rewrite the setup steps in the README', ['docs', 'main'], 'working', 12 * MINUTE, null, 'codex'),
          task('e5', 'Refactor the settings page', ['my-app', 'refactor/settings'], 'done', 40 * MINUTE),
          task('e6', 'Find out why CI is slow', ['my-app', 'main'], 'done', 5 * HOUR, null, 'codex'),
          task('e7', 'Draft the release notes', ['docs', 'release-notes'], 'done', 30 * HOUR),
          task('e8', 'Clean up old branches', ['my-app', 'main'], 'done', 50 * HOUR)
        ]
      }),
      'start.targets': () => ({
        agents: [CLAUDE, CODEX],
        workspaces: [
          { id: 'w-e1', label: 'my-app / fix/login-error' },
          { id: 'w-e6', label: 'my-app / main' }
        ],
        projects: [{ id: 'p1', label: 'my-app', hostId: 'local' }],
        focusedWorkspaceId: 'w-e6'
      })
    }
  }
})
