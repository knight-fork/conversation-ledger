/** Antigravity CLI (`agy`) 1.6.1 capture, from the per-conversation JSONL
 * transcript agy writes for hooks:
 *   ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl
 * One JSON object per step: step_index, source, type, status, created_at, and
 * optionally content, model, token counts, tool_calls [{name, args}] and
 * exit_code. `transcript.jsonl` beside it stringifies tool arguments, so the
 * `_full` file is preferred. The binary per-conversation SQLite store is not
 * read; see docs/ANTIGRAVITY_CLI_FORMAT.md.
 *
 * Capture runs from a global `Stop` hook (~/.gemini/config/hooks.json), whose
 * stdin carries conversationId, rootConversationId, cwd, workspacePaths and
 * transcriptPath. Conversations whose workspace is not inside a git
 * repository are never recorded.
 */
import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { findRepo, gitUserIdentity } from "annals";
import { appendEvents } from "../store.js";
import type { EventDraft } from "../schema.js";
import { packageVersion } from "./common.js";
import { crushSqliteBinary } from "./crush.js";
import { countUnrecognized, mergeCaptureResult, unrecognizedDraft, warnUnrecognized, type CaptureResult } from "./drift.js";
import { contextInjectionDraft, recordDraft, type RecordContext } from "./records.js";

type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const SOURCE = "antigravity-cli";
const FORMAT = "antigravity-cli-transcript/1";
const EPOCH = "1970-01-01T00:00:00.000Z";
/** Steps still running are left for a later capture, so their final content is what gets recorded. */
const IN_PROGRESS = new Set(["RUNNING", "PENDING", "GENERATING", "STREAMING", "WAITING"]);
const empty = (): CaptureResult => ({ appended: 0, deduped: 0, unrecognized: {} });

export function antigravityHome(): string {
  return process.env["CLEDGER_ANTIGRAVITY_CLI_HOME"] || join(homedir(), ".gemini", "antigravity-cli");
}

export function antigravityTranscriptPath(conversationId: string, home = antigravityHome()): string {
  return join(home, "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
}

function timestamp(v: unknown): string {
  if (typeof v !== "string") return EPOCH;
  const date = new Date(v);
  return Number.isNaN(date.getTime()) ? EPOCH : date.toISOString();
}

/** `<USER_REQUEST>` is what the person typed; the rest is harness context
 * (local time, setting changes) that agy adds around it. */
export function splitUserInput(content: string): { request: string; context: string } {
  const match = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/.exec(content);
  if (!match) return { request: content, context: "" };
  return { request: match[1]!, context: content.replace(match[0], "").trim() };
}

/** Tool steps start with "Created At:" / "Completed At:" lines before the output. */
export function toolOutput(content: string): string {
  const lines = content.split("\n");
  while (lines.length && /^(Created|Completed) At: /.test(lines[0]!)) lines.shift();
  return lines.join("\n");
}

function toolArgs(args: unknown): unknown {
  if (!object(args)) return args ?? {};
  // transcript.jsonl (not _full) stores each argument as a JSON-encoded string.
  return Object.fromEntries(Object.entries(args).map(([k, v]) => {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try { return [k, JSON.parse(v)]; } catch { /* keep the literal */ }
    }
    return [k, v];
  }));
}

export function parseAntigravityTranscript(text: string): { lines: unknown[]; malformed: number } {
  const lines: unknown[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { lines.push(JSON.parse(line)); } catch { malformed++; }
  }
  return { lines, malformed };
}

export interface AntigravityConversation {
  conversationId: string;
  rootConversationId?: string;
}

