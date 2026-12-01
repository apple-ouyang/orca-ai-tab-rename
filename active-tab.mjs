import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const STRUCTURED_TAB_PREFIX = 'structured-agent-session-'
let sqliteModulePromise = null

async function loadNodeSqlite() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import('node:sqlite').catch(() => null)
  }
  return sqliteModulePromise
}

export function resolveOrcaUserDataDir(
  env = process.env,
  home = homedir(),
  platform = process.platform
) {
  if (typeof env.ORCA_USER_DATA_PATH === 'string' && env.ORCA_USER_DATA_PATH.trim()) {
    return env.ORCA_USER_DATA_PATH.trim()
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    return join(appData, 'orca')
  }
  if (platform === 'linux') {
    const configHome = env.XDG_CONFIG_HOME || join(home, '.config')
    return join(configHome, 'orca')
  }
  return join(home, 'Library', 'Application Support', 'orca')
}

export function resolveProfileStateDbPath(options = {}) {
  const userDataDir =
    options.userDataDir ?? resolveOrcaUserDataDir(options.env, options.home, options.platform)
  let profileId = 'local-default'
  try {
    const raw = readFileSync(join(userDataDir, 'orca-profile-index.json'), 'utf8')
    const parsed = JSON.parse(raw)
    if (typeof parsed?.activeProfileId === 'string' && parsed.activeProfileId.trim()) {
      profileId = parsed.activeProfileId.trim()
    }
  } catch {
    // Fall back to default profile directory.
  }
  return join(userDataDir, 'profiles', profileId, 'profile-state.db')
}

export function sessionIdFromTabId(tabId) {
  if (typeof tabId !== 'string' || !tabId) {
    return null
  }
  if (tabId.startsWith(STRUCTURED_TAB_PREFIX)) {
    return tabId.slice(STRUCTURED_TAB_PREFIX.length) || null
  }
  return null
}

function matchSessionByTabId(tabId, sessions, unifiedTabsById) {
  if (!tabId || !Array.isArray(sessions) || sessions.length === 0) {
    return null
  }
  const directSessionId = sessionIdFromTabId(tabId)
  if (directSessionId) {
    const match = sessions.find((s) => s.orcaSessionId === directSessionId)
    if (match) {
      return match.orcaSessionId
    }
  }

  const unified = unifiedTabsById.get(tabId)
  if (unified && typeof unified.entityId === 'string' && unified.entityId) {
    const byEntity = sessions.find((s) => s.orcaSessionId === unified.entityId)
    if (byEntity) {
      return byEntity.orcaSessionId
    }
  }

  // Terminal-backed agent tabs use `<tabId>:<paneId>` as `paneKey`.
  const prefix = `${tabId}:`
  const byPane = sessions.find(
    (s) => typeof s.paneKey === 'string' && (s.paneKey === tabId || s.paneKey.startsWith(prefix))
  )
  return byPane?.orcaSessionId ?? null
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string') {
    return null
  }
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * Resolve the exact currently selected tab session ID (and per-session focus timestamps)
 * for `worktreeId` by reading Orca's local `profile-state.db` in read-only mode.
 * Returns `{ activeSessionId, lastFocusedBySessionId }` or nulls if unavailable.
 */
export async function readActiveTabSelection({
  worktreeId,
  sessions = [],
  dbPath = null,
  env = process.env,
  home = homedir(),
  platform = process.platform
} = {}) {
  if (!worktreeId || !Array.isArray(sessions) || sessions.length === 0) {
    return { activeSessionId: null, lastFocusedBySessionId: new Map() }
  }

  const sqlite = await loadNodeSqlite()
  if (!sqlite?.DatabaseSync) {
    return { activeSessionId: null, lastFocusedBySessionId: new Map() }
  }

  const resolvedDbPath = dbPath ?? resolveProfileStateDbPath({ env, home, platform })
  let db = null
  try {
    db = new sqlite.DatabaseSync(resolvedDbPath, { readOnly: true })
    const stmt = db.prepare(
      'SELECT payload FROM profile_state_document_parts WHERE domain = ? AND part_key = ?'
    )
    const readPart = (key) => {
      const row = stmt.get('workspaceSession', JSON.stringify([key, worktreeId]))
      return parseJsonSafe(row?.payload)
    }

    const activeGroupId = readPart('activeGroupIdByWorktree')
    const activeTabId = readPart('activeTabIdByWorktree')
    const tabGroups = readPart('tabGroups')
    const unifiedTabs = readPart('unifiedTabs')

    const unifiedTabsById = new Map()
    const lastFocusedBySessionId = new Map()
    if (Array.isArray(unifiedTabs)) {
      for (const tab of unifiedTabs) {
        if (tab && typeof tab.id === 'string') {
          unifiedTabsById.set(tab.id, tab)
          const matchedId = matchSessionByTabId(tab.id, sessions, unifiedTabsById)
          if (matchedId && typeof tab.lastFocusedAt === 'number' && Number.isFinite(tab.lastFocusedAt)) {
            const prev = lastFocusedBySessionId.get(matchedId) ?? 0
            if (tab.lastFocusedAt > prev) {
              lastFocusedBySessionId.set(matchedId, tab.lastFocusedAt)
            }
          }
        }
      }
    }

    // 1. Highest authority: the active tab of the currently focused tab group.
    if (Array.isArray(tabGroups) && tabGroups.length > 0) {
      if (typeof activeGroupId === 'string' && activeGroupId) {
        const activeGroup = tabGroups.find((g) => g && g.id === activeGroupId)
        const matched = matchSessionByTabId(activeGroup?.activeTabId, sessions, unifiedTabsById)
        if (matched) {
          return { activeSessionId: matched, lastFocusedBySessionId }
        }
      }

      // 2. If the focused split group holds an editor/browser tab, pick the most recently
      //    focused agent tab among the other split groups' active tabs.
      const otherGroupMatches = []
      for (const group of tabGroups) {
        if (!group || group.id === activeGroupId) {
          continue
        }
        const matched = matchSessionByTabId(group.activeTabId, sessions, unifiedTabsById)
        if (matched) {
          const tabMeta = unifiedTabsById.get(group.activeTabId)
          otherGroupMatches.push({
            sessionId: matched,
            focusedAt: typeof tabMeta?.lastFocusedAt === 'number' ? tabMeta.lastFocusedAt : 0
          })
        }
      }
      if (otherGroupMatches.length > 0) {
        otherGroupMatches.sort((a, b) => b.focusedAt - a.focusedAt)
        return { activeSessionId: otherGroupMatches[0].sessionId, lastFocusedBySessionId }
      }
    }

    // 3. Fallback: worktree-level `activeTabIdByWorktree`.
    const fromWorktreeActive = matchSessionByTabId(activeTabId, sessions, unifiedTabsById)
    if (fromWorktreeActive) {
      return { activeSessionId: fromWorktreeActive, lastFocusedBySessionId }
    }

    // 4. Fallback: highest `lastFocusedAt` among agent/terminal unifiedTabs.
    let bestSessionId = null
    let bestFocusedAt = -1
    for (const [sid, ts] of lastFocusedBySessionId.entries()) {
      if (ts > bestFocusedAt) {
        bestFocusedAt = ts
        bestSessionId = sid
      }
    }
    return { activeSessionId: bestSessionId, lastFocusedBySessionId }
  } catch {
    return { activeSessionId: null, lastFocusedBySessionId: new Map() }
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors.
    }
  }
}
