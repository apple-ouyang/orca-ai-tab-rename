# AI Tab Rename for Orca

An Orca plugin (Manifest v2) that names new chat tabs on their first message, lets you manually retitle any tab from its conversation, switch models live, and undo any rename.

## Features

- **First-message auto-title**: Automatically replaces raw truncated first-prompt titles once when a new chat starts. Skips multi-turn conversations and never overwrites manually edited titles.
- **Manual rename with priority hierarchy**:
  1. One-click **Rename Active Tab** (sidebar primary action, status bar button, command palette, or `Mod+Shift+Alt+R`), summarized from the last 10 user messages and the latest assistant reply.
  2. Per-tab **AI Rename** across the current workspace (non-blocking — switch tabs and rename the next tab immediately without waiting).
  3. Collapsible batch rename for the current workspace or all workspaces (with double-click confirmation).
- **One-click Undo**: Restore the previous title from the top bar, inline on a recently renamed tab, from the **Recent Renames** history list, or via the `Undo Last AI Tab Rename` command.
- **Live model picker**: Loads available models directly from your configured OpenAI-compatible `/v1/models` endpoint (OpenAI, OpenRouter, Ollama, LM Studio, or any custom OpenAI-compatible server).
- **Multilingual UI and titles**:
  - Interface automatically follows Orca's UI locale (`orca.locale`) across **English**, **简体中文**, **繁體中文**, **日本語**, and **한국어** (overridable in plugin settings).
  - Generated titles always match the language of the conversation and rely on prompt guidance for conciseness without hard-truncating words.
- **Encrypted API key storage**: API keys are stored via Orca's `secrets:own` API (OS keychain) and never written to plain-text settings. Local loopback endpoints (`localhost` / `127.0.0.1`) work without an API key.

## Install

### From the Orca Plugin Directory

Search for **AI Tab Rename** in Orca (**Settings → Plugins**), or install directly via CLI:

```bash
orca plugin install apple-ouyang/orca-ai-tab-rename
```

Because this plugin uses `trusted-worker` to call the `orca` CLI and your configured LLM endpoint, Orca prints the exact capability list and approval fingerprint on first install; pass `--approve <fingerprint>` (or approve in Settings → Plugins) to enable it.

## Configuration

Open the **AI Titles** right-sidebar panel and expand **API & Key Settings** (or configure under **Settings → Plugins → AI Tab Rename**):

| Provider | API Base URL | API Key |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | Required (`secrets:own`) |
| OpenRouter | `https://openrouter.ai/api/v1` | Required (`secrets:own`) |
| Ollama (local) | `http://127.0.0.1:11434/v1` | Optional |
| LM Studio (local) | `http://127.0.0.1:1234/v1` | Optional |

## Permissions

- `trusted-worker`: Runs the background Node worker to query `orca agent list/read`, call `orca chat rename` / `orca terminal rename`, and send title requests to your configured OpenAI-compatible endpoint.
- `agent:read`, `workspace:read`: Detect active workspace tabs and first-message events.
- `settings:own`, `storage:own`: Persist plugin settings, processed session IDs, and undo history.
- `secrets:own`: Store your optional API key encrypted in the OS keychain.
- `notifications:show`: Show rename and undo notifications.

## Development & Verification

```bash
node --test index.test.mjs
orca plugin validate .
```

## License

[MIT](LICENSE)