export function antigravityDrafts(lines: unknown[], conv: AntigravityConversation, base: Omit<RecordContext, "occurredAt" | "seq" | "agent">, unrecognized: Record<string, number>): EventDraft[] {
  const drafts: EventDraft[] = [];
  // Tool steps carry no call id or tool name; they answer the preceding
  // response's calls in order.
  let pending: { id: string; name: string }[] = [];
  for (const [position, line] of lines.entries()) {
    const index = object(line) && Number.isInteger(line.step_index) ? Number(line.step_index) : position;
    const ctx = (sub = 0, model?: unknown): RecordContext => ({ ...base, occurredAt: timestamp(object(line) ? line.created_at : undefined), seq: index * 1000 + sub,
      ...(typeof model === "string" && model ? { agent: { model } } : {}) });
    const unknown = (key: string) => {
      countUnrecognized(unrecognized, key);
      const c = ctx();
      drafts.push(unrecognizedDraft({ typeKey: key, line, occurredAt: c.occurredAt, source: SOURCE, sessionId: base.sessionId, seq: c.seq, version: base.version, rawFormat: FORMAT, conversationId: base.conversationId,
        ...(base.parentConversationId ? { parentConversationId: base.parentConversationId } : {}) }));
    };
    if (!object(line) || typeof line.type !== "string") { unknown("line/(malformed)"); continue; }
    if (typeof line.status === "string" && IN_PROGRESS.has(line.status)) continue;
    const content = typeof line.content === "string" ? line.content : undefined;
    const native = { native_step_index: index, native_type: line.type, native_source: line.source, native_status: line.status };
    switch (line.type) {
      case "USER_INPUT": {
        if (content === undefined) { unknown("USER_INPUT/(no content)"); break; }
        const { request, context } = splitUserInput(content);
        const human = line.source === "USER_EXPLICIT";
        if (human) drafts.push(recordDraft(ctx(), "conversation_turn", "human", { ...native, role: "user", blocks: [{ type: "text", text: request }] }, line));
        else drafts.push(contextInjectionDraft(ctx(), "implicit_user_input", { ...native, blocks: [{ type: "text", text: request }] }, line));
        if (context) drafts.push(contextInjectionDraft(ctx(1), "harness_context", { ...native, blocks: [{ type: "text", text: context }] }, line));
        pending = [];
        break;
      }
      case "PLANNER_RESPONSE": {
        const calls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
        pending = calls.map((call, k) => ({ id: `${conv.conversationId}:${index}:${k}`, name: object(call) && typeof call.name === "string" ? call.name : "unknown" }));
        const blocks: unknown[] = [];
        if (content?.trim()) blocks.push({ type: "text", text: content });
        calls.forEach((call, k) => blocks.push({ type: "tool_use", id: pending[k]!.id, name: pending[k]!.name, input: toolArgs(object(call) ? call.args : undefined) }));
        const usage = Object.fromEntries(["input_tokens", "cache_read_tokens", "output_tokens"].filter(key => typeof line[key] === "number").map(key => [key, line[key]]));
        if (!blocks.length) { drafts.push(recordDraft(ctx(0, line.model), "activity", "agent", { ...native, activity_type: "empty_response", usage }, line)); break; }
        drafts.push(recordDraft(ctx(0, line.model), "conversation_turn", "agent", { ...native, role: "assistant", ...(Object.keys(usage).length ? { usage } : {}), blocks }, line));
        break;
      }
      case "GENERIC": {
        const output = toolOutput(content ?? "");
        const call = pending.shift();
        const isError = typeof line.exit_code === "number" ? line.exit_code !== 0 : undefined;
        if (!call) {
          drafts.push(recordDraft(ctx(), "activity", "system", { ...native, activity_type: "tool_output", ...(isError !== undefined ? { exit_code: line.exit_code } : {}), blocks: [{ type: "text", text: output }] }, line));
          break;
        }
        drafts.push(recordDraft(ctx(), "conversation_turn", "system", { ...native, role: "tool", blocks: [{ type: "tool_result", tool_use_id: call.id, name: call.name, content: output, ...(isError !== undefined ? { is_error: isError } : {}) }] }, line));
        break;
      }
      case "SYSTEM_MESSAGE":
        drafts.push(contextInjectionDraft(ctx(), "system_message", { ...native, blocks: [{ type: "text", text: content ?? "" }] }, line));
        break;
      default:
        unknown(`type/${line.type}`);
    }
  }
  return drafts;
}

/** The conversation id is the brain directory name: brain/<id>/.system_generated/logs/<file>. */
function conversationIdFromPath(path: string): string {
  return basename(dirname(dirname(dirname(path))));
}

