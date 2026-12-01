import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readActiveTabSelection, readSessionMessagesFromDb } from './active-tab.mjs'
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

test('cjkWidth and sanitizeAndClampTitle strip wrappers, think blocks, and DSML markup without hard-truncating titles', () => {
  assert.equal(cjkWidth('Fix PR #42'), 5)
  assert.equal(
    sanitizeAndClampTitle('<think>reasoning</think>\nTitle: "Fix OAuth callback redirect."'),
    'Fix OAuth callback redirect'
  )
  assert.equal(
    sanitizeAndClampTitle('調整 ai-tab-rename 重新命名與模型選擇'),
    '調整 ai-tab-rename 重新命名與模型選擇'
  )
  assert.equal(
    sanitizeAndClampTitle('Acme Global Holdings 报税：查账与年度申报'),
    'Acme Global Holdings 报税：查账与年度申报'
  )
  assert.equal(sanitizeAndClampTitle('タイトル：タブ自動命名の実装。'), 'タブ自動命名の実装')
  assert.equal(sanitizeAndClampTitle('<think>unclosed'), null)
  assert.equal(sanitizeAndClampTitle('<｜DSML｜function_calls><｜DSML｜invoke name="read">'), null)
  assert.equal(sanitizeAndClampTitle('< | DSML | calls>'), null)
  assert.equal(sanitizeAndClampTitle('<tool_call>{"name":"read"}</tool_call>'), null)
  assert.equal(sanitizeAndClampTitle('{"title":"foo"}'), null)
})

