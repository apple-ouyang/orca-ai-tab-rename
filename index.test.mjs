import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveLocale, t } from './i18n.mjs'
import { orcaBinaryCandidates } from './orca-cli.mjs'
import {
  cjkWidth,
  collectConversationPrompts,
  fetchAvailableModels,
  generateTitleWithOpenAI,
  isLoopbackApiUrl,
  looksLikeRawPromptTitle,
  sanitizeAndClampTitle
} from './title.mjs'
import { createAiTabRenameController } from './index.mjs'

test('resolveLocale maps Orca BCP-47 locales and respects explicit overrides', () => {
  assert.equal(resolveLocale('auto', 'en-US'), 'en')
  assert.equal(resolveLocale('auto', 'zh-CN'), 'zh-CN')
  assert.equal(resolveLocale('auto', 'zh-Hant-TW'), 'zh-TW')
  assert.equal(resolveLocale('auto', 'ja-JP'), 'ja')
  assert.equal(resolveLocale('auto', 'ko-KR'), 'ko')
  assert.equal(resolveLocale('auto', 'de-DE'), 'en')
  assert.equal(resolveLocale('ja', 'en-US'), 'ja')
  assert.equal(t('ja', 'statusBarBusy', { count: 2 }), 'AI 命名中(2)')
})

test('orcaBinaryCandidates resolves platform-appropriate CLI names', () => {
  const linux = orcaBinaryCandidates({}, '/home/dev', 'linux')
  assert.ok(linux.every((p) => !p.endsWith('/orca')))
  assert.ok(linux.some((p) => p.endsWith('orca-ide')))

  const win = orcaBinaryCandidates({ LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'C:\\Users\\dev', 'win32')
  assert.ok(win.some((p) => p.endsWith('orca.exe')))

  const mac = orcaBinaryCandidates({}, '/Users/dev', 'darwin')
  assert.ok(mac.includes('/Applications/Orca.app/Contents/Resources/bin/orca'))
})

test('isLoopbackApiUrl distinguishes local servers from remote endpoints', () => {
  assert.equal(isLoopbackApiUrl('http://127.0.0.1:11434/v1'), true)
  assert.equal(isLoopbackApiUrl('http://localhost:1234/v1'), true)
  assert.equal(isLoopbackApiUrl('https://api.openai.com/v1'), false)
  assert.equal(isLoopbackApiUrl('https://openrouter.ai/api/v1'), false)
})

test('cjkWidth and sanitizeAndClampTitle strip wrappers, think blocks, DSML tool markup, and dangling particles', () => {
  assert.equal(cjkWidth('Fix PR #42'), 5)
  assert.equal(
    sanitizeAndClampTitle('<think>reasoning</think>\nTitle: "Fix OAuth callback redirect."', 14),
    'Fix OAuth callback redirect'
  )
  assert.equal(
    sanitizeAndClampTitle('調整 ai-tab-rename 重新命名與模型選擇', 14),
    '調整 ai-tab-rename 重新命名'
  )
  assert.equal(sanitizeAndClampTitle('タイトル：タブ自動命名の実装。', 14), 'タブ自動命名の実装')
  assert.equal(sanitizeAndClampTitle('<think>unclosed', 14), null)
  assert.equal(sanitizeAndClampTitle('<｜DSML｜function_calls><｜DSML｜invoke name="read">', 14), null)
  assert.equal(sanitizeAndClampTitle('< | DSML | calls>', 14), null)
  assert.equal(sanitizeAndClampTitle('<tool_call>{"name":"read"}</tool_call>', 14), null)
  assert.equal(sanitizeAndClampTitle('{"title":"foo"}', 14), null)
})

test('collectConversationPrompts includes last 10 user messages and latest assistant reply', () => {
  const entries = []
  for (let i = 1; i <= 12; i += 1) {
    entries.push({ kind: 'message', role: 'user', text: `User turn ${i}` })
    entries.push({ kind: 'message', role: 'assistant', text: `Assistant reply ${i}` })
  }
  const res = collectConversationPrompts(entries)
  assert.equal(res.userMessageCount, 12)
  assert.equal(res.text.includes('User turn 1\n'), false)
  assert.equal(res.text.includes('User turn 2\n'), false)
  assert.match(res.text, /1\. User turn 3/)
  assert.match(res.text, /10\. User turn 12/)
  assert.equal(res.text.includes('Assistant reply 11'), false)
  assert.match(res.text, /Latest assistant reply:\nAssistant reply 12/)
})

test('looksLikeRawPromptTitle detects raw truncations while protecting manual titles', () => {
  assert.equal(looksLikeRawPromptTitle('', 'anything'), true)
  assert.equal(looksLikeRawPromptTitle('New chat', 'hello'), true)
  assert.equal(
    looksLikeRawPromptTitle(
      'Investigate flaky websocket reconnect on resume…',
      '[Image #1] Investigate flaky websocket reconnect on resume after sleep'
    ),
    true
  )
  assert.equal(looksLikeRawPromptTitle('Auth refactor', 'Let us review the login endpoint'), false)
})

test('fetchAvailableModels fetches /models with Bearer auth and sorts routing groups first', async () => {
  let seenAuth = null
  const models = await fetchAvailableModels({
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/models')
      seenAuth = init.headers.Authorization
      return {
        ok: true,
        json: async () => ({
          data: [
            { id: 'gpt-4o-mini' },
            { id: 'auto/fast', display_name: 'Fast Route' }
          ]
        })
      }
    }
  })
  assert.equal(seenAuth, 'Bearer sk-test')
  assert.deepEqual(
    models.map((m) => m.id),
    ['auto/fast', 'gpt-4o-mini']
  )
})