export async function captureAntigravityTranscript(path: string, cwd: string, conv?: Partial<AntigravityConversation>): Promise<CaptureResult> {
  const repo = await findRepo(cwd);
  if (!repo) throw new Error("not inside a git repository");
  let text: string;
  try { text = await readFile(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
    throw error;
  }
  const conversationId = conv?.conversationId || conversationIdFromPath(path);
  const root = conv?.rootConversationId && conv.rootConversationId !== conversationId ? conv.rootConversationId : undefined;
  const result = empty();
  const { lines, malformed } = parseAntigravityTranscript(text);
  for (let i = 0; i < malformed; i++) countUnrecognized(result.unrecognized, "line/(invalid-json)");
  const drafts = antigravityDrafts(lines, { conversationId, ...(root ? { rootConversationId: root } : {}) }, {
    source: SOURCE, sessionId: conversationId, conversationId: `${SOURCE}:${conversationId}`, version: packageVersion(), rawFormat: FORMAT,
    identity: await gitUserIdentity(repo), ...(root ? { parentConversationId: `${SOURCE}:${root}` } : {}),
  }, result.unrecognized);
  const append = await appendEvents(repo, drafts);
  result.appended = append.appended.length;
  result.deduped = append.deduped;
  warnUnrecognized(SOURCE, result.unrecognized);
  return result;
}

async function summaries(home: string): Promise<{ id: string; workspaces: string[]; parent?: string }[]> {
  const db = join(home, "conversation_summaries.db");
  try { await stat(db); } catch { return []; }
  const binary = await crushSqliteBinary();
  const out = await new Promise<string>((done, reject) => {
    const child = spawn(binary, ["-readonly", "-json", "-cmd", ".timeout 2000", db,
      "PRAGMA query_only=ON; SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries;"], { stdio: ["ignore", "pipe", "pipe"] });
    let text = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.stdout.on("data", c => { text += c.toString(); });
    child.stderr.on("data", c => { err = (err + c.toString()).slice(-2000); });
    child.once("error", e => { clearTimeout(timer); reject(new Error(`Antigravity capture --all needs the sqlite3 executable: ${e.message}`)); });
    child.once("close", code => { clearTimeout(timer); code === 0 ? done(text) : reject(new Error(`Antigravity summary query failed (${code}): ${err}${code === 14 ? "; macOS's sqlite3 cannot open agy's live WAL database read-only: brew install sqlite, or set CLEDGER_SQLITE_BINARY" : ""}`)); });
  });
  const rows = out.trim() ? JSON.parse(out) as unknown[] : [];
  return rows.filter(object).filter(r => typeof r.conversation_id === "string").map(r => {
    let uris: unknown = [];
    try { uris = JSON.parse(String(r.workspace_uris ?? "[]")); } catch { /* none */ }
    const workspaces = (Array.isArray(uris) ? uris : []).filter((u): u is string => typeof u === "string")
      .map(u => u.startsWith("file://") ? decodeURIComponent(new URL(u).pathname) : u);
    return { id: String(r.conversation_id), workspaces, ...(typeof r.parent_conversation_id === "string" && r.parent_conversation_id ? { parent: r.parent_conversation_id } : {}) };
  });
}

const canonical = (p: string) => realpath(p).catch(() => resolve(p));
const inside = (child: string, root: string) => child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);

/** Backfill every conversation whose workspace lies in this checkout. */
export async function captureAntigravityAll(cwd: string, home = antigravityHome()): Promise<CaptureResult> {
  const repo = await findRepo(cwd);
  if (!repo) throw new Error("not inside a git repository");
  const root = await canonical(repo.root), total = empty();
  let ids: string[];
  try { ids = await readdir(join(home, "brain")); } catch { return total; }
  const index = new Map((await summaries(home)).map(s => [s.id, s]));
  for (const id of ids.sort()) {
    const summary = index.get(id);
    if (!summary) continue;
    const workspaces = await Promise.all(summary.workspaces.map(canonical));
    if (!workspaces.some(w => inside(w, root))) continue;
    mergeCaptureResult(total, await captureAntigravityTranscript(antigravityTranscriptPath(id, home), repo.root, { conversationId: id, ...(summary.parent ? { rootConversationId: summary.parent } : {}) }));
  }
  return total;
}

/** `Stop` hook entry point. Never throws: a failing hook must not disturb agy. */
export async function runAntigravityHook(input: string): Promise<void> {
  try {
    const p = JSON.parse(input) as Obj;
    const workspace = Array.isArray(p.workspacePaths) ? p.workspacePaths.find((w): w is string => typeof w === "string" && !!w) : undefined;
    const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : workspace;
    const conversationId = typeof p.conversationId === "string" ? p.conversationId : undefined;
    if (!cwd || !conversationId) return;
    if (!(await findRepo(cwd))) return; // outside git: by design, nothing is recorded
    const path = typeof p.transcriptPath === "string" && p.transcriptPath
      ? p.transcriptPath.replace(/^~(?=\/)/, homedir()) : antigravityTranscriptPath(conversationId);
    await captureAntigravityTranscript(path, cwd, { conversationId, ...(typeof p.rootConversationId === "string" ? { rootConversationId: p.rootConversationId } : {}) });
  } catch (error) {
    process.stderr.write(`cledger: antigravity-cli hook error: ${String(error)}\n`);
  }
}
