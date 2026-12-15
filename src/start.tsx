// 一覧の上の「新しく頼む」欄。場所を選んで頼むことを書くと、エージェントを起動して最初の依頼を送る。
// 起動したらタブへは移らず、一覧の「作業中」に出るのを待つ（続けて次を頼めるように）。
import {
  atom,
  Box,
  env,
  Button,
  Collapsible,
  Input,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  set,
  Stack,
  Text,
  Textarea
} from 'orca'
import { messages, resolveLocale, type Messages } from './i18n'
import type { AgentInfo, StartTargets } from './protocol'
import { latestOnly } from './agents/latest-only'

function m(): Messages {
  return messages(resolveLocale(env.locale))
}

type Mode = 'workspace' | 'new'

const targets = atom<StartTargets | null>(null)
const mode = atom<Mode>('startMode', 'workspace', { persist: 'plugin' })
/** 選んだエージェント。null や、もう対応していないものなら、先頭のエージェント */
const agentId = atom<string | null>('startAgent', null, { persist: 'plugin' })
/** 選んだワークスペース。null なら、今フォーカスしているワークスペース */
const workspaceId = atom<string | null>(null)
const projectId = atom<string | null>('startProject', null, { persist: 'plugin' })
/** 下書き。パネルを閉じたり読み込み直したりしても残す */
const branch = atom('startBranch', '', { persist: 'plugin' })
const prompt = atom('startPrompt', '', { persist: 'plugin' })
/**
 * 入力欄の作り直しの番号。入力欄には値を渡し直さない（描画し直すたびに渡すと、
 * 変換中の日本語が上書きされて消える）。頼んだあとに欄を空にするときだけ、番号を変えて作り直す。
 * 欄ごとに分けて、空にしない欄は作り直さない（書いている途中の文字を消さない）
 */
const promptGeneration = atom(0)
const branchGeneration = atom(0)
const starting = atom(false)
const result = atom<{ tone: 'success' | 'danger'; text: string } | null>(null)
const open = atom('startOpen', true, { persist: 'plugin' })

/** 「頼みました」を出しておく時間（ミリ秒）。失敗の知らせは、次に書き始めるか頼むまで残す */
export const SUCCESS_MESSAGE_MS = 5000

/** 知らせを消すタイマー。テストでは差し替えて、待たずに時間を進める */
export type Scheduler = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
const realScheduler: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}
let scheduler: Scheduler = realScheduler
let clearHandle: unknown = null

/** テスト用。渡さなければ本物のタイマーに戻す */
export function replaceScheduler(next?: Scheduler): void {
  scheduler = next ?? realScheduler
}

function showResult(next: { tone: 'success' | 'danger'; text: string } | null): void {
  if (clearHandle !== null) scheduler.clear(clearHandle)
  clearHandle = null
  set(result, next)
  if (next?.tone === 'success') {
    clearHandle = scheduler.set(() => {
      clearHandle = null
      set(result, null)
    }, SUCCESS_MESSAGE_MS)
  }
}

/** 選べる場所を取る。重ねて呼ばれたときに、古い応答で新しい応答を上書きしないよう、いちばん新しい要求の応答だけを使う */
const requestTargets = latestOnly(() => plugin.request('start.targets'))

export async function loadTargets(): Promise<void> {
  try {
    const { latest, value } = await requestTargets()
    if (latest) set(targets, value)
  } catch {
    // 選べる場所が取れなくても、一覧は使えるようにしておく
  }
}

function chosenWorkspace(t: StartTargets): string | null {
  const chosen = read(workspaceId)
  if (chosen && t.workspaces.some((w) => w.id === chosen)) return chosen
  return t.focusedWorkspaceId ?? t.workspaces[0]?.id ?? null
}

function chosenAgent(t: StartTargets): AgentInfo | null {
  const chosen = read(agentId)
  return t.agents.find((a) => a.id === chosen) ?? t.agents[0] ?? null
}

function chosenProject(t: StartTargets): StartTargets['projects'][number] | null {
  const chosen = read(projectId)
  return t.projects.find((p) => p.id === chosen) ?? t.projects[0] ?? null
}

/** 頼むことの欄に書いたとき。テストでは、起動を待つ間の入力を作るのにも使う */
export function editPrompt(v: string): void {
  set(prompt, v)
  // 次を書き始めたら、前の結果の知らせは消す
  if (read(result)) showResult(null)
}

/** ブランチ名の欄に書いたとき。テストでは、起動を待つ間の入力を作るのにも使う */
export function editBranch(v: string): void {
  set(branch, v)
}

/**
 * 頼めたあとに、欄を空にする。起動を待つ間も書けるので、送った時点の値のままの欄だけを空にして作り直す。
 * 待つ間に書き換えた欄は、次の下書きとして残す
 */
function clearIfUnchanged(field: typeof prompt, generation: typeof promptGeneration, sent: string): void {
  if (read(field) !== sent) return
  set(field, '')
  set(generation, read(generation) + 1)
}

