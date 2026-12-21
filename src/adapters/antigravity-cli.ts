/** Antigravity CLI (`agy`) 1.6.1 capture, from the per-conversation JSONL
 * transcript agy writes for hooks:
 *   ~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl
 * One JSON object per step: step_index, source, type, status, created_at, and
 * optionally content, model, token counts, tool_calls [{name, args}] and
 * exit_code. `transcript.jsonl` beside it JSON-encodes each tool argument, so
 * the `_full` file is preferred. The binary per-conversation SQLite store is
 * not read; see docs/ANTIGRAVITY_CLI_FORMAT.md.
 *
 * Capture runs from a global `Stop` hook (~/.gemini/config/hooks.json), whose
 * stdin carries conversationId, rootConversationId, cwd, workspacePaths and
 * transcriptPath, followed by a bounded tail worker for steps written after
 * the hook returns. Conversations whose workspace is not inside a git
 * repository are never recorded.
 */
import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findRepo, gitUserIdentity } from "annals";
import { appendEvents } from "../store.js";
import type { EventDraft } from "../schema.js";
import { packageVersion } from "./common.js";
import { crushSqliteBinary } from "./crush.js";
import { countUnrecognized, mergeCaptureResult, unrecognizedDraft, warnUnrecognized, type CaptureResult } from "./drift.js";
import { contextInjectionDraft, recordDraft, type RecordContext } from "./records.js";
import { runTailCapture, scheduleTailCapture } from "./tail.js";

type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const SOURCE = "antigravity-cli";
const FORMAT = "antigravity-cli-transcript/1";
const EPOCH = "1970-01-01T00:00:00.000Z";
/** Only finished steps are recorded, so a step's final content is what gets
 * stored. DONE is the status agy 1.6.1 writes; the others are its plausible
 * terminal spellings. */
const FINISHED = new Set(["DONE", "ERROR", "FAILED", "CANCELED", "CANCELLED", "INTERRUPTED"]);
/** Known unfinished statuses wait silently; any other status is reported as drift. */
const UNFINISHED = new Set(["RUNNING", "PENDING", "GENERATING", "STREAMING", "WAITING", "IN_PROGRESS", "EXECUTING", "QUEUED"]);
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
  const open = "<USER_REQUEST>", close = "</USER_REQUEST>";
  // The last closing tag: the person's own text may mention the tag itself.
  const start = content.indexOf(open), end = content.lastIndexOf(close);
  if (start < 0 || end < start + open.length) return { request: content, context: "" };
  const request = content.slice(start + open.length, end).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  return { request, context: (content.slice(0, start) + content.slice(end + close.length)).trim() };
}

/** Tool steps start with "Created At:" / "Completed At:" lines before the output. */
export function toolOutput(content: string): string {
  const lines = content.split("\n");
  while (lines.length && /^(Created|Completed) At: /.test(lines[0]!)) lines.shift();
  return lines.join("\n");
}

/** transcript.jsonl (not _full) stores each argument as a JSON-encoded string.
 * Arguments from transcript_full.jsonl are already plain values and pass through. */
function toolArgs(args: unknown, stringEncoded: boolean): unknown {
  if (!object(args)) return args ?? {};
  if (!stringEncoded) return args;
  return Object.fromEntries(Object.entries(args).map(([k, v]) => {
    if (typeof v === "string") { try { return [k, JSON.parse(v)]; } catch { /* keep the literal */ } }
    return [k, v];
  }));
}

export type TranscriptEntry = { value: unknown } | { malformed: string };

/** A malformed line is kept for drift unless it is the unterminated last line,
 * which agy may still be writing. */
export function parseAntigravityTranscript(text: string): TranscriptEntry[] {
  const lines = text.split("\n"), entries: TranscriptEntry[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try { entries.push({ value: JSON.parse(line) }); } catch { if (i < lines.length - 1) entries.push({ malformed: line }); }
  }
  return entries;
}

export interface DraftOptions {
  conversationId: string;
  /** transcript.jsonl encodes tool arguments as JSON strings. */
  stringEncodedArgs?: boolean;
}

/** Converts transcript entries to drafts. `unfinished` reports whether any step
 * is still in progress, so the caller can keep watching. */
