import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_CLI_TIMEOUT_MS = 15_000
const MAX_BUFFER_BYTES = 8 * 1024 * 1024

export function orcaBinaryCandidates(
  env = process.env,
  home = homedir(),
  platform = process.platform
) {
  const values = [env.ORCA_CLI_COMMAND]

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    values.push(
      join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
      join(localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.cmd'),
      'orca.exe'
    )
  } else if (platform === 'linux') {
    // Prefer `orca-ide` on Linux so bare `orca` never invokes the GNOME Orca screen reader.
    values.push(
      join(home, '.local', 'bin', 'orca-ide'),
      '/usr/local/bin/orca-ide',
      '/usr/bin/orca-ide'
    )
  } else {
    values.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(home, '.local', 'bin', 'orca'),
      '/opt/homebrew/bin/orca',
      '/usr/local/bin/orca'
    )
  }

  return [...new Set(values.filter((v) => typeof v === 'string' && v.trim().length > 0))]
}

export async function findOrcaBinary(options = {}) {
  const platform = options.platform ?? process.platform
  const check = options.access ?? ((filePath) => access(filePath))
  const candidates =
    options.candidates ?? orcaBinaryCandidates(options.env, options.home, platform)

  for (const candidate of candidates) {
    try {
      await check(candidate)
      return candidate
    } catch {
      // Try next candidate.
    }
  }
  return platform === 'linux' ? 'orca-ide' : platform === 'win32' ? 'orca.exe' : 'orca'
}

function runOrcaJson(bin, args, options = {}) {
  const execFileFn = options.execFile ?? execFile
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    execFileFn(
      bin,
      args,
      {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        env: options.env ?? process.env
      },
      (error, stdout, stderr) => {
        const text = typeof stdout === 'string' ? stdout.trim() : ''
        let parsed = null
        if (text) {
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = null
          }
        }
        if (error) {
          const message =
            parsed?.error?.message ||
            (typeof stderr === 'string' && stderr.trim()) ||
            error.message ||
            `orca ${args[0] ?? ''} failed`
          reject(new Error(message))
          return
        }
        if (parsed && parsed.ok === false) {
          reject(new Error(parsed.error?.message || `orca ${args[0] ?? ''} returned ok: false`))
          return
        }
        resolve(parsed?.result ?? parsed)
      }
    )
  })
}

export function createOrcaCliClient(options = {}) {
  let resolvedBinPromise = null

  async function getBin() {
    if (options.bin) {
      return options.bin
    }
    if (!resolvedBinPromise) {
      resolvedBinPromise = findOrcaBinary(options)
    }
    return resolvedBinPromise
  }

  return {
    async listAgents({ worktree } = {}) {
      const bin = await getBin()
      const args = ['agent', 'list', '--json']
      if (worktree) {
        args.splice(2, 0, '--worktree', worktree)
      }
      const result = await runOrcaJson(bin, args, options)
      return Array.isArray(result?.agents) ? result.agents : []
    },

    async readAgent(sessionId, limit = 100) {
      const bin = await getBin()
      const bounded = Math.max(1, Math.min(100, Math.round(limit)))
      const result = await runOrcaJson(
        bin,
        ['agent', 'read', String(sessionId), '--limit', String(bounded), '--json'],
        options
      )
      return {
        entries: Array.isArray(result?.entries) ? result.entries : [],
        state: result?.state ?? null,
        limited: Boolean(result?.limited)
      }
    },

    async renameChat(sessionId, name) {
      const bin = await getBin()
      return runOrcaJson(
        bin,
        ['chat', 'rename', '--session', String(sessionId), '--name', String(name), '--json'],
        options
      )
    },

    async listTerminals({ worktree } = {}) {
      const bin = await getBin()
      const args = ['terminal', 'list', '--json']
      if (worktree) {
        args.splice(2, 0, '--worktree', worktree)
      }
      const result = await runOrcaJson(bin, args, options)
      return Array.isArray(result?.terminals) ? result.terminals : []
    },

    async renameTerminal(terminalHandle, title) {
      const bin = await getBin()
      return runOrcaJson(
        bin,
        ['terminal', 'rename', '--terminal', String(terminalHandle), '--title', String(title), '--json'],
        options
      )
    }
  }
}
