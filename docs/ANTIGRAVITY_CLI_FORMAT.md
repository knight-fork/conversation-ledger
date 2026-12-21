# Antigravity CLI (`agy`) native storage

Notes behind the `antigravity-cli` capture adapter (`src/adapters/antigravity-cli.ts`).
The adapter reads the JSONL transcript described first; the SQLite store below
was mapped first and is kept as reference. Observed on
**agy 1.6.1** (macOS, Homebrew cask `antigravity-cli`) on 2026-12-21, from a
synthetic two-turn conversation with known marker strings. The format is
undocumented. Treat every field number below as version-specific and re-check
it when the pinned agy version changes.

## Transcript JSONL (what the adapter reads)

agy writes `brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl`
(and `transcript.jsonl`, whose tool arguments are JSON-encoded strings). One
object per step:

| Field | Notes |
|---|---|
| `step_index` | position in the conversation |
| `source` | `USER_EXPLICIT`, `MODEL`, `SYSTEM` |
| `type` | `USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC` (a tool's result), `SYSTEM_MESSAGE` |
| `status` | `DONE` when finished; running steps are captured later |
| `created_at` | ISO time, second precision |
| `content` | `USER_INPUT`: `<USER_REQUEST>…</USER_REQUEST>` followed by harness sections such as `<ADDITIONAL_METADATA>`. `GENERIC`: `Created At:` / `Completed At:` lines, then the output. |
| `tool_calls` | on `PLANNER_RESPONSE`: `[{name, args}]`, with no call id |
| `model`, `input_tokens`, `cache_read_tokens`, `output_tokens` | on `PLANNER_RESPONSE` |
| `exit_code` | on `GENERIC` steps from `run_command` |

`GENERIC` steps answer the preceding response's `tool_calls` in order, so the
adapter pairs them by position and gives each call the id
`<conversation-id>:<step_index>:<n>`.

## Stop hook

agy loads `~/.gemini/config/hooks.json` (and `.agents/hooks.json` in a
workspace), shaped `{ "<hook name>": { "Stop": [{ "type": "command",
"command": "…", "timeout": 120 }] } }`. There is no session-end event. Stop's
stdin, as observed: `conversationId`, `rootConversationId` (differs for
subagents), `cwd`, `workspacePaths`, `transcriptPath` (absolute, pointing at
`transcript_full.jsonl`), `modelName`, `lastUserInput`, `hookEventName`,
`terminationReason`, `fullyIdle`, `continuationActive`, `executionNum`,
`error`, `artifactDirectoryPath`. A hook that exits 0 with no output does not
affect the agent. `cledger install antigravity-cli` adds a `cledger` entry
and leaves other hooks in the file alone.

## Where things live (reference: SQLite store, not read by the adapter)

All paths are under `~/.gemini/antigravity-cli/`.

| Path | Contents |
|---|---|
| `conversations/<conversation-id>.db` | One SQLite database per conversation (WAL mode, `user_version` 1). The conversation id is a UUID, the same one `agy --conversation <id>` resumes. |
| `conversation_summaries.db` | Index across conversations. The `conversation_summaries` table has `conversation_id`, `title`, `step_count`, `last_modified_time`, `workspace_uris` (JSON array of `file://` URIs), `status`, `parent_conversation_id` and `nesting_depth` (subagents are > 0), and `last_user_input_time`. |
| `history.jsonl` | Prompt history, one JSON object per line: `display`, `timestamp`, `workspace`, `type`. |
| `brain/<conversation-id>/` | Agent scratch files, for example command output. |

Resuming a conversation (`agy --conversation <id>`) appends to the same
`.db` file. It does not create a new one.

## Per-conversation database

Tables: `steps`, `trajectory_meta`, `trajectory_metadata_blob`,
`gen_metadata`, `executor_metadata`, `parent_references`,
`battle_mode_infos`.

- `trajectory_meta` has one row with `trajectory_id`, `cascade_id` (the
  conversation id), `trajectory_type` and `source`.
- `trajectory_metadata_blob.data` (protobuf) contains the workspace as a
  `file://` URI. `conversation_summaries.workspace_uris` has the same
  information and is easier to read.
- `steps` has one row per step, ordered by `idx`. The columns are `idx`,
  `step_type`, `status`, `has_subtrajectory`, `metadata`, `error_details`,
  `permissions`, `task_details`, `render_info`, `step_payload` and
  `step_format`. Everything needed for capture is in `step_payload`, a
  protobuf message stored uncompressed and unencrypted.

## `step_payload` fields

Common to every step:

| Field | Meaning |
|---|---|
| `1` | step type (same value as the `step_type` column) |
| `4` | status (`3` = done) |
| `5.1` | step creation time, `{1: seconds, 2: nanos}` |
| `5.12` | id shared by the steps of one turn |
| `5.20.1` | trajectory id |
| `5.20.2` | position within the trajectory |
| `5.20.4` | conversation id |

### Type 14: user input

| Field | Meaning |
|---|---|
| `19.2` | the user's message text |
| `19.3.1` | the same text again, as an input item |
| `19.12` | run configuration: tools, skills and agent settings. It is large and not part of the visible conversation. |

### Type 15: model response

| Field | Meaning |
|---|---|
| `20.1` | visible response text (absent when the step only calls tools) |
| `20.8` | the same text again |
| `20.7` | a tool call, repeated per call: `1` call id, `2` tool name (`read_file`, `run_command`, …), `3` arguments as a JSON string |
| `20.14.2.1` | opaque bytes, probably signed or encrypted reasoning. They are not human-readable. |
| `5.9` | generation details: `2` input tokens, `3` output tokens, `7` response id |

### Type 132: tool execution

| Field | Meaning |
|---|---|
| `5.4` | the tool call being executed, with the same `1`/`2`/`3` layout as `20.7` |
| `140.1` | arguments as repeated `{1: name, 2: value}` |
| `140.2.1` | the result text the model saw. For `run_command` it reads "...and output:\n<stdout>", with `\r\n` line endings. |
| `140.2.3.10.3` | for `run_command`: `1` command line, `2` cwd, `3` exit code, `4` raw output |
| `140.2.6.1` | type URL of the structured result, for example `type.googleapis.com/exa.cortex.core.tools.ReadFile` or `...RunCommand` |
| `5.34.4` | how the call was approved, for example `auto_approve` |

### Type 101: system message

`114.1` holds a rendered system notice, for example "[Notice] All your
subagents and background tasks have been stopped due to server restart."
`114.4.3` is the sender (`system`). This is not something the user said, so
capture it as a system or state event, not as a turn.

## What the adapter records

The adapter maps transcript steps, not the SQLite payloads above:

| Transcript step | cledger |
|---|---|
| `USER_INPUT` from `USER_EXPLICIT` | human `conversation_turn` (the `<USER_REQUEST>` text) plus a `harness_context` injection for the rest |
| `USER_INPUT` from any other source | `implicit_user_input` injection |
| `PLANNER_RESPONSE` | agent `conversation_turn`: text, `tool_use` blocks, model, token usage |
| `GENERIC` | `tool_result` turn for the next unanswered call of the preceding response; `is_error` from `exit_code` |
| `SYSTEM_MESSAGE` | `system_message` injection |
| anything else, or a non-JSON line | `unrecognized`, raw kept |

Only finished steps are recorded (`DONE` in agy 1.6.1). Unfinished steps
still advance tool-call pairing, so a result is always paired by position, and
a bounded tail worker started by the hook records steps that finish after
Stop. `cledger capture antigravity-cli --all` picks up anything still left.

Session id: the conversation id. The repository is chosen from the hook's
`workspacePaths` (then `cwd`); `--all` uses `workspace_uris`. A subagent's
`stream.parent` is always the root of its tree (`rootConversationId` in the
hook, the top of the `parent_conversation_id` chain in `--all`), because the
parent is part of an event's identity.

Opaque reasoning (`step_payload` field `20.14` in SQLite) is not in the
transcript and is not captured.

## Fixtures

The probe database contains local paths, account-level session ids and the
full agent configuration in `19.12`. Do not commit it. Tests build their
transcripts from synthetic lines with the shapes listed above.