export function antigravityDrafts(entries: TranscriptEntry[], options: DraftOptions, base: Omit<RecordContext, "occurredAt" | "seq" | "agent">, unrecognized: Record<string, number>): { drafts: EventDraft[]; unfinished: boolean } {
  const drafts: EventDraft[] = [];
  let unfinished = false;
  // Tool steps carry no call id or tool name; they answer the preceding
  // response's calls in order. The queue advances for every step, finished or
  // not, so a result's pairing never depends on when it was captured.
  let pending: { id: string; name: string }[] = [];
  for (const [position, entry] of entries.entries()) {
    const line = "value" in entry ? entry.value : entry.malformed;
    const index = object(line) && Number.isInteger(line.step_index) ? Number(line.step_index) : position;
    const ctx = (sub = 0, model?: unknown): RecordContext => ({ ...base, occurredAt: timestamp(object(line) ? line.created_at : undefined), seq: index * 1000 + sub,
      ...(typeof model === "string" && model ? { agent: { model } } : {}) });
    const unknown = (key: string) => {
      countUnrecognized(unrecognized, key);
      const c = ctx();
      drafts.push(unrecognizedDraft({ typeKey: key, line, occurredAt: c.occurredAt, source: SOURCE, sessionId: base.sessionId, seq: c.seq, version: base.version, rawFormat: FORMAT, conversationId: base.conversationId,
        ...(base.parentConversationId ? { parentConversationId: base.parentConversationId } : {}) }));
    };
    if (!("value" in entry)) { unknown("line/(invalid-json)"); continue; }
    if (!object(line) || typeof line.type !== "string") { unknown("line/(malformed)"); continue; }

    const status = typeof line.status === "string" ? line.status : undefined;
    const record = status === undefined || FINISHED.has(status);
    if (!record) {
      unfinished = true;
      // An unknown status is kept raw, so a later version can renormalize it.
      if (!UNFINISHED.has(status!)) unknown(`status/${status}`);
    }
    const content = typeof line.content === "string" ? line.content : undefined;
    const native = { native_step_index: index, native_type: line.type, native_source: line.source, native_status: status };
    switch (line.type) {
      case "USER_INPUT": {
        pending = [];
        if (!record) break;
        if (content === undefined) { unknown("USER_INPUT/(no content)"); break; }
        const { request, context } = splitUserInput(content);
        if (line.source === "USER_EXPLICIT") drafts.push(recordDraft(ctx(), "conversation_turn", "human", { ...native, role: "user", blocks: [{ type: "text", text: request }] }, line));
        else drafts.push(contextInjectionDraft(ctx(), "implicit_user_input", { ...native, blocks: [{ type: "text", text: request }] }, line));
        if (context) drafts.push(contextInjectionDraft(ctx(1), "harness_context", { ...native, blocks: [{ type: "text", text: context }] }, line));
        break;
      }
      case "PLANNER_RESPONSE": {
        const calls = Array.isArray(line.tool_calls) ? line.tool_calls : [];
        pending = calls.map((call, k) => ({ id: `${options.conversationId}:${index}:${k}`, name: object(call) && typeof call.name === "string" ? call.name : "unknown" }));
        if (!record) break;
        const blocks: unknown[] = [];
        if (content?.trim()) blocks.push({ type: "text", text: content });
        calls.forEach((call, k) => blocks.push({ type: "tool_use", id: pending[k]!.id, name: pending[k]!.name, input: toolArgs(object(call) ? call.args : undefined, !!options.stringEncodedArgs) }));
        const usage = Object.fromEntries(["input_tokens", "cache_read_tokens", "output_tokens"].filter(key => typeof line[key] === "number").map(key => [key, line[key]]));
        if (!blocks.length) { drafts.push(recordDraft(ctx(0, line.model), "activity", "agent", { ...native, activity_type: "empty_response", usage }, line)); break; }
        drafts.push(recordDraft(ctx(0, line.model), "conversation_turn", "agent", { ...native, role: "assistant", ...(Object.keys(usage).length ? { usage } : {}), blocks }, line));
        break;
      }
      case "GENERIC": {
        const call = pending.shift();
        if (!record) break;
        const output = toolOutput(content ?? "");
        const isError = typeof line.exit_code === "number" ? line.exit_code !== 0 : undefined;
        if (!call) {
          drafts.push(recordDraft(ctx(), "activity", "system", { ...native, activity_type: "tool_output", ...(isError !== undefined ? { exit_code: line.exit_code } : {}), blocks: [{ type: "text", text: output }] }, line));
          break;
        }
        drafts.push(recordDraft(ctx(), "conversation_turn", "system", { ...native, role: "tool", blocks: [{ type: "tool_result", tool_use_id: call.id, name: call.name, content: output, ...(isError !== undefined ? { is_error: isError } : {}) }] }, line));
        break;
      }
      case "SYSTEM_MESSAGE":
        if (record) drafts.push(contextInjectionDraft(ctx(), "system_message", { ...native, blocks: [{ type: "text", text: content ?? "" }] }, line));
        break;
      default:
        if (record) unknown(`type/${line.type}`);
    }
  }
  return { drafts, unfinished };
}

