# Kimchi bridge

Kimchi plugins for other coding harnesses, run by the `kimchi-bridge` command. The `kimchi-work` plugin works with the official Claude Code and Codex CLIs. It records the token usage of your coding sessions, links it to the pull requests that contain your changes and uploads it to your Kimchi account. The Kimchi console then shows what each pull request cost. Your inference provider and settings stay the same.

An opt-in workspace activity profile also records linked tool-call actions and results from Claude Code and Codex. It uses a separate local ledger and an explicit loopback receiver, and can keep all activity local with dry run. See [Workspace activity tracking](#workspace-activity-tracking).

## Install

### Requirements

- Kimchi, installed with its install script, or the standalone `kimchi-bridge` binary (see [Install without Kimchi](#install-without-kimchi)). The plugins run on Kimchi's runtime, or on the binary when Kimchi is not installed.
- Claude Code (`claude`) or Codex (`codex`), in a version that supports plugins, and optionally OMP (`omp`). Gateway routing needs Codex 0.138.0 or newer and OMP 19.4.9 or newer.
- GitHub CLI (`gh`) signed in for repositories on GitHub, GitLab CLI (`glab`) signed in for repositories on GitLab.
- For a self-hosted GitHub or GitLab, `GH_HOST` or `GITLAB_HOST` set to its host name.
- macOS or Linux (glibc), on arm64 or x86-64.

### Install with Kimchi

Kimchi's installer installs the Kimchi CLI and adds the plugins to each official client it finds:

```sh
curl -fsSL https://github.com/getkimchi/kimchi/releases/latest/download/install.sh | bash
```

Start a new Claude Code or Codex session. Codex first shows "Hooks need review"; choose to trust them. If you install Claude Code, Codex or OMP later, run Kimchi's installer again.

### Install without Kimchi

The standalone `kimchi-bridge` binary needs no Kimchi. Its installer downloads the binary for your machine from the latest release, checks it against the release's checksums and adds the plugins to each official client it finds:

```sh
curl -fsSL https://github.com/getkimchi/kimchi-bridge/releases/latest/download/install.sh | sh
```

To choose the clients, end the command with `sh -s -- claude`, `codex`, `omp` or `all` (`both`, the older kimchi releases' default, stays an alias of `all`). To install a given release, set `KIMCHI_BRIDGE_VERSION`, for example `KIMCHI_BRIDGE_VERSION=v0.2.0`. The binary goes to `~/.local/share/kimchi-bridge/bin` and the `kimchi-bridge` command to `~/.local/bin`; `KIMCHI_BRIDGE_PREFIX` and `KIMCHI_BRIDGE_BIN_DIR` move them.

Sign in with `kimchi-bridge login` (see [Sign in](#sign-in)), then start a new Claude Code or Codex session. Codex asks you to trust the hooks. If you install Claude Code, Codex or OMP later, run `kimchi-bridge install claude`, `kimchi-bridge install codex` or `kimchi-bridge install omp`.

A client that is not installed is skipped with a warning, so a host with only one of them still gets the bridge — an OMP-only host gets the gateway wiring. An install with none of them fails.

If Kimchi is installed too, Kimchi keeps running and updating the plugins, and the binary only waits. If you remove Kimchi later, run `kimchi-bridge install all` once so the plugins run on the binary.

### Update

Kimchi's releases include the plugins, and Kimchi updates the plugins it added when it updates itself. Open sessions switch to the new code with their next hook. Only an update that changes the plugins' hooks registers them again: open Codex sessions then stop recording until you start a new one, and Codex asks you to trust the new hooks. The release that adds the standalone binary changes how the hooks start, so updating to it registers the plugins again once.

Without Kimchi, update the binary and its plugins yourself:

```sh
kimchi-bridge update
```

Add a version, such as `kimchi-bridge update v0.2.0`, to install that release instead of the latest one. The update checks the download against the release's checksums before it replaces anything.

### Uninstall

1. Finish your active Claude Code, Codex and OMP sessions.
2. Upload anything still queued:

   ```sh
   kimchi-bridge flush
   ```

3. Remove the plugins. Choose `claude`, `codex`, `omp` or `all`:

   ```sh
   kimchi-bridge uninstall both
   ```

Your local records and the plugin files stay in `~/.local/state/kimchi-bridge` and `~/.local/share/kimchi-bridge` until you delete them. Kimchi's updates leave removed plugins removed; running Kimchi's installer adds them again. Without Kimchi, also delete the binary and its command: `rm -r ~/.local/share/kimchi-bridge/bin ~/.local/bin/kimchi-bridge`.

## Use

### Claude Code and Desktop setup

Run `kimchi bridge setup` to configure Claude Code and Claude Desktop with one
Kimchi sign-in and one local gateway. Choose **usage-based** for regular Kimchi
routing, or **plan** on macOS to authorize a Claude account and workspace. In
usage-based mode, `--provider` selects an Anthropic provider whose API key is
already configured in Kimchi. Both modes accept a saved Kimchi API key or Kimchi
SSO sign-in. Setup selects the Anthropic provider when the catalog exposes one
with active Claude models. When there are several, interactive setup shows a
numbered list. Use `--provider` to override the choice or to configure an
ambiguous catalog noninteractively. The catalog lists models by provider but
cannot confirm whether a provider has a stored API key. A fresh noninteractive
install defaults to usage-based. Subsequent runs reuse the saved mode unless you
choose a different one.

```sh
kimchi bridge setup --mode usage-based
kimchi bridge setup --mode usage-based --provider YOUR_ANTHROPIC_API_KEY_PROVIDER
kimchi bridge setup --mode plan --provider YOUR_SUBSCRIPTION_PROVIDER
kimchi bridge setup claude-desktop
kimchi bridge setup claude-desktop --reauthorize
```

With a selected Anthropic provider, both clients show its active Claude models
alongside regular Kimchi models. Choosing a Claude model uses that provider.
Choosing a Kimchi model, including Auto, uses regular Kimchi routing and billing.

Plan setup opens `claude setup-token` and saves the authorization in macOS
Keychain. Choose the Claude workspace you want both clients to use. By default,
plan requests use only the selected subscription provider. At setup, you can
approve one short inference check. Setup reports when inference is still
unverified. Plan access depends on the selected workspace's policies. When
updating a split setup from an older bridge, confirm the new shared mode. Setup
asks for fresh Claude authorization if it cannot verify that the legacy token
belongs to the same Kimchi sign-in and subscription provider.

To opt in to usage-based fallback for Claude Code, add
`X-Fallback-Models: YOUR_FALLBACK_MODEL` to `env.ANTHROPIC_CUSTOM_HEADERS` in
`~/.claude/settings.json`. Separate it from any existing headers with a newline
(`\n` in JSON). For Claude Messages requests carrying this header, the Bridge forwards it as
sent and the gateway selects providers for the requested model and fallback chain. The requested model is
first in the chain, and the fallback may incur Kimchi usage-based charges.

Desktop-only setup updates the Desktop profile and leaves the CLI settings
alone. Reauthorization replaces the shared Claude authorization, so Claude Code
also uses the new workspace if you enrolled it before. Quit and reopen Claude
Desktop after setup. Run `kimchi-bridge gateway status` to see the configured
mode, upstream, and enrolled clients. Run `kimchi-bridge gateway disable` to
restore the previous client configuration and remove the saved Claude token.

Set `KIMCHI_BASE_URL` when running setup to select another Kimchi gateway. The
bridge saves the selected URL for both discovery and inference, including after
it restarts. Use HTTPS for a remote gateway. Loopback HTTP is supported for a
local port-forward.

The subscription flow requires Anthropic authorization for Kimchi to handle
Claude.ai credentials. See Anthropic’s
[credential-use rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)
and [Desktop gateway authentication](https://claude.com/docs/third-party/claude-desktop/gateway#choose-an-authentication-approach).

### Sign in

There is nothing to set up: the plugins report with your Kimchi sign-in. They use the API key in `KIMCHI_API_KEY` or `~/.config/kimchi/config.json`, or else your Kimchi SSO login, in Kimchi's region. To sign in or switch accounts, run `kimchi`. Without Kimchi, sign in with `kimchi-bridge login`, described below.

**One sign-in serves both surfaces — routing is opt-in.** When you are signed into Kimchi (key or SSO), `kimchi-bridge login` has nothing to sign in for: it binds the existing Kimchi sign-in for reporting only and does NOT send Claude Code, Codex or OMP through the gateway. To route inference through Kimchi, opt in explicitly — during install, on an update that first ships the plugins, or anytime with `kimchi bridge setup` (or `kimchi-bridge gateway enable`; revert with `kimchi bridge disable` / `kimchi-bridge gateway disable`). The separate CAST AI browser sign-in remains available for users who don't sign in with the Kimchi CLI (it enables the gateway as part of that flow).

The plugins also have their own sign-in, a CAST AI single sign-on (OAuth, with automatic token refresh) that works without the Kimchi CLI:

```sh
kimchi-bridge login
```

This opens a browser sign-in, asks for your organization when the account has several, and saves the credential under `~/.local/state/kimchi-bridge`. Inside Claude Code run `/kimchi-login`, in Codex ask it to use the `kimchi-login` skill. When the Kimchi CLI is signed in, `kimchi-bridge login --from-kimchi` reuses its credential without another browser round-trip.

A successful sign-in also routes Claude Code, Codex and OMP model requests through the Kimchi LLM gateway (`llm.kimchi.dev`): it writes `~/.claude/settings.json`, `~/.codex/config.toml` and OMP's `models.yml`, and runs a small local proxy for every sign-in. The proxy keeps OAuth tokens fresh, adds your organization header or API key, and tags each model request with Kimchi's billing tag (`kimchi-request:<id>`), so its cost per PR comes from its own gateway bill.

For Codex, `kimchi bridge setup` (or `kimchi-bridge gateway enable`) is the only setup step. It fetches the organization's model feed, writes `~/.codex/config.toml` with one loopback provider plus `~/.codex/model_catalog.json`, and makes the bridge's own sidecar available as that provider's upstream. The real Kimchi credential never appears in the generated TOML: the provider carries a placeholder and the sidecar supplies the live credential per request, so nothing is exported and no manual process step is involved.

- **Sign-in.** A saved Kimchi API key, a Kimchi SSO sign-in, or a CAST AI SSO credential that carries an organization serves every surface. Subscription calls carry an org-less API key in `X-API-Key`, or an org-bound SSO token — Kimchi's or CAST AI's — in `X-Kimchi-Authorization` (requires a gateway that serves the SSO route). Supported subscription models join the same picker once Codex itself is logged in to ChatGPT.
- **Auto model.** The virtual `auto` model uses the subscription route whenever a ChatGPT login exists, so its per-request choice can include the account's ChatGPT models. Without one, `auto` stays on ordinary models. On each request, a presented ChatGPT token enables both credentials and an absent or placeholder token selects Kimchi auth alone, so logging in or out later needs no setup rerun.
- **Credentials per model.** Subscription models (including `auto` when routed that way) keep the incoming ChatGPT `Authorization` and add the Kimchi credential beside it — an API key or CAST AI OAuth bearer in `X-API-Key`, or a Kimchi SSO token in `X-Kimchi-Authorization` with `X-Kimchi-Organization-Id` under SSO, plus `X-CastAi-Organization-Id` under CAST AI SSO. Ordinary and unknown models use the saved Kimchi sign-in alone, and any ChatGPT credential on the request is dropped: the gateway serves a request carrying a ChatGPT login only on its chatgpt subscription rows, so attaching it to an ordinary model would bar the organization's own provider from serving it. A catalogue subscription model without a ChatGPT login is refused with setup guidance. Every request uses `/openai/v1/responses`.
- **Search.** Each catalogue entry sets `supports_search_tool = true`, with `web_search_tool_type = "text_and_image"` on subscription models and `"text"` on ordinary models. Search works only where the gateway can serve it; the bridge configures no search provider of its own, and `web_search` and `web_search_preview` request bodies pass through unchanged.
- **Effort levels.** Codex offers the levels the gateway lists for each model. When the gateway lists none for a reasoning model, Codex offers low, medium and high; when it says the model has no selectable levels, Codex offers no choice. This needs Codex 0.138.0 or newer: older versions refuse to start on a catalogue that contains the `max` level.
- **What setup leaves alone.** Your own `web_search` mode, `[features]`, plugins and projects stay as they are, and repeated runs are idempotent: setup refreshes the catalogue, and disable restores the previous provider settings.
- **Picker rows.** The bridge only refreshes rows it wrote. A row you edited stays yours, whether the stored snapshot is a compact fingerprint or the full row from an older state file.
- **State.** Setup and the sidecar keep their state under `~/.local/state/kimchi-bridge`, and a gateway state file larger than 1 MiB is rejected rather than read partially.
- **Login lifecycle.** `~/.codex/auth.json` belongs to Codex; logging in and refreshing tokens is its business.

### OMP

For stock **OMP 19.4.9 and newer**, setup lists the organization's gateway models in OMP: the models the feed serves — ChatGPT subscription models and Kimchi-served models alike — are declared under OMP's built-in `openai-codex` provider in the default profile's `models.yml` (or `models.yaml`), each with its feed metadata, `auto` included. OMP's `enabledModels` allow-list is set to them, so models the gateway does not serve (OMP's own bundled Codex rows) stay out of the picker. Their `/openai/v1/codex/responses` requests pass through the local proxy and reach Kimchi's canonical Responses endpoint. A personal `enabledModels` allow-list is left untouched with a warning.

Setup also installs an inert extension into `~/.omp/agent/extensions/kimchi-work/`, so omp is covered by the bridge's receipts, `status` and `uninstall` like any other client; work reporting for omp arrives later. `kimchi bridge setup` enables the gateway on a host where only omp is installed.

Which chatgpt models appear follows the same rule as Codex's picker: OMP's own ChatGPT login decides. Each harness lists only the subscription models it can authenticate, so a ChatGPT login in Codex does not put them in OMP's picker, and the other way around.

Without a ChatGPT login in OMP itself, setup uses a proxy placeholder and the feed's chatgpt-provider models stay out of the picker. If you add that login later, run `gateway enable` again so OMP switches to `auth: oauth` and those models appear; OMP owns subsequent token refresh. The bridge looks up account metadata without copying OAuth tokens into Kimchi's files or logs. ChatGPT-routed requests need a Kimchi credential beside the ChatGPT login: an API key in `X-API-Key`, or an org-bound SSO sign-in in `X-Kimchi-Authorization` (requires a gateway that serves the SSO route).

An existing, non-bridge `openai-codex` override is left unchanged with a warning. Named OMP profiles are not modified. Apply and disable preserve unrelated providers, models, and fields, and a model row you edited stays yours. Turning the gateway off removes only bridge-owned fields and restores the previous allow-list. Daemon port changes rewrite the managed URL, so start a new OMP session after a port change.

Run setup again and start a new Codex session after feed changes. While the gateway proxy is
enabled, `gateway enable` and every install or update rewrite the managed LaunchAgent or systemd
unit when it changed and try to reload it, so an older gateway invocation is replaced without
manual edits. Shared-Kimchi runtime children always run in Bun mode, never as agent harnesses, and
carry `KIMCHI_MEMORY=off` as additional containment. A standalone bridge binary runs without the Bun switch.

Revert anytime:

```sh
kimchi-bridge gateway disable
```

A session reports to the account the sign-in verified when the session started. Sessions that start while signed out stay on your machine and are never uploaded.

The plugins also follow Kimchi's PR reporting setting. If you turn it off with `/pr-reporting off` in Kimchi, turn off Kimchi's telemetry, or your organization turns usage reporting off, the plugins upload nothing, and sessions that start meanwhile stay on your machine. `kimchi-bridge status` shows the setting as `kimchiReporting`.

### Check and control reporting

| Command | What it does |
| --- | --- |
| `kimchi-bridge login` | CAST AI SSO sign-in (OAuth); enables the gateway automatically. |
| `kimchi-bridge login --from-kimchi` | Reuses the Kimchi CLI's saved sign-in. |
| `kimchi-bridge login --region eu` | Signs in to the EU region. |
| `kimchi-bridge login --org <id>` | Picks the organization when the account has several. |
| `kimchi-bridge login --no-browser` | Prints the sign-in link instead of opening it. |
| `kimchi-bridge login --reporting-only` | Signs in without switching inference to the gateway. |
| `kimchi-bridge login status` | Prints the sign-in state as JSON (used by the in-client sign-in commands). |
| `kimchi-bridge gateway enable` | Routes Claude Code, Codex, and OMP through the Kimchi gateway via the local proxy, for OAuth and API-key sign-ins. |
| `kimchi-bridge gateway disable` | Restores the previous provider settings and stops the proxy. |
| `kimchi-bridge gateway status` | Shows the gateway state as JSON. |
| `kimchi-bridge status` | Shows whether the sign-in is verified, the gateway state, the local data folder, queued uploads and recording problems. |
| `kimchi-bridge flush` | Uploads all queued records now. |
| `kimchi-bridge disable` | Pauses recording and background uploads. Local records are kept. |
| `kimchi-bridge enable` | Resumes recording and uploads. |
| `kimchi-bridge export jsonl` | Prints all local records as JSON Lines. Use `export csv` for CSV. |
| `kimchi-bridge version` | Prints the installed version. |

### Workspace activity tracking

Workspace activity is an opt-in tool-trajectory recorder, separate from PR-cost reporting. It captures before-tool **Actions** and after-tool **Observations**, linked by native call ID and causation metadata. Capture is private by default: typed events retain command/location and execution metadata without file contents or tool output. An explicit per-launch override enables full-detail capture.

Workspace mode does not use a Kimchi account, OAuth, organization ID, Git attribution or the LLM gateway. Legacy PR-cost capture, sign-in, Git tracing and gateway hook commands are inactive while the profile is set.

#### Private capture by default

Private mode filters events before they enter the local SQLite ledger. Pending events, frozen batches, Action preimages, Observation invocations, exports, retries and the IMDS receiver all see the same limited representation:

- Shell calls retain the exact command, working directory, exit code, outcome and duration; `stdout`, `stderr` and raw error text are omitted.
- File operations retain the operation type, exact path, success, outcome and duration; old/new/returned file contents and raw errors are omitted.
- Web fetches retain only the HTTP(S) URL's scheme, host, port and path, plus HTTP status, outcome and duration. URL userinfo, query strings and fragments, prompts and result bodies are omitted. Malformed or non-HTTP(S) URLs fall back to an argument-free generic call.
- Generic or unknown tools retain only tool name, call identity, success, outcome and duration. Arguments, results and raw errors are omitted. Consequently, array-form shell commands and multi-file operations represented generically lose their command/path details.
- Common event, trajectory, turn, agent, actor and causality metadata remains. An omitted field has no placeholder, redaction length or content hash; absence means unavailable, not empty output.

**Commands and file paths are retained verbatim and can themselves contain credentials, customer names, source fragments or other sensitive text.** Private mode does not attempt best-effort secret-pattern scrubbing.

To capture and store full tool details for a particular client launch, set this variable alongside the profile and activity URL before starting Claude Code or Codex:

```sh
export KIMCHI_BRIDGE_PROFILE=workspace
export KIMCHI_BRIDGE_ACTIVITY_URL=http://__imds.kimchi.internal/imds/tool-calls:batchRecord
export KIMCHI_BRIDGE_ACTIVITY_INCLUDE_SENSITIVE=1
claude
# or: codex
```

Full mode preserves complete tool arguments/results, file contents, web URLs and prompts, command output and provider errors as before. New launches are private again unless the variable is set; unset it with `unset KIMCHI_BRIDGE_ACTIVITY_INCLUDE_SENSITIVE`. This variable controls capture only, not whether delivery is enabled. In particular, full mode plus dry run stores rich records locally without contacting a receiver.

Changing capture mode does not rewrite, quarantine or purge records that were already stored. A previously queued full-detail batch continues to deliver normally on a later hook, sync or explicit flush, even when the current mode is private.

#### Enable capture and delivery

Set both variables in the environment inherited by the Claude Code or Codex hook processes, then start a new client session:

For a sidekick-enabled remote workspace, use the sidekick's IMDS destination:

```sh
export KIMCHI_BRIDGE_PROFILE=workspace
export KIMCHI_BRIDGE_ACTIVITY_URL=http://__imds.kimchi.internal/imds/tool-calls:batchRecord
claude
# or: codex
```

For local development with a replay receiver, use its loopback address instead:

```sh
export KIMCHI_BRIDGE_PROFILE=workspace
export KIMCHI_BRIDGE_ACTIVITY_URL=http://127.0.0.1:8765/imds/tool-calls:batchRecord
```

The receiver must be either `http://__imds.kimchi.internal` or plain HTTP on `127.0.0.1`, `localhost` or `[::1]`, with the exact path `/imds/tool-calls:batchRecord`. Credentials, query strings, fragments and other destinations are rejected. Sidekick supplies the remote IMDS receiver; for local replay the receiver is a separate service that you run, not the bridge.

Native Kimchi sessions use the same workspace profile when the bridge CLI is available at its installed path (or under `KIMCHI_BRIDGE_BIN_DIR`). The built-in observer forwards native tool execution to `kimchi-bridge hook kimchi`; it does not contact KCP itself or alter the UI or ACP stream. Its ordered subprocess hook can add bounded latency while guaranteeing the invocation precedes its Observation, and it flushes any retained work during a bounded shutdown sync. The bridge owns capture privacy, durable pairing, retries and delivery. Without the workspace profile or an available bridge CLI, this observer is inert.

After a hook, the bridge attempts delivery to that receiver. Workspace `sync` retries pending batches, and explicit `kimchi-bridge flush` drains the whole queue. Each JSON batch contains up to 100 events and targets 1 MiB. It must be accepted with one receipt per event:

```json
{
  "batchId": "the-received-batch-id",
  "receipts": [
    {
      "eventId": "the-received-event-id",
      "status": "RECEIPT_STATUS_ACCEPTED"
    }
  ]
}
```

Valid statuses are `RECEIPT_STATUS_ACCEPTED`, `RECEIPT_STATUS_UNCHANGED` and `RECEIPT_STATUS_REJECTED`. Network failures and invalid or unsuccessful replies retain the exact batch for retry. HTTP 413 splits it in causal order; HTTP 409 rebuilds it under a new batch ID. A structured KCP 400 response with `invalid_activity_batch` or `control_not_recording` is terminal instead: the frozen batch's events become local `REJECTED` receipts with a bounded reason code, which unblocks later batches. Unrecognized, HTML, or text 400 responses are not terminal evidence and retain that frozen batch for retry.

Changing the shell environment does not update an already-running client. Restart Claude Code or Codex after changing these settings, or run `kimchi-bridge flush` yourself with the new environment.

#### Keep activity local with dry run

Dry run captures the same events but never contacts a receiver:

```sh
export KIMCHI_BRIDGE_PROFILE=workspace
export KIMCHI_BRIDGE_ACTIVITY_DRY_RUN=1
claude
# or: codex
```

No `KIMCHI_BRIDGE_ACTIVITY_URL` is required. Hook-triggered delivery is skipped, workspace sync performs only local maintenance, and `flush` reports `Dry run: pending activity records kept locally.` instead of uploading. `status` includes `dryRun: true` and reports the current process's `captureMode` as `private` or `full`.

To resume delivery, unset dry run, set the loopback URL and restart the client. Previously captured events remain queued and subsequent hooks or syncs retry them. `kimchi-bridge flush` delivers all of them immediately:

```sh
unset KIMCHI_BRIDGE_ACTIVITY_DRY_RUN
export KIMCHI_BRIDGE_ACTIVITY_URL=http://127.0.0.1:8765/imds/tool-calls:batchRecord
kimchi-bridge flush
```

#### Inspect status, export and SQLite

Workspace status shows the capture mode, dry-run state, ledger path, pending work, receipts, capture/delivery diagnostics and storage limits:

```sh
KIMCHI_BRIDGE_PROFILE=workspace kimchi-bridge status
```

Export pending activity as JSON Lines or CSV:

```sh
KIMCHI_BRIDGE_PROFILE=workspace kimchi-bridge export jsonl
KIMCHI_BRIDGE_PROFILE=workspace kimchi-bridge export csv
```

Only pending event bodies are exported. Acknowledged bodies leave the queue; compact receipts with body hashes and outcomes remain instead.

The default activity database is `~/.local/state/kimchi-bridge/workspace-activity/activity.sqlite`. `KIMCHI_BRIDGE_HOME` moves the whole state root. Inspect it read-only while clients are active:

```sh
sqlite3 -readonly ~/.local/state/kimchi-bridge/workspace-activity/activity.sqlite \
  "SELECT event_id, source, call_id, trajectory_id, CAST(body AS TEXT) FROM events ORDER BY created_at, rowid;"
```

#### Lifecycle, data and retention

Capture and delivery run as short-lived hook/sync commands, not a resident reporting daemon. Claude's native mod also schedules sync every 30 seconds while Claude Code is open. Final hooks normally run on shutdown; anything left pending survives in SQLite until a later hook, session, sync or explicit flush.

With full capture enabled, activity can include exact commands, arguments, file paths, old/new file contents, URLs, web results, stdout/stderr, provider text and errors. Unlike PR-cost reporting, full capture is not a metadata-only stream. Generic payloads are bounded at 64 KiB with UTF-8-safe truncation, completeness markers and SHA-256 hashes; private events omit these generic payloads entirely. Each serialized event is limited to 256 KiB.

Local maintenance runs from hooks, syncs and flushes. Completed Action preimages expire after seven days, receipts after 30 days, and the receipt cache holds at most 50,000 entries. Pending work is protected from pruning. Pending bodies have a 64 MiB budget, Action bodies have a preferred 64 MiB reclamation budget, and the main SQLite page count is capped at 256 MiB; exceeding capture capacity produces visible backpressure diagnostics instead of partially recording a preimage.

### Start new work

All prompts in a session count as one piece of work. To start a new one, begin a prompt with `New work:` and a title:

```text
New work: Add retries to uploads
```

The title is uploaded, so keep private details out of it.

To continue the same work in another session, or in the other client, have the agent save its plan as a Markdown file in `plans/` or `.plans/`. Then mention the file's path in your prompt. This works while the file matches a version the agent saved.

## How it works

Claude Code and Codex hooks run the plugins' code on Kimchi's own runtime (`BUN_BE_BUN=1 kimchi`), or on the standalone binary when Kimchi is not installed. Neither loads the project's `.env` or `bunfig.toml`. The code records the token usage of each model request, read from the client's transcripts, and each tool call with its outcome. It also keeps copies of the files each tool works on, from before and after the call. Commits the agent makes in its shell are recorded as Git makes them, through Git's trace variables: Claude Code gets them from a session hook, and Codex from a marked `[shell_environment_policy.set]` block that the installer adds to `~/.codex/config.toml` and removes on uninstall. Commits you make from the agent's edits are matched by their file changes. It then asks `gh` or `glab` which pull requests contain those commits: right after each commit, then less often as it ages, for up to 32 days. It doesn't change prompts or replies, and if recording fails, your session carries on.

Records are saved in SQLite databases under `~/.local/state/kimchi-bridge`, one for each account. The plugins keep no key: they read Kimchi's sign-in each time they upload. File copies never leave your machine. While recording is on, copies older than seven days are deleted.

A background sync uploads new records to the Kimchi API when a session starts, after each turn and every 30 seconds while Claude Code is open. Records that fail to upload stay queued for the next sync. Nothing runs while the clients are closed.

Uploads contain IDs, timestamps, token counts, model names, tool names and outcomes, commit IDs, repository names, pull request numbers, titles and links, `New work:` titles, and issue keys found in titles and branch names. They don't contain prompts, replies, code, file contents, file paths, or tool inputs and outputs.

Kimchi prices the usage and shows the cost of each pull request in the Kimchi console, under Reporting → PR costs.

### Example records

`kimchi-bridge export jsonl` prints your records one per line, as they are uploaded. The examples below come from a Claude Code session that started new work, edited a file, committed it and opened a pull request. The repository and values are made up, and IDs are shortened.

Every record has the same envelope:

```json
{
  "id": "0f6c2a1e-…",
  "entityId": "a9a247a0-…",
  "revision": "1",
  "source": "claude-code",
  "sourceVersion": "2.1.311",
  "deviceId": "233dad79-…",
  "observeTime": "2026-10-27T10:16:00.277Z",
  "workId": "30918956-…",
  "sessionId": "68765adc-…",
  "turnId": "b3cd3558-…"
}
```

It adds one field that says what it records. The prompt `New work: Add retries to uploads` records:

```json
"work": { "title": "Add retries to uploads", "reason": "explicit_new_work", "quality": "confirmed" }
```

Each model request records its token counts. Kimchi prices them from the model, provider, service tier and region:

```json
"usage": {
  "channel": "transcript",
  "requestId": "req_011C…",
  "responseId": "msg_01Hk…",
  "schema": "anthropic-messages-v1",
  "counterScope": "request",
  "observedRoute": "provider-api",
  "reportedModel": "claude-opus-5-5",
  "actualModel": "claude-opus-5-5",
  "provider": "anthropic",
  "serviceTier": "standard",
  "region": "global",
  "billingBasis": "unknown",
  "correlation": "native_transcript_prompt",
  "raw": {
    "inputTokens": "1840",
    "outputTokens": "412",
    "cacheReadTokens": "35210",
    "cacheWriteTokens": "2048",
    "cacheWrites": [{ "ttlSeconds": 300, "tokens": "2048" }]
  },
  "attemptsComplete": false,
  "stopReason": "tool_use"
}
```

A Codex request has `"provider": "openai"`, `"schema": "openai-responses-v1"`, `reasoningTokens` among the counts, and `"serviceTier": "default"`, or `"priority"` in Fast mode. Codex's transcript has no request ID or region.

Once the commit is in a pull request, `gh` or `glab` supplies the pull request:

```json
"repository": { "provider": "github", "host": "github.com", "id": "731942", "name": "lumbrook/checkout" },
"pullRequest": {
  "id": "2290415873",
  "number": 128,
  "uri": "https://github.com/lumbrook/checkout/pull/128",
  "state": "merged",
  "createTime": "2026-10-27T11:02:10Z",
  "closeTime": "2026-10-27T15:40:02Z",
  "mergeTime": "2026-10-27T15:40:02Z",
  "mergeCommitId": "5be0e1c4…",
  "title": "PAY-412: Add retries to uploads",
  "issueKeys": [{ "key": "PAY-412", "source": "title" }]
}
```

Other records connect the request to the commit, or count what couldn't be measured:

| Record | Example |
| --- | --- |
| Tool call | `"tool": { "callId": "toolu_01…", "name": "Edit", "requestEntityId": "cab71c15-…", "category": "edit", "outcome": "completed" }` |
| File change | `"file": { "fileId": "7d1e…", "toolCallId": "toolu_01…", "beforeRevision": "41a8…", "afterRevision": "c09f…", "operation": "modified", "quality": "tool_observed" }` |
| Commit | `"commit": { "id": "9f3b2c7d…", "parents": ["e41d0a6b…"], "quality": "confirmed" }` |
| Link | `"link": { "fromKind": "work", "fromId": "30918956-…", "toKind": "commit", "toId": "9f3b2c7d…", "quality": "confirmed", "reason": "exact_blob_transition" }` |
| Coverage | `"coverage": { "code": "native_auxiliary_usage_coverage_unknown", "count": "1" }` counts what the client didn't expose, so a report can show it is incomplete. |

`fileId`, `beforeRevision` and `afterRevision` are IDs. The file's path and contents stay on your machine.

## Repository layout

Shared code lives at the top of `src/`: the `kimchi-bridge` command in `cli.ts`, Kimchi's sign-in in `kimchi.ts`, local settings and session binding in `settings.ts`, and platform helpers in `platform.ts`. A plugin's code lives in its own folder under `src/`, its Claude Code and Codex files in `plugins/<plugin>/claude/` and `plugins/<plugin>/codex/`, and its OMP extension in `plugins/<plugin>/omp/`. The `kimchi-work` plugin uses `src/work/` and `plugins/kimchi-work/`.

The standalone binary carries the package that Kimchi's release ships: `pnpm gen` writes it to `.generated/install-assets.json`, and `pnpm test` and `pnpm typecheck` run `gen` first. `pnpm compile vX.Y.Z dist-bin/kimchi-bridge` builds the binary for this machine; a binary built without a version refuses to install. Pushing a `vX.Y.Z` or `vX.Y.Z-rc.N` tag runs `.github/workflows/release.yml`. It builds and signs the four binaries and drafts the release with them, their `checksums.txt`, the standalone `install.sh`, and Kimchi's `kimchi-bridge.tar.gz` and `SHA256SUMS`. The release goes live when you publish the draft.