test('generateTitleWithOpenAI retries once when model emits DSML tool-call markup', async () => {
  let calls = 0
  let capturedBody = null
  const title = await generateTitleWithOpenAI({
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    model: 'gpt-4o-mini',
    promptsText: 'Refactor websocket reconnect timer',
    fetchImpl: async (_url, init) => {
      calls += 1
      capturedBody = JSON.parse(init.body)
      if (calls === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [{ finish_reason: 'stop', message: { content: '<｜DSML｜function_calls>' } }]
          })
        }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: 'Refactor websocket reconnect' } }]
        })
      }
    }
  })
  assert.equal(calls, 2)
  assert.equal(capturedBody.model, 'gpt-4o-mini')
  assert.equal(capturedBody.max_tokens, 1024)
  assert.equal('reasoning_effort' in capturedBody, false)
  assert.equal(title, 'Refactor websocket reconnect')
})

function createMockOrca(initialSettings = {}, initialSecrets = {}) {
  const storage = new Map()
  const secrets = new Map(Object.entries(initialSecrets))
  const settings = {
    uiLanguage: 'auto',
    autoRenameNewChats: true,
    apiBaseUrl: 'http://127.0.0.1:11434/v1',
    model: 'llama3.2',
    ...initialSettings
  }
  const notifications = []
  const statusUpdates = []
  const panelHandlers = new Map()
  const commands = new Map()

  return {
    storage,
    secrets,
    settings,
    notifications,
    statusUpdates,
    panelHandlers,
    commands,
    api: {
      host: {
        has: () => true,
        call: async (method, params) => {
          if (method === 'settings.get') return { settings: { ...settings } }
          if (method === 'settings.set') {
            settings[params.key] = params.value
            return { ok: true }
          }
          if (method === 'storage.get') return { value: storage.get(params.key) ?? null }
          if (method === 'storage.set') {
            storage.set(params.key, params.value)
            return { ok: true }
          }
          if (method === 'secrets.get') return { value: secrets.get(params.key) ?? null }
          if (method === 'secrets.set') {
            secrets.set(params.key, params.value)
            return { ok: true }
          }
          if (method === 'secrets.delete') {
            secrets.delete(params.key)
            return { ok: true }
          }
          if (method === 'workspace.readContext') {
            return { workspaceId: 'identity:wt2:local:ws-1', displayName: 'main', branch: 'main', terminals: [] }
          }
          if (method === 'agents.list') {
            return { agents: [] }
          }
          if (method === 'notifications.show') {
            notifications.push(params)
            return { delivered: true }
          }
          if (method === 'statusBar.update') {
            statusUpdates.push(params)
            return { ok: true }
          }
          return null
        }
      },
      commands: { register: (id, fn) => commands.set(id, fn) },
      panels: { handle: (name, fn) => panelHandlers.set(name, fn), post: () => {} },
      events: { on: () => {} }
    }
  }
}

