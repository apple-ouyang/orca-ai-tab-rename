import { readActiveTabSelection, readSessionMessagesFromDb } from './active-tab.mjs'
import { resolveLocale, t } from './i18n.mjs'
import { createOrcaCliClient } from './orca-cli.mjs'
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_MAX_CJK_WIDTH,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_SECONDS,
  cjkWidth,
  collectConversationPrompts,
  fetchAvailableModels,
  generateTitleWithOpenAI,
  isLoopbackApiUrl,
  looksLikeRawPromptTitle
} from './title.mjs'

export const STATUS_BAR_ITEM_ID = 'ai-tab-rename-status'
export const STORAGE_STATE_KEY = 'aiTabRenameStateV1'
export const SECRET_API_KEY = 'apiKey'
const MAX_AUTO_NAMED_IDS = 500
const MAX_RECENT_RENAMES = 20
const EVENT_DEBOUNCE_MS = 600
const AUTO_POLL_INTERVAL_MS = 20_000
const MODELS_CACHE_TTL_MS = 60_000

function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(value)))
}

function normalizeString(value, fallback) {
  if (typeof value !== 'string') {
    return fallback
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : fallback
}

function isLikelyTruncatedOrRawHeuristic(title) {
  const text = typeof title === 'string' ? title.trim() : ''
  if (!text) {
    return true
  }
  if (/(?:\u2026|\.{3})$/u.test(text)) {
    return true
  }
  if (/^\/[a-z0-9_-]+\s+/iu.test(text)) {
    return true
  }
  if (cjkWidth(text) > 16) {
    return true
  }
  return false
}

function sortSessions(sessions, activeSessionIds, activeTabSessionId = null, lastFocusedBySessionId = null) {
  return [...sessions].sort((a, b) => {
    const aSelected = activeTabSessionId && a.orcaSessionId === activeTabSessionId ? 1 : 0
    const bSelected = activeTabSessionId && b.orcaSessionId === activeTabSessionId ? 1 : 0
    if (aSelected !== bSelected) {
      return bSelected - aSelected
    }
    const aFocused = a.orcaSessionId && activeSessionIds.has(a.orcaSessionId) ? 1 : 0
    const bFocused = b.orcaSessionId && activeSessionIds.has(b.orcaSessionId) ? 1 : 0
    if (aFocused !== bFocused) {
      return bFocused - aFocused
    }
    if (aFocused && bFocused && lastFocusedBySessionId) {
      const aFocusTs = lastFocusedBySessionId.get(a.orcaSessionId) ?? 0
      const bFocusTs = lastFocusedBySessionId.get(b.orcaSessionId) ?? 0
      if (aFocusTs !== bFocusTs) {
        return bFocusTs - aFocusTs
      }
    }
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
}

export function createAiTabRenameController(orca, options = {}) {
  const cli = options.cli ?? createOrcaCliClient(options.cliOptions)
  const generateTitleFn = options.generateTitle ?? generateTitleWithOpenAI
  const fetchModelsFn = options.fetchModels ?? fetchAvailableModels
  const readActiveTabFn = options.readActiveTab ?? readActiveTabSelection
  const readSessionMessagesFn = options.readSessionMessages ?? readSessionMessagesFromDb
  const setIntervalFn = options.setInterval ?? setInterval
  const clearIntervalFn = options.clearInterval ?? clearInterval
  const setTimeoutFn = options.setTimeout ?? setTimeout
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout
  const nowFn = options.now ?? Date.now
  const debounceMs = options.debounceMs ?? EVENT_DEBOUNCE_MS
  const pollIntervalMs = options.pollIntervalMs ?? AUTO_POLL_INTERVAL_MS

  let hostLocale = options.initialLocale ?? process.env.LANG ?? 'en'
  let config = {
    uiLanguage: 'auto',
    autoRenameNewChats: true,
    apiBaseUrl: DEFAULT_API_BASE_URL,
    model: DEFAULT_MODEL,
    maxCjkWidth: DEFAULT_MAX_CJK_WIDTH,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS
  }
  let persisted = {
    autoNamedIds: [],
    recentRenames: []
  }
  let hasApiKey = false
  let sessions = []
  let activeSessionIds = new Set()
  let activeTabSessionId = null
  let lastFocusedBySessionId = new Map()
  let focusedWorkspaceId = null
  let focusedWorkspaceName = null
  let availableModels = []
  let modelsFetchedAt = 0
  let modelsCacheKey = null
  let refreshedAt = null
  let lastError = null
  let disposed = false
  let debounceTimer = null
  let pollTimer = null
  let batchRunning = false
  const inFlightIds = new Set()

  function currentLocale() {
    return resolveLocale(config.uiLanguage, hostLocale)
  }

  function msg(key, vars) {
    return t(currentLocale(), key, vars)
  }

  async function loadConfig() {
    let settings = {}
    try {
      const response = await orca.host.call('settings.get')
      if (response && typeof response.settings === 'object' && response.settings !== null) {
        settings = response.settings
      }
    } catch {
      // Fall back to defaults when settings are unavailable.
    }
    config = {
      uiLanguage: normalizeString(settings.uiLanguage, 'auto'),
      autoRenameNewChats:
        typeof settings.autoRenameNewChats === 'boolean' ? settings.autoRenameNewChats : true,
      apiBaseUrl: normalizeString(settings.apiBaseUrl, DEFAULT_API_BASE_URL),
      model: normalizeString(settings.model, DEFAULT_MODEL),
      maxCjkWidth: clampInt(settings.maxCjkWidth, DEFAULT_MAX_CJK_WIDTH, 6, 32),
      timeoutSeconds: clampInt(settings.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 5, 120)
    }
    return config
  }

  async function readApiKey() {
    if (typeof orca.host?.has === 'function' && !orca.host.has('secrets.get')) {
      hasApiKey = false
      return ''
    }
    try {
      const res = await orca.host.call('secrets.get', { key: SECRET_API_KEY })
      const val = typeof res?.value === 'string' ? res.value.trim() : ''
      hasApiKey = val.length > 0
      return val
    } catch {
      hasApiKey = false
      return ''
    }
  }

  async function loadAvailableModels({ force = false } = {}) {
    const apiKey = await readApiKey()
    const key = `${config.apiBaseUrl}|${hasApiKey ? '1' : '0'}`
    const now = nowFn()
    if (
      !force &&
      modelsCacheKey === key &&
      availableModels.length > 0 &&
      now - modelsFetchedAt < MODELS_CACHE_TTL_MS
    ) {
      return availableModels
    }
    if (!isLoopbackApiUrl(config.apiBaseUrl) && !apiKey) {
      availableModels = []
      modelsCacheKey = key
      modelsFetchedAt = now
      return availableModels
    }
    const fetched = await fetchModelsFn({ apiBaseUrl: config.apiBaseUrl, apiKey }).catch(() => [])
    if (Array.isArray(fetched) && fetched.length > 0) {
      availableModels = fetched
      modelsFetchedAt = now
      modelsCacheKey = key
    } else if (force) {
      availableModels = []
      modelsFetchedAt = now
      modelsCacheKey = key
    }
    return availableModels
  }

  function effectiveModelList() {
    const list = availableModels.slice()
    if (config.model && !list.some((item) => item.id === config.model)) {
      list.unshift({ id: config.model, label: config.model })
    }
    return list
  }

  async function loadPersisted() {
    try {
      const res = await orca.host.call('storage.get', { key: STORAGE_STATE_KEY })
      const val = res?.value
      if (val && typeof val === 'object') {
        persisted = {
          autoNamedIds: Array.isArray(val.autoNamedIds)
            ? val.autoNamedIds.filter((id) => typeof id === 'string').slice(-MAX_AUTO_NAMED_IDS)
            : [],
          recentRenames: Array.isArray(val.recentRenames)
            ? val.recentRenames.slice(0, MAX_RECENT_RENAMES).map((rec, idx) => ({
                id: rec?.id || `legacy-${idx}-${rec?.at ?? 0}`,
                undone: Boolean(rec?.undone),
                ...rec
              }))
            : []
        }
      }
    } catch {
      // Ignore storage read failures on first boot.
    }
    return persisted
  }

  async function savePersisted() {
    try {
      await orca.host.call('storage.set', {
        key: STORAGE_STATE_KEY,
        value: {
          autoNamedIds: persisted.autoNamedIds.slice(-MAX_AUTO_NAMED_IDS),
          recentRenames: persisted.recentRenames.slice(0, MAX_RECENT_RENAMES)
        }
      })
    } catch {
      // Best-effort persistence.
    }
  }

  function rememberAutoNamed(sessionId) {
    if (!sessionId) {
      return
    }
    const existing = persisted.autoNamedIds.filter((id) => id !== sessionId)
    existing.push(sessionId)
    persisted.autoNamedIds = existing.slice(-MAX_AUTO_NAMED_IDS)
  }

  function recordRename(entry) {
    const id = `r-${nowFn()}-${Math.random().toString(36).slice(2, 8)}`
    persisted.recentRenames = [{ id, undone: false, ...entry }, ...persisted.recentRenames].slice(
      0,
      MAX_RECENT_RENAMES
    )
  }

  async function notify(title, body) {
    if (typeof orca.host?.has === 'function' && !orca.host.has('notifications.show')) {
      return
    }
    await orca.host.call('notifications.show', { title, body }).catch(() => {})
  }

  async function syncStatusBar(override = null) {
    if (typeof orca.host?.has === 'function' && !orca.host.has('statusBar.update')) {
      return
    }
    if (override) {
      await orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ITEM_ID,
          icon: 'edit',
          ...override
        })
        .catch(() => {})
      return
    }
    const busyCount = inFlightIds.size
    if (busyCount > 0) {
      await orca.host
        .call('statusBar.update', {
          id: STATUS_BAR_ITEM_ID,
          text: msg('statusBarBusy', { count: busyCount }),
          icon: 'edit',
          tone: 'accent',
          tooltip: msg('statusBarBusyTooltip', { model: config.model })
        })
        .catch(() => {})
      return
    }
    await orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: msg('statusBarTitle'),
        icon: 'edit',
        tone: 'neutral',
        tooltip: msg('statusBarTooltip', {
          model: config.model,
          auto: config.autoRenameNewChats ? msg('on') : msg('off')
        })
      })
      .catch(() => {})
  }

  function buildSnapshot() {
    const autoSet = new Set(persisted.autoNamedIds)
    const undoBySession = new Map()
    for (const rec of persisted.recentRenames) {
      if (rec && !rec.undone && rec.sessionId && rec.oldTitle && !undoBySession.has(rec.sessionId)) {
        undoBySession.set(rec.sessionId, rec)
      }
    }
    const enriched = sortSessions(
      sessions,
      activeSessionIds,
      activeTabSessionId,
      lastFocusedBySessionId
    ).map((item) => {
      const undoRec = item.orcaSessionId ? undoBySession.get(item.orcaSessionId) ?? null : null
      return {
        orcaSessionId: item.orcaSessionId ?? null,
        kind: item.kind ?? 'chat',
        agent: item.agent ?? 'unknown',
        state: item.state ?? 'done',
        worktreeId: item.worktreeId ?? null,
        workspace: item.workspace ?? '',
        repo: item.repo ?? '',
        paneKey: item.paneKey ?? null,
        title: item.title ?? '',
        updatedAt: item.updatedAt ?? 0,
        inFocusedWorkspace: Boolean(item.orcaSessionId && activeSessionIds.has(item.orcaSessionId)),
        isActiveTab: Boolean(activeTabSessionId && item.orcaSessionId === activeTabSessionId),
        renaming: Boolean(item.orcaSessionId && inFlightIds.has(item.orcaSessionId)),
        autoProcessed: Boolean(item.orcaSessionId && autoSet.has(item.orcaSessionId)),
        looksRaw: isLikelyTruncatedOrRawHeuristic(item.title),
        undoable: Boolean(undoRec && item.title === undoRec.newTitle),
        undoRecordId: undoRec?.id ?? null,
        undoOldTitle: undoRec?.oldTitle ?? null
      }
    })
    const activeTab =
      enriched.find((item) => item.isActiveTab) ??
      enriched.find((item) => item.inFocusedWorkspace) ??
      enriched[0] ??
      null
    const latestUndoable =
      persisted.recentRenames.find((rec) => rec && !rec.undone && Boolean(rec.oldTitle)) ?? null
    const isLoopback = isLoopbackApiUrl(config.apiBaseUrl)
    return {
      locale: currentLocale(),
      focusedWorkspaceId,
      focusedWorkspaceName,
      activeTab,
      latestUndoable,
      config: { ...config },
      hasApiKey,
      apiNeedsKey: !isLoopback && !hasApiKey,
      availableModels: effectiveModelList(),
      sessions: enriched,
      renamingIds: [...inFlightIds],
      batchRunning,
      recentRenames: persisted.recentRenames.slice(0, MAX_RECENT_RENAMES),
      lastError,
      refreshedAt
    }
  }

  function broadcastSnapshot() {
    try {
      orca.panels?.post('state.updated', buildSnapshot())
    } catch {
      // Ignore panel broadcast errors when no panel is open.
    }
  }

  function updateHostLocale(nextLocale) {
    if (typeof nextLocale === 'string' && nextLocale.trim()) {
      hostLocale = nextLocale.trim()
    }
  }

  async function refreshState({ refreshModels = false, locale = null } = {}) {
    updateHostLocale(locale)
    await loadConfig()
    await readApiKey()
    try {
      const ctx = await orca.host.call('workspace.readContext').catch(() => null)
      focusedWorkspaceId = ctx?.workspaceId ?? null
      focusedWorkspaceName = ctx?.displayName || ctx?.branch || null
    } catch {
      focusedWorkspaceId = null
      focusedWorkspaceName = null
    }

    try {
      const worktreeSelector = focusedWorkspaceId || 'active'
      const [allList, activeList, hostAgentsRes] = await Promise.all([
        cli.listAgents(),
        cli.listAgents({ worktree: worktreeSelector }).catch(() => []),
        orca.host.call('agents.list').catch(() => null)
      ])
      sessions = allList.filter((item) => item && typeof item.orcaSessionId === 'string')
      const activeIds = new Set(
        (Array.isArray(activeList) ? activeList : [])
          .filter((item) => item && typeof item.orcaSessionId === 'string')
          .map((item) => item.orcaSessionId)
      )
      const hostAgents = Array.isArray(hostAgentsRes?.agents) ? hostAgentsRes.agents : []
      for (const agent of hostAgents) {
        if (typeof agent?.sessionId === 'string' && agent.sessionId) {
          activeIds.add(agent.sessionId)
        }
      }
      if (activeIds.size === 0 && focusedWorkspaceId) {
        for (const item of sessions) {
          if (item.worktreeId === focusedWorkspaceId) {
            activeIds.add(item.orcaSessionId)
          }
        }
      }
      activeSessionIds = activeIds
      const focusedSessions = sessions.filter((item) => activeIds.has(item.orcaSessionId))
      const resolvedWorktreeKey = focusedSessions[0]?.worktreeId ?? focusedWorkspaceId
      const tabSelection = await readActiveTabFn({
        worktreeId: resolvedWorktreeKey,
        sessions: focusedSessions
      }).catch(() => ({ activeSessionId: null, lastFocusedBySessionId: new Map() }))
      activeTabSessionId = tabSelection?.activeSessionId ?? null
      lastFocusedBySessionId =
        tabSelection?.lastFocusedBySessionId instanceof Map
          ? tabSelection.lastFocusedBySessionId
          : new Map()
      if (!focusedWorkspaceName && Array.isArray(activeList) && activeList[0]) {
        focusedWorkspaceName =
          [activeList[0].repo, activeList[0].workspace].filter(Boolean).join('/') || null
      }
      lastError = null
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }

    if (refreshModels || (availableModels.length === 0 && modelsFetchedAt === 0)) {
      await loadAvailableModels({ force: refreshModels })
    }

    refreshedAt = nowFn()
    await syncStatusBar()
    broadcastSnapshot()
    return buildSnapshot()
  }

  async function resolveTerminalHandleForAgent(agentRow) {
    if (!agentRow?.worktreeId) {
      return null
    }
    const terminals = await cli
      .listTerminals({ worktree: `id:${agentRow.worktreeId}` })
      .catch(() => [])
    if (!Array.isArray(terminals) || terminals.length === 0) {
      return null
    }
    const byPane = agentRow.paneKey
      ? terminals.find((term) => term.paneKey === agentRow.paneKey || term.id === agentRow.paneKey)
      : null
    if (byPane?.handle || byPane?.terminal) {
      return byPane.handle ?? byPane.terminal
    }
    const byTitle = agentRow.title ? terminals.find((term) => term.title === agentRow.title) : null
    return byTitle?.handle ?? byTitle?.terminal ?? null
  }

  async function applyTitleRename(session, newTitle) {
    if (session.kind === 'chat') {
      await cli.renameChat(session.orcaSessionId, newTitle)
      return true
    }
    const handle = await resolveTerminalHandleForAgent(session)
    if (!handle) {
      throw new Error('Could not resolve terminal handle for this terminal agent tab.')
    }
    await cli.renameTerminal(handle, newTitle)
    return true
  }

  async function renameSessionById(
    sessionId,
    { mode = 'manual', silent = false, modelOverride = null } = {}
  ) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new Error('Missing sessionId.')
    }
    if (inFlightIds.has(sessionId)) {
      return { ok: false, skipped: true, reason: 'already-in-flight' }
    }

    await loadConfig()
    const apiKey = await readApiKey()
    if (!isLoopbackApiUrl(config.apiBaseUrl) && !apiKey) {
      if (mode === 'auto') {
        return { ok: false, skipped: true, reason: 'missing-api-key' }
      }
      throw new Error(msg('errNeedApiKey'))
    }

    let target = sessions.find((s) => s.orcaSessionId === sessionId)
    if (!target) {
      await refreshState()
      target = sessions.find((s) => s.orcaSessionId === sessionId)
    }
    if (!target) {
      throw new Error(msg('errSessionClosed', { id: sessionId }))
    }

    const initialTitle = target.title ?? ''
    const chosenModel = normalizeString(modelOverride, config.model)
    inFlightIds.add(sessionId)
    await syncStatusBar()
    broadcastSnapshot()

    try {
      const readLimit = mode === 'auto' ? 20 : 100
      const conversation = await cli.readAgent(sessionId, readLimit)
      let entries = conversation.entries
      let limited = Boolean(conversation.limited)

      if (mode === 'manual' && limited) {
        const dbEntries = await readSessionMessagesFn({ sessionId }).catch(() => null)
        if (Array.isArray(dbEntries) && dbEntries.length > 0) {
          const cliMessages = (Array.isArray(entries) ? entries : []).filter(
            (e) => e && e.kind === 'message' && (e.role === 'user' || e.role === 'assistant')
          )
          if (dbEntries.length >= cliMessages.length) {
            const merged = dbEntries.slice()
            const lastCli = cliMessages[cliMessages.length - 1]
            const lastDb = merged[merged.length - 1]
            if (
              lastCli &&
              typeof lastCli.text === 'string' &&
              lastCli.text.trim() &&
              (!lastDb || lastDb.role !== lastCli.role || lastDb.text.trim() !== lastCli.text.trim())
            ) {
              merged.push(lastCli)
            }
            entries = merged
            limited = false
          }
        }
      }

      const collected = collectConversationPrompts(entries, {
        limited,
        currentTitle: initialTitle
      })
      if (!collected.text) {
        if (mode === 'auto') {
          return { ok: false, skipped: true, reason: 'no-messages' }
        }
        throw new Error(msg('errNoMessages'))
      }

      if (mode === 'auto') {
        const isFirstTurnOnly = collected.userMessageCount === 1 && !conversation.limited
        if (!isFirstTurnOnly || !looksLikeRawPromptTitle(initialTitle, collected.firstUserPrompt)) {
          rememberAutoNamed(sessionId)
          await savePersisted()
          return {
            ok: false,
            skipped: true,
            reason: isFirstTurnOnly ? 'title-already-customized' : 'not-first-turn'
          }
        }
      }

      const newTitle = await generateTitleFn({
        apiBaseUrl: config.apiBaseUrl,
        model: chosenModel,
        apiKey,
        promptsText: collected.text,
        maxCjkWidth: config.maxCjkWidth,
        timeoutMs: config.timeoutSeconds * 1000
      })

      if (mode === 'auto') {
        const latestAgents = await cli.listAgents().catch(() => null)
        const latestRow = Array.isArray(latestAgents)
          ? latestAgents.find((row) => row?.orcaSessionId === sessionId)
          : null
        if (latestRow && (latestRow.title ?? '') !== initialTitle) {
          rememberAutoNamed(sessionId)
          await savePersisted()
          return { ok: false, skipped: true, reason: 'changed-during-generation' }
        }
      }

      if (newTitle === initialTitle.trim()) {
        if (mode === 'auto') {
          rememberAutoNamed(sessionId)
          await savePersisted()
        }
        return { ok: true, unchanged: true, oldTitle: initialTitle, newTitle, model: chosenModel }
      }

      await applyTitleRename(target, newTitle)
      rememberAutoNamed(sessionId)
      recordRename({
        sessionId,
        oldTitle: initialTitle,
        newTitle,
        mode,
        model: chosenModel,
        agent: target.agent ?? 'unknown',
        workspace: target.workspace ?? '',
        at: nowFn()
      })
      await savePersisted()

      sessions = sessions.map((row) =>
        row.orcaSessionId === sessionId ? { ...row, title: newTitle } : row
      )
      lastError = null

      if (!silent) {
        await notify(
          msg('notifyRenamedTitle'),
          `${initialTitle || msg('untitled')} → ${newTitle}`
        )
      }
      return { ok: true, oldTitle: initialTitle, newTitle, model: chosenModel, sessionId }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      lastError = message
      if (!silent && mode === 'manual') {
        await notify(msg('notifyRenameFailedTitle'), message)
      }
      throw error
    } finally {
      inFlightIds.delete(sessionId)
      await syncStatusBar()
      broadcastSnapshot()
    }
  }

  async function undoRename({ renameId = null, sessionId = null, silent = false } = {}) {
    let record = null
    if (renameId) {
      record = persisted.recentRenames.find((rec) => rec && rec.id === renameId && !rec.undone)
    } else if (sessionId) {
      record = persisted.recentRenames.find(
        (rec) => rec && rec.sessionId === sessionId && !rec.undone
      )
    } else {
      record = persisted.recentRenames.find((rec) => rec && !rec.undone)
    }

    if (!record) {
      throw new Error(msg('errNoUndoRecord'))
    }
    if (!record.oldTitle || !record.oldTitle.trim()) {
      throw new Error(msg('errEmptyOldTitle'))
    }
    if (inFlightIds.has(record.sessionId)) {
      return { ok: false, skipped: true, reason: 'already-in-flight' }
    }

    let target = sessions.find((s) => s.orcaSessionId === record.sessionId)
    if (!target) {
      await refreshState()
      target = sessions.find((s) => s.orcaSessionId === record.sessionId)
    }
    if (!target) {
      throw new Error(msg('errSessionClosed', { id: record.sessionId }))
    }

    inFlightIds.add(record.sessionId)
    await syncStatusBar()
    broadcastSnapshot()
    try {
      await applyTitleRename(target, record.oldTitle)
      persisted.recentRenames = persisted.recentRenames.map((rec) =>
        rec === record || (record.id && rec?.id === record.id)
          ? { ...rec, undone: true, undoneAt: nowFn() }
          : rec
      )
      await savePersisted()
      sessions = sessions.map((row) =>
        row.orcaSessionId === record.sessionId ? { ...row, title: record.oldTitle } : row
      )
      lastError = null
      if (!silent) {
        await notify(msg('notifyUndoTitle'), `${record.newTitle} → ${record.oldTitle}`)
      }
      return {
        ok: true,
        sessionId: record.sessionId,
        restoredTitle: record.oldTitle,
        revertedTitle: record.newTitle
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      lastError = message
      if (!silent) {
        await notify(msg('notifyUndoFailedTitle'), message)
      }
      throw error
    } finally {
      inFlightIds.delete(record.sessionId)
      await syncStatusBar()
      broadcastSnapshot()
    }
  }

  async function renameActiveSession(options = {}) {
    await refreshState({ refreshModels: false })
    const snap = buildSnapshot()
    const candidate = snap.activeTab
    if (!candidate) {
      await notify(msg('notifyAutoTitle'), msg('notifyNoActiveSession'))
      return { ok: false, reason: 'no-active-session' }
    }
    const result = await renameSessionById(candidate.orcaSessionId, {
      mode: 'manual',
      silent: false,
      modelOverride: options?.modelOverride ?? null
    })
    await refreshState({ refreshModels: false })
    return result
  }

  async function renameBatch({ scope = 'focused', onlyRaw = false, modelOverride = null } = {}) {
    if (batchRunning) {
      return { ok: false, skipped: true, reason: 'batch-already-running' }
    }
    batchRunning = true
    broadcastSnapshot()
    try {
      await refreshState()
      const sorted = sortSessions(sessions, activeSessionIds)
      const scoped =
        scope === 'focused' && activeSessionIds.size > 0
          ? sorted.filter((s) => s.orcaSessionId && activeSessionIds.has(s.orcaSessionId))
          : sorted
      const targets = onlyRaw
        ? scoped.filter((s) => isLikelyTruncatedOrRawHeuristic(s.title))
        : scoped

      let renamed = 0
      let failed = 0
      for (const item of targets) {
        if (disposed) {
          break
        }
        try {
          const res = await renameSessionById(item.orcaSessionId, {
            mode: 'manual',
            silent: true,
            modelOverride
          })
          if (res?.ok && !res.unchanged) {
            renamed += 1
          }
        } catch {
          failed += 1
        }
      }
      await refreshState()
      const failedSuffix = failed > 0 ? msg('notifyBatchFailedSuffix', { failed }) : ''
      await notify(
        msg('notifyBatchTitle'),
        targets.length === 0
          ? msg('notifyBatchEmpty')
          : msg('notifyBatchSummary', { renamed, failedSuffix })
      )
      return { ok: true, total: targets.length, renamed, failed }
    } finally {
      batchRunning = false
      await syncStatusBar()
      broadcastSnapshot()
    }
  }

  async function runAutoTitleSweep() {
    if (disposed || !config.autoRenameNewChats) {
      return
    }
    const apiKey = await readApiKey()
    if (!isLoopbackApiUrl(config.apiBaseUrl) && !apiKey) {
      return
    }
    const autoSet = new Set(persisted.autoNamedIds)
    const candidates = sessions.filter(
      (s) =>
        s.kind === 'chat' &&
        s.orcaSessionId &&
        !autoSet.has(s.orcaSessionId) &&
        !inFlightIds.has(s.orcaSessionId) &&
        isLikelyTruncatedOrRawHeuristic(s.title)
    )
    for (const item of candidates.slice(0, 2)) {
      if (disposed) {
        break
      }
      try {
        await renameSessionById(item.orcaSessionId, { mode: 'auto', silent: true })
      } catch {
        // Best-effort background naming; preserve existing title on failure.
      }
    }
  }

  function scheduleRefreshAndSweep() {
    if (disposed) {
      return
    }
    if (debounceTimer) {
      clearTimeoutFn(debounceTimer)
    }
    debounceTimer = setTimeoutFn(() => {
      debounceTimer = null
      void refreshState()
        .then(() => runAutoTitleSweep())
        .catch(() => {})
    }, debounceMs)
  }

  async function toggleAutoTitle() {
    await loadConfig()
    const next = !config.autoRenameNewChats
    await orca.host.call('settings.set', { key: 'autoRenameNewChats', value: next }).catch(() => {})
    config.autoRenameNewChats = next
    await syncStatusBar()
    broadcastSnapshot()
    await notify(msg('notifyAutoTitle'), next ? msg('notifyAutoEnabled') : msg('notifyAutoDisabled'))
    return { autoRenameNewChats: next }
  }

  async function setModel(modelId) {
    const next = normalizeString(modelId, '')
    if (!next) {
      throw new Error('Model ID cannot be empty.')
    }
    await orca.host.call('settings.set', { key: 'model', value: next })
    config.model = next
    await syncStatusBar()
    broadcastSnapshot()
    return { model: next }
  }

  async function setApiConfig({ apiBaseUrl, apiKey, clearApiKey = false, model } = {}) {
    if (typeof apiBaseUrl === 'string' && apiBaseUrl.trim()) {
      const normalized = apiBaseUrl.trim().replace(/\/+$/u, '')
      await orca.host.call('settings.set', { key: 'apiBaseUrl', value: normalized })
      config.apiBaseUrl = normalized
    }
    if (typeof model === 'string' && model.trim()) {
      const normalizedModel = model.trim()
      await orca.host.call('settings.set', { key: 'model', value: normalizedModel })
      config.model = normalizedModel
    }
    if (clearApiKey) {
      await orca.host.call('secrets.delete', { key: SECRET_API_KEY })
      hasApiKey = false
    } else if (typeof apiKey === 'string' && apiKey.trim()) {
      await orca.host.call('secrets.set', { key: SECRET_API_KEY, value: apiKey.trim() })
      hasApiKey = true
    }
    await loadAvailableModels({ force: true })
    if (availableModels.length > 0 && !availableModels.some((m) => m.id === config.model)) {
      if (isLoopbackApiUrl(config.apiBaseUrl) && config.model === DEFAULT_MODEL) {
        const firstId = availableModels[0].id
        await orca.host.call('settings.set', { key: 'model', value: firstId }).catch(() => {})
        config.model = firstId
      }
    }
    await syncStatusBar()
    broadcastSnapshot()
    return buildSnapshot()
  }

  async function start() {
    await loadPersisted()
    await refreshState({ refreshModels: true })

    orca.commands?.register?.('renameActive', async () => {
      await renameActiveSession()
    })
    orca.commands?.register?.('undoLast', async () => {
      await undoRename({ silent: false })
      await refreshState()
    })
    orca.commands?.register?.('renameWorkspaceAll', async () => {
      await renameBatch({ scope: 'focused', onlyRaw: false })
    })
    orca.commands?.register?.('toggleAutoTitle', async () => {
      await toggleAutoTitle()
    })

    orca.panels?.handle?.('state.get', async (params) => {
      updateHostLocale(params?.locale)
      return buildSnapshot()
    })
    orca.panels?.handle?.('state.refresh', async (params) =>
      refreshState({
        refreshModels: params?.refreshModels !== false,
        locale: params?.locale ?? null
      })
    )
    orca.panels?.handle?.('models.list', async () => {
      await loadConfig()
      await loadAvailableModels({ force: true })
      return { models: effectiveModelList(), currentModel: config.model }
    })
    orca.panels?.handle?.('settings.setModel', async (params) => setModel(params?.model))
    orca.panels?.handle?.('settings.setApiConfig', async (params) => setApiConfig(params ?? {}))
    orca.panels?.handle?.('settings.toggleAuto', async () => toggleAutoTitle())
    orca.panels?.handle?.('session.rename', async (params) => {
      const sessionId = params?.sessionId
      if (params?.async) {
        void renameSessionById(sessionId, {
          mode: 'manual',
          silent: false,
          modelOverride: params?.model ?? null
        })
          .then(() => refreshState({ refreshModels: false }))
          .catch(() => {})
        return { accepted: true, sessionId }
      }
      const res = await renameSessionById(sessionId, {
        mode: 'manual',
        silent: false,
        modelOverride: params?.model ?? null
      })
      await refreshState({ refreshModels: false })
      return res
    })
    orca.panels?.handle?.('session.renameActive', async (params) => {
      await refreshState({ refreshModels: false })
      const snap = buildSnapshot()
      const targetId = snap.activeTab?.orcaSessionId
      if (!targetId) {
        await notify(msg('notifyAutoTitle'), msg('notifyNoActiveSession'))
        return { ok: false, reason: 'no-active-session' }
      }
      if (params?.async) {
        void renameSessionById(targetId, {
          mode: 'manual',
          silent: false,
          modelOverride: params?.model ?? null
        })
          .then(() => refreshState({ refreshModels: false }))
          .catch(() => {})
        return { accepted: true, sessionId: targetId }
      }
      const res = await renameSessionById(targetId, {
        mode: 'manual',
        silent: false,
        modelOverride: params?.model ?? null
      })
      await refreshState({ refreshModels: false })
      return res
    })
    orca.panels?.handle?.('session.undo', async (params) => {
      const res = await undoRename({
        renameId: params?.renameId ?? null,
        sessionId: params?.sessionId ?? null,
        silent: false
      })
      await refreshState()
      return res
    })
    orca.panels?.handle?.('workspace.renameAll', async (params) => {
      return renameBatch({
        scope: params?.scope === 'all' ? 'all' : 'focused',
        onlyRaw: params?.onlyRaw === true,
        modelOverride: params?.model ?? null
      })
    })

    orca.events?.on?.('agent.status.changed', () => {
      scheduleRefreshAndSweep()
    })
    orca.events?.on?.('workspace.changed', () => {
      scheduleRefreshAndSweep()
    })

    if (pollIntervalMs > 0) {
      pollTimer = setIntervalFn(() => {
        if (disposed) {
          return
        }
        void refreshState()
          .then(() => runAutoTitleSweep())
          .catch(() => {})
      }, pollIntervalMs)
    }

    void runAutoTitleSweep().catch(() => {})
  }

  function dispose() {
    disposed = true
    if (debounceTimer) {
      clearTimeoutFn(debounceTimer)
      debounceTimer = null
    }
    if (pollTimer) {
      clearIntervalFn(pollTimer)
      pollTimer = null
    }
  }

  return {
    start,
    dispose,
    refreshState,
    renameSessionById,
    renameActiveSession,
    undoRename,
    renameBatch,
    runAutoTitleSweep,
    toggleAutoTitle,
    setModel,
    setApiConfig,
    getSnapshot: buildSnapshot
  }
}

let activeController = null

export default async function activate(orca) {
  if (activeController) {
    activeController.dispose()
  }
  activeController = createAiTabRenameController(orca)
  await activeController.start()
}

export function deactivate() {
  if (activeController) {
    activeController.dispose()
    activeController = null
  }
}