const LAYOUT = /[\\/]brain[\\/]([^\\/]+)[\\/]\.system_generated[\\/]logs[\\/]transcript(?:_full)?\.jsonl$/;

/** <agy home>/brain/<conversation-id>/.system_generated/logs/transcript(_full).jsonl */
export function transcriptLayout(path: string): { conversationId: string; home: string } | undefined {
  const full = resolve(path), match = LAYOUT.exec(full);
  return match ? { conversationId: match[1]!, home: resolve(full, "..", "..", "..", "..", "..") } : undefined;
}

/** transcript.jsonl and transcript_full.jsonl describe the same steps with
 * differently encoded arguments; reading one file keeps captures comparable. */
async function preferFullTranscript(path: string): Promise<string> {
  if (basename(path) !== "transcript.jsonl") return path;
  const full = join(dirname(path), "transcript_full.jsonl");
  return (await stat(full).then(() => true, () => false)) ? full : path;
}

async function rootFromSummaries(id: string, home: string): Promise<string | undefined> {
  const all = await summaries(home);
  if (!all.some(s => s.id === id)) return undefined;
  return rootOf(id, new Map(all.map(s => [s.id, s.parent])));
}

export interface AntigravityCapture extends CaptureResult {
  /** A step was still in progress; a later capture will record it. */
  unfinished: boolean;
}

/** `rootConversationId` links a subagent to the top of its conversation tree.
 * The hook, the tail worker and --all all pass the root, never the immediate
 * parent, because stream.parent is part of an event's identity. */
export async function captureAntigravityTranscript(path: string, cwd: string, conv?: { conversationId?: string; rootConversationId?: string }): Promise<AntigravityCapture> {
  const repo = await findRepo(cwd);
  if (!repo) throw new Error("not inside a git repository");
  path = await preferFullTranscript(path);
  let conversationId = conv?.conversationId, rootId = conv?.rootConversationId;
  if (!conversationId) {
    // A path given by hand (`cledger capture antigravity-cli --transcript`):
    // the id comes from agy's layout, and a subagent's root from the summary
    // index, so these events match the ones the hook records.
    const layout = transcriptLayout(path);
    if (!layout) throw new Error(`expected an agy transcript at <agy home>/brain/<conversation-id>/.system_generated/logs/transcript_full.jsonl, got ${path}`);
    conversationId = layout.conversationId;
    rootId ??= await rootFromSummaries(conversationId, layout.home).catch(() => undefined);
  }
  let text: string;
  try { text = await readFile(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...empty(), unfinished: false };
    throw error;
  }
  const root = rootId && rootId !== conversationId ? rootId : undefined;
  const result = empty();
  const { drafts, unfinished } = antigravityDrafts(parseAntigravityTranscript(text), { conversationId, stringEncodedArgs: basename(path) === "transcript.jsonl" }, {
    source: SOURCE, sessionId: conversationId, conversationId: `${SOURCE}:${conversationId}`, version: packageVersion(), rawFormat: FORMAT,
    identity: await gitUserIdentity(repo), ...(root ? { parentConversationId: `${SOURCE}:${root}` } : {}),
  }, result.unrecognized);
  const append = await appendEvents(repo, drafts);
  result.appended = append.appended.length;
  result.deduped = append.deduped;
  warnUnrecognized(SOURCE, result.unrecognized);
  return { ...result, unfinished };
}

interface Summary { id: string; workspaces: string[]; parent?: string }