test('controller stores API key in encrypted secrets, renames with selected model, and undoes cleanly', async () => {
  const mock = createMockOrca({
    autoRenameNewChats: false,
    apiBaseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini'
  })
  const renamedCalls = []
  let usedKey = null
  const agents = [
    {
      orcaSessionId: 'sess-1',
      kind: 'chat',
      agent: 'codex',
      state: 'done',
      worktreeId: 'repo::/work/app',
      workspace: 'main',
      repo: 'app',
      title: 'Old title',
      updatedAt: 200
    }
  ]

  const controller = createAiTabRenameController(mock.api, {
    initialLocale: 'en-US',
    pollIntervalMs: 0,
    fetchModels: async () => [{ id: 'gpt-4o-mini', label: 'gpt-4o-mini' }],
    cli: {
      listAgents: async () => agents,
      readAgent: async () => ({
        entries: [{ kind: 'message', role: 'user', text: 'Fix login redirect loop' }],
        limited: false
      }),
      renameChat: async (id, name) => {
        renamedCalls.push({ id, name })
        agents[0].title = name
        return { name, applied: true }
      }
    },
    generateTitle: async ({ apiKey }) => {
      usedKey = apiKey
      return 'Fix login redirect loop'
    }
  })

  await controller.start()
  assert.equal(controller.getSnapshot().apiNeedsKey, true)

  await controller.setApiConfig({ apiKey: 'sk-secret-123' })
  assert.equal(mock.secrets.get('apiKey'), 'sk-secret-123')
  assert.equal(controller.getSnapshot().hasApiKey, true)
  assert.equal(controller.getSnapshot().apiNeedsKey, false)

  const res = await controller.renameSessionById('sess-1', { mode: 'manual' })
  assert.equal(res.ok, true)
  assert.equal(usedKey, 'sk-secret-123')
  assert.equal(agents[0].title, 'Fix login redirect loop')

  const undo = await controller.undoRename()
  assert.equal(undo.ok, true)
  assert.equal(undo.restoredTitle, 'Old title')
  assert.equal(agents[0].title, 'Old title')
  controller.dispose()
})

test('first-message auto-title runs only on single-turn raw chats and skips multi-turn or raced chats', async () => {
  const mock = createMockOrca({ autoRenameNewChats: true })
  const renamedCalls = []
  const agents = [
    {
      orcaSessionId: 'sess-multi',
      kind: 'chat',
      agent: 'claude',
      state: 'done',
      worktreeId: 'repo::/work/app',
      workspace: 'main',
      title: 'Long truncated first prompt from multi-turn chat…',
      updatedAt: 100
    },
    {
      orcaSessionId: 'sess-race',
      kind: 'chat',
      agent: 'claude',
      state: 'working',
      worktreeId: 'repo::/work/app',
      workspace: 'main',
      title: 'Long truncated first prompt from single-turn chat…',
      updatedAt: 200
    }
  ]

  const controller = createAiTabRenameController(mock.api, {
    initialLocale: 'en-US',
    pollIntervalMs: 0,
    fetchModels: async () => [],
    cli: {
      listAgents: async () => agents.map((a) => ({ ...a })),
      readAgent: async (id) => ({
        limited: false,
        entries:
          id === 'sess-multi'
            ? [
                { kind: 'message', role: 'user', text: 'Long truncated first prompt from multi-turn chat' },
                { kind: 'message', role: 'user', text: 'Follow-up turn' }
              ]
            : [{ kind: 'message', role: 'user', text: 'Long truncated first prompt from single-turn chat' }]
      }),
      renameChat: async (id, name) => {
        renamedCalls.push({ id, name })
        return { name, applied: true }
      }
    },
    generateTitle: async () => {
      agents[1].title = 'Manually renamed during generation'
      return 'Generated title'
    }
  })

  await controller.start()
  assert.deepEqual(renamedCalls, [])
  controller.dispose()
})
