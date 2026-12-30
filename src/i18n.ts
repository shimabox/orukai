// 画面に出す文の辞書。英語を基準の型にし、日本語にキーの抜けや形の違いがあれば型の確認で止まる。
// Orca の表示言語（BCP-47）が ja で始まれば日本語、それ以外は英語にする。

export type Locale = 'en' | 'ja'

export function resolveLocale(tag: string | null | undefined): Locale {
  return tag?.toLowerCase().startsWith('ja') ? 'ja' : 'en'
}

const en = {
  // 欄の名前
  groupNeeds: 'Needs reply',
  groupWorking: 'Working',
  groupBookmarks: 'Bookmarks',
  groupRecent: 'Idle',
  groupOld: 'Idle (over 1 day)',
  /** 畳んだ欄の見出しに付ける件数 */
  groupCount: (label: string, n: number) => `${label} ${n}`,
  // 一覧
  loading: 'Collecting sessions',
  sessionCount: (n: number) => (n === 1 ? '1 session' : `${n} sessions`),
  refresh: 'Refresh',
  failedTitle: 'Something went wrong',
  failedWorkspaces: (n: number) => (n === 1 ? "Couldn't read 1 workspace" : `Couldn't read ${n} workspaces`),
  emptyTitle: 'No sessions',
  /** agents は対応するエージェントの名前 */
  emptyDescription: (agents: string[]) => `Start ${agents.join(' or ')} in an Orca terminal and it shows up here.`,
  untitled: '(untitled)',
  question: (q: string) => `“${q}”`,
  blocked: 'Waiting for a permission prompt',
  focusFailed: (detail: string) => `Couldn't switch to the tab: ${detail}`,
  // ブックマーク
  bookmarkAdd: (title: string) => `Bookmark “${title}”`,
  bookmarkRemove: (title: string) => `Remove bookmark from “${title}”`,
  bookmarkAddTooltip: 'Bookmark session',
  bookmarkRemoveTooltip: 'Remove bookmark',
  // 名前を変える
  renameHint: 'Press Enter to save. Save empty to clear the name.',
  renameEdit: (title: string) => `Rename “${title}”`,
  renameTooltip: 'Rename session',
  renameInput: 'New session name',
  renameCancel: 'Cancel',
  renameSaving: 'Saving',
  renameFailed: "Couldn't rename the session",
  renameTooLong: (max: number) => `The session name is too long (up to ${max} characters)`,
  // 新しく頼む
  startTitle: 'New request',
  startLoading: 'Loading places',
  startAgent: 'Agent',
  startPlace: 'Place',
  startExisting: 'Existing workspace',
  startNew: 'New worktree',
  startWorkspace: 'Workspace',
  startProject: 'Project',
  startBranch: 'Branch name',
  startBranchPlaceholder: 'Branch name (Orca picks one if empty)',
  startPrompt: 'Request',
  startPromptPlaceholder: (agent: string) => `What should ${agent} do?`,
  startButton: (agent: string) => `Ask ${agent}`,
  startShortcut: 'Cmd+Enter in the request field also asks (Ctrl+Enter off macOS)',
  startBusy: 'Asking',
  startDone: 'Asked. It shows up under “Working”.',
  startFailed: (detail: string) => `Couldn't ask: ${detail}`,
  startNoWorkspace: 'Choose a workspace',
  startNoProject: 'Choose a project',
  startEmptyPrompt: 'The request is empty',
  startUnknownAgent: 'This agent is not supported',
  // 下の帯
  statusText: (n: number) => `Needs reply ${n}`,
  statusNone: 'No sessions need your reply. Click to open the panel',
  statusSome: 'Click to open the panel',
  statusMore: (n: number) => `${n} more`
}

export type Messages = typeof en

const ja: Messages = {
  groupNeeds: '返事が要る',
  groupWorking: '作業中',
  groupBookmarks: 'ブックマーク',
  groupRecent: '待機中',
  groupOld: '待機中（1日より前）',
  groupCount: (label, n) => `${label} ${n} 件`,
  loading: 'セッションを集めています',
  sessionCount: (n) => `${n} 件のセッション`,
  refresh: '取り直す',
  failedTitle: 'うまくいきませんでした',
  failedWorkspaces: (n) => `${n} 件のワークスペースは読めませんでした`,
  emptyTitle: 'セッションはありません',
  emptyDescription: (agents) => `Orca のターミナルで ${agents.join(' か ')} を動かすと、ここに出ます。`,
  untitled: '（題名なし）',
  question: (q) => `「${q}」`,
  blocked: '許可などの確認で止まっています',
  focusFailed: (detail) => `タブへ移れませんでした: ${detail}`,
  bookmarkAdd: (title) => `「${title}」をブックマークする`,
  bookmarkRemove: (title) => `「${title}」のブックマークを外す`,
  bookmarkAddTooltip: 'ブックマークする',
  bookmarkRemoveTooltip: 'ブックマークを外す',
  renameHint: 'Enterで保存、空なら名前を消します',
  renameEdit: (title) => `「${title}」のセッション名を変える`,
  renameTooltip: 'セッション名を変える',
  renameInput: '新しいセッション名',
  renameCancel: 'やめる',
  renameSaving: '保存しています',
  renameFailed: 'セッション名を変えられませんでした',
  renameTooLong: (max) => `セッション名が長すぎます（${max}文字まで）`,
  startTitle: '新しく頼む',
  startLoading: '選べる場所を読み込んでいます',
  startAgent: 'エージェント',
  startPlace: '場所',
  startExisting: '今あるワークスペース',
  startNew: '新しいworktree',
  startWorkspace: 'ワークスペース',
  startProject: 'プロジェクト',
  startBranch: 'ブランチ名',
  startBranchPlaceholder: 'ブランチ名（空ならOrcaが決める）',
  startPrompt: '頼むこと',
  startPromptPlaceholder: (agent) => `${agent}に頼むこと`,
  startButton: (agent) => `${agent}に頼む`,
  startShortcut: '頼むことの欄で⌘+Enterを押しても頼めます（Mac以外はCtrl+Enter）',
  startBusy: '頼んでいます',
  startDone: '頼みました。「作業中」に出ます。',
  startFailed: (detail) => `頼めませんでした: ${detail}`,
  startNoWorkspace: 'ワークスペースを選んでください',
  startNoProject: 'プロジェクトを選んでください',
  startEmptyPrompt: '頼むことが空です',
  startUnknownAgent: 'このエージェントには対応していません',
  statusText: (n) => `返事が要る ${n}`,
  statusNone: '返事が要るセッションはありません。押すと、パネルを開きます',
  statusSome: '押すと、パネルを開きます',
  statusMore: (n) => `ほか${n}件`
}

const dictionaries: Record<Locale, Messages> = { en, ja }

export function messages(locale: Locale): Messages {
  return dictionaries[locale]
}

/** テスト用。言語ごとのキーの一覧 */
export function dictionaryKeys(): Record<Locale, string[]> {
  return { en: Object.keys(en).sort(), ja: Object.keys(ja).sort() }
}