test('collectConversationPrompts keeps opening turn, last 10 turns with assistant summaries, attachment turns, and full latest reply', () => {
  const entries = []
  for (let i = 1; i <= 12; i += 1) {
    const userText = i === 10 ? '[Image #1]' : `User turn ${i}`
    entries.push({ kind: 'message', role: 'user', text: userText })
    entries.push({
      kind: 'message',
      role: 'assistant',
      text: `Assistant reply ${i} with concrete details for task P-10`
    })
  }
  const res = collectConversationPrompts(entries)
  assert.equal(res.userMessageCount, 12)
  assert.match(res.text, /Opening context \(turn 1 of 12\):\nUser: User turn 1\nAssistant: Assistant reply 1/)
  assert.equal(res.text.includes('User turn 2'), false)
  assert.match(res.text, /1\. User turn 3\n   ↳ Assistant: Assistant reply 3/)
  assert.match(res.text, /8\. \(screenshot\/attachment\)\n   ↳ Assistant: Assistant reply 10/)
  assert.match(res.text, /10\. User turn 12/)
  assert.match(res.text, /Latest assistant reply:\nAssistant reply 12/)
  // Latest assistant reply should not be duplicated under turn 10.
  assert.equal(res.text.includes('10. User turn 12\n   ↳ Assistant:'), false)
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

test('readActiveTabSelection reads exact active chat tab from profile-state.db even when another tab has newer updatedAt or editor split is focused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-active-tab-'))
  const dbPath = join(dir, 'profile-state.db')
  const wt = 'repo-1::/work/app'
  try {
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE profile_state_document_parts (
        domain TEXT,
        part_key TEXT,
        ordinal INTEGER,
        payload TEXT,
        content_hash TEXT
      );
    `)
    const insert = db.prepare(
      "INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash) VALUES (?, ?, 0, ?, '')"
    )
    // Right split has an active markdown editor tab; left split has Tab A active (older updatedAt than Tab B).
    insert.run('workspaceSession', JSON.stringify(['activeGroupIdByWorktree', wt]), JSON.stringify('group-editor'))
    insert.run(
      'workspaceSession',
      JSON.stringify(['tabGroups', wt]),
      JSON.stringify([
        { id: 'group-chat', activeTabId: 'structured-agent-session-tab-A', tabOrder: [] },
        { id: 'group-editor', activeTabId: 'editor-md-1', tabOrder: [] }
      ])
    )
    insert.run(
      'workspaceSession',
      JSON.stringify(['unifiedTabs', wt]),
      JSON.stringify([
        { id: 'structured-agent-session-tab-A', entityId: 'tab-A', contentType: 'agent-session', lastFocusedAt: 5000 },
        { id: 'structured-agent-session-tab-B', entityId: 'tab-B', contentType: 'agent-session', lastFocusedAt: 1000 },
        { id: 'editor-md-1', entityId: '/work/app/README.md', contentType: 'editor', lastFocusedAt: 6000 }
      ])
    )
    db.close()

    const sessions = [
      { orcaSessionId: 'tab-B', kind: 'chat', worktreeId: wt, title: 'Tab B (newer updatedAt)', updatedAt: 999999 },
      { orcaSessionId: 'tab-A', kind: 'chat', worktreeId: wt, title: 'Tab A (actually open)', updatedAt: 100 }
    ]
    const selection = await readActiveTabSelection({ worktreeId: wt, sessions, dbPath })
    assert.equal(selection.activeSessionId, 'tab-A')

    const mock = createMockOrca({ autoRenameNewChats: false })
    const renamed = []
    const controller = createAiTabRenameController(mock.api, {
      pollIntervalMs: 0,
      fetchModels: async () => [],
      readActiveTab: (args) => readActiveTabSelection({ ...args, dbPath }),
      cli: {
        listAgents: async () => sessions,
        readAgent: async () => ({
          entries: [{ kind: 'message', role: 'user', text: 'Work on Tab A' }],
          limited: false
        }),
        renameChat: async (id, name) => {
          renamed.push({ id, name })
          return { name, applied: true }
        }
      },
      generateTitle: async () => 'Tab A New Title'
    })
    await controller.start()
    assert.equal(controller.getSnapshot().activeTab.orcaSessionId, 'tab-A')
    await controller.renameActiveSession()
    assert.deepEqual(renamed, [{ id: 'tab-A', name: 'Tab A New Title' }])
    controller.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readSessionMessagesFromDb recovers full user/assistant history when orca agent read is limited by tool calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-domain-db-'))
  const dbPath = join(dir, 'agent-session-domain.db')
  const sid = 'sess-long-1'
  const epoch = 'epoch-1'
  try {
    const db = new DatabaseSync(dbPath)
    db.exec(`
      CREATE TABLE journal_chat_state (
        session_id TEXT PRIMARY KEY,
        epoch TEXT NOT NULL
      );
      CREATE TABLE journal_items (
        session_id TEXT NOT NULL,
        epoch TEXT NOT NULL,
        item_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0,
        subagent_row INTEGER NOT NULL DEFAULT 0,
        kind TEXT,
        message_role TEXT,
        payload_json TEXT NOT NULL,
        PRIMARY KEY(session_id, epoch, item_id)
      );
    `)
    db.prepare('INSERT INTO journal_chat_state (session_id, epoch) VALUES (?, ?)').run(sid, epoch)
    const insertItem = db.prepare(
      'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, hidden, subagent_row, kind, message_role, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    insertItem.run(
      sid,
      epoch,
      'i1',
      1,
      0,
      0,
      'message',
      'user',
      JSON.stringify({ body: { blocks: [{ type: 'text', text: 'Re-upload report R-42 after review fixes' }] } })
    )
    insertItem.run(
      sid,
      epoch,
      'i2',
      2,
      0,
      0,
      'message',
      'assistant',
      JSON.stringify({
        body: { blocks: [{ type: 'text', text: 'Report R-42 passed all validation checks and is ready to resubmit.' }] }
      })
    )
    // Subagent and hidden rows must be ignored.
    insertItem.run(
      sid,
      epoch,
      'i3',
      3,
      0,
      1,
      'message',
      'assistant',
      JSON.stringify({ body: { blocks: [{ type: 'text', text: 'Internal subagent noise' }] } })
    )
    insertItem.run(
      sid,
      epoch,
      'i4',
      4,
      0,
      0,
      'message',
      'user',
      JSON.stringify({ body: { blocks: [{ type: 'image-ref', uploadId: 'img-1' }] } })
    )
    insertItem.run(
      sid,
      epoch,
      'i5',
      5,
      0,
      0,
      'message',
      'assistant',
      JSON.stringify({ body: { blocks: [{ type: 'text', text: 'Pick tags A and B then click Submit.' }] } })
    )
    db.close()

    const dbEntries = await readSessionMessagesFromDb({ sessionId: sid, dbPath })
    assert.equal(dbEntries.length, 4)
    assert.equal(dbEntries[0].text, 'Re-upload report R-42 after review fixes')
    assert.equal(dbEntries[2].hasAttachment, true)

    let capturedPromptsText = ''
    const mock = createMockOrca({ autoRenameNewChats: false })
    const agents = [
      {
        orcaSessionId: sid,
        kind: 'chat',
        agent: 'antigravity',
        state: 'done',
        worktreeId: 'repo::/work/app',
        workspace: 'main',
        title: 'Pick tags A and B',
        updatedAt: 500
      }
    ]
    const controller = createAiTabRenameController(mock.api, {
      pollIntervalMs: 0,
      fetchModels: async () => [],
      readSessionMessages: (args) => readSessionMessagesFromDb({ ...args, dbPath }),
      cli: {
        listAgents: async () => agents,
        readAgent: async () => ({
          limited: true,
          entries: [
            { kind: 'message', role: 'user', text: '[Image #1]' },
            { kind: 'message', role: 'assistant', text: 'Pick tags A and B then click Submit.' },
            { kind: 'message', role: 'user', text: 'Double check before I click submit' }
          ]
        }),
        renameChat: async (_id, name) => {
          agents[0].title = name
          return { name, applied: true }
        }
      },
      generateTitle: async ({ promptsText }) => {
        capturedPromptsText = promptsText
        return 'Resubmit report R-42'
      }
    })
    await controller.start()
    const res = await controller.renameSessionById(sid, { mode: 'manual' })
    assert.equal(res.ok, true)
    assert.match(capturedPromptsText, /Report R-42 passed all validation checks/)
    assert.match(capturedPromptsText, /Double check before I click submit/)
    assert.equal(capturedPromptsText.includes('Internal subagent noise'), false)
    controller.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