async function summaries(home: string): Promise<Summary[]> {
  const db = join(home, "conversation_summaries.db");
  try { await stat(db); } catch { return []; }
  const binary = await crushSqliteBinary();
  const out = await new Promise<string>((done, reject) => {
    const child = spawn(binary, ["-readonly", "-json", "-cmd", ".timeout 2000", db,
      "PRAGMA query_only=ON; SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries;"], { stdio: ["ignore", "pipe", "pipe"] });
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
    const workspaces: string[] = [];
    for (const uri of Array.isArray(uris) ? uris : []) {
      if (typeof uri !== "string") continue;
      try { workspaces.push(uri.startsWith("file:") ? fileURLToPath(uri) : uri); } catch { /* skip a malformed URI, keep the rest */ }
    }
    return { id: String(r.conversation_id), workspaces, ...(typeof r.parent_conversation_id === "string" && r.parent_conversation_id ? { parent: r.parent_conversation_id } : {}) };
  });
}

/** Walk parent links to the top-level conversation (agy's rootConversationId). */
export function rootOf(id: string, parents: Map<string, string | undefined>): string {
  let current = id;
  const seen = new Set<string>();
  for (;;) {
    const parent = parents.get(current);
    if (!parent || seen.has(parent)) return current;
    seen.add(current);
    current = parent;
  }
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
  const all = await summaries(home), index = new Map(all.map(s => [s.id, s]));
  const parents = new Map(all.map(s => [s.id, s.parent]));
  for (const id of ids.sort()) {
    const summary = index.get(id);
    if (!summary) continue;
    const workspaces = await Promise.all(summary.workspaces.map(canonical));
    if (!workspaces.some(w => inside(w, root))) continue;
    mergeCaptureResult(total, await captureAntigravityTranscript(antigravityTranscriptPath(id, home), repo.root, { conversationId: id, rootConversationId: rootOf(id, parents) }));
  }
  return total;
}

/** The workspace decides the repository, as it does for --all; cwd is the fallback. */
async function hookRepoDirectory(p: Obj): Promise<string | undefined> {
  const candidates = [...(Array.isArray(p.workspacePaths) ? p.workspacePaths : []), p.cwd].filter((w): w is string => typeof w === "string" && !!w);
  for (const candidate of candidates) if (await findRepo(candidate)) return candidate;
  return undefined;
}

/** `Stop` hook entry point. Never throws: a failing hook must not disturb agy. */
export async function runAntigravityHook(input: string): Promise<void> {
  try {
    const p = JSON.parse(input) as Obj;
    const conversationId = typeof p.conversationId === "string" ? p.conversationId : undefined;
    if (!conversationId) return;
    const cwd = await hookRepoDirectory(p);
    if (!cwd) return; // outside git: by design, nothing is recorded
    const path = await preferFullTranscript(typeof p.transcriptPath === "string" && p.transcriptPath
      ? p.transcriptPath.replace(/^~(?=\/)/, homedir()) : antigravityTranscriptPath(conversationId));
    const root = typeof p.rootConversationId === "string" && p.rootConversationId ? p.rootConversationId : conversationId;
    await captureAntigravityTranscript(path, cwd, { conversationId, rootConversationId: root });
    // Steps can land after Stop returns (a final response, a background
    // command); a bounded worker keeps capturing until the file settles.
    await scheduleTailCapture(path, cwd, SOURCE, fileURLToPath(import.meta.url), [conversationId, root]);
  } catch (error) {
    process.stderr.write(`cledger: antigravity-cli hook error: ${String(error)}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "--cledger-tail") {
  const [path, cwd, lock, status, conversationId, root] = process.argv.slice(3);
  if (!path || !cwd || !lock || !status || !conversationId || !root) throw new Error("Missing Antigravity tail worker arguments");
  // runTailCapture stops once the fingerprint is unchanged for 1 s. While a
  // step is unfinished the fingerprint also ticks every 500 ms, so the worker
  // stays alive until the step completes, for up to a minute; a step still
  // running after that is left for the next Stop or --all. Captures run only
  // when the file itself changed.
  let unfinished = true, captured = "";
  const fileState = async () => { const info = await stat(path).catch(() => undefined); return info ? `${info.size}:${info.mtimeMs}` : "missing"; };
  await runTailCapture(lock, status, SOURCE, async () => {
    const file = await fileState();
    return unfinished ? `${file}:${Math.floor(Date.now() / 500)}` : file;
  }, async () => {
    const file = await fileState();
    if (file === captured) return;
    captured = file;
    unfinished = (await captureAntigravityTranscript(path, cwd, { conversationId, rootConversationId: root })).unfinished;
  }, { softMs: 60_000, hardMs: 65_000 });
}