async function submit(onStarted: () => void): Promise<void> {
  const t = read(targets)
  const sentPrompt = read(prompt)
  const sentBranch = read(branch)
  const text = sentPrompt.trim()
  if (!t || !text || read(starting)) return
  set(starting, true)
  showResult(null)
  try {
    const agent = chosenAgent(t)
    if (!agent) throw new Error(m().startUnknownAgent)
    if (read(mode) === 'workspace') {
      const id = chosenWorkspace(t)
      if (!id) throw new Error(m().startNoWorkspace)
      await plugin.request('start.run', { mode: 'workspace', agent: agent.id, workspaceId: id, prompt: text })
    } else {
      const project = chosenProject(t)
      if (!project) throw new Error(m().startNoProject)
      // worktree を作って準備するまで時間がかかることがある
      await plugin.request(
        'start.run',
        { mode: 'new', agent: agent.id, projectId: project.id, hostId: project.hostId, name: sentBranch, prompt: text },
        { timeoutMs: 120000 }
      )
      clearIfUnchanged(branch, branchGeneration, sentBranch)
    }
    clearIfUnchanged(prompt, promptGeneration, sentPrompt)
    showResult({ tone: 'success', text: m().startDone })
    onStarted()
  } catch (e) {
    // ワーカーは文ではなくコードで返すので、ここで訳す
    const code = (e as { code?: string } | null)?.code
    const detail =
      code === 'empty_prompt'
        ? m().startEmptyPrompt
        : code === 'unknown_agent'
          ? m().startUnknownAgent
          : e instanceof Error
            ? e.message
            : String(e)
    showResult({ tone: 'danger', text: m().startFailed(detail) })
  } finally {
    set(starting, false)
  }
}

export function StartForm({ onStarted }: { onStarted: () => void }) {
  const t = read(targets)
  const currentMode = read(mode)
  const busy = read(starting)
  const msg = read(result)
  const agent = t ? chosenAgent(t) : null
  const agentLabel = agent?.label ?? ''
  return (
    <Collapsible title={m().startTitle} open={read(open)} onChange={(v) => set(open, v)}>
      {t === null ? (
        <Text muted size="xs">{m().startLoading}</Text>
      ) : (
        <Stack gap="sm">
          {/* 選ぶものが 1 つしかなければ出さない */}
          {t.agents.length > 1 ? (
            <Select
              label={m().startAgent}
              labelHidden
              value={agent?.id}
              options={t.agents.map((a) => ({ value: a.id, label: a.label }))}
              onChange={(v) => set(agentId, v)}
            />
          ) : null}
          <RadioGroup
            label={m().startPlace}
            labelHidden
            orientation="horizontal"
            value={currentMode}
            options={[
              { value: 'workspace', label: m().startExisting },
              { value: 'new', label: m().startNew }
            ]}
            onChange={(v) => set(mode, v as Mode)}
          />
          {currentMode === 'workspace' ? (
            <Select
              label={m().startWorkspace}
              labelHidden
              value={chosenWorkspace(t) ?? undefined}
              options={t.workspaces.slice(0, 500).map((w) => ({ value: w.id, label: w.label }))}
              onChange={(v) => set(workspaceId, v)}
            />
          ) : (
            <Stack gap="xs">
              <Select
                label={m().startProject}
                labelHidden
                value={chosenProject(t)?.id}
                options={t.projects.slice(0, 500).map((p) => ({ value: p.id, label: p.label }))}
                onChange={(v) => set(projectId, v)}
              />
              <Input
                label={m().startBranch}
                labelHidden
                placeholder={m().startBranchPlaceholder}
                key={`branch-${read(branchGeneration)}`}
                defaultValue={read(branch)}
                onChange={editBranch}
              />
            </Stack>
          )}
          <Textarea
            label={m().startPrompt}
            labelHidden
            placeholder={m().startPromptPlaceholder(agentLabel)}
            rows={3}
            key={`prompt-${read(promptGeneration)}`}
            defaultValue={read(prompt)}
            onChange={editPrompt}
            // Cmd+Enter（Mac 以外は Ctrl+Enter）。欄の今の値で、ボタンを押したときと同じように頼む
            onSubmit={(v) => {
              if (v !== read(prompt)) editPrompt(v)
              void submit(onStarted)
            }}
          />
          <Row gap="sm" align="center">
            <Button
              icon="play"
              tone="accent"
              size="sm"
              tooltip={m().startShortcut}
              disabled={busy || !agent || read(prompt).trim() === ''}
              onPress={() => submit(onStarted)}
            >
              {busy ? m().startBusy : m().startButton(agentLabel)}
            </Button>
            {msg ? <Text size="xs" tone={msg.tone}>{msg.text}</Text> : null}
          </Row>
          {/* ボタンと下の一覧の間を、少しだけ空ける */}
          <Box height={4} />
        </Stack>
      )}
    </Collapsible>
  )
}
