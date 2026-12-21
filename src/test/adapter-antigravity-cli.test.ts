import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { antigravityTranscriptPath, captureAntigravityAll, captureAntigravityTranscript, runAntigravityHook, splitUserInput, toolOutput } from "../adapters/antigravity-cli.js";
import { installAntigravityCli } from "../install.js";
import { readEvents } from "../store.js";
import { cleanupRepo, makeCommit, makeTempRepo } from "./helpers.js";

const c = (e: { content: unknown }) => e.content as Record<string, any>;
const at = (s: number) => `2026-12-21T17:11:${String(s).padStart(2, "0")}Z`;
// Shapes observed in agy 1.6.1 transcript_full.jsonl; all content is synthetic.
const rows = [
  { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(17),
    content: "<USER_REQUEST>\nread probe.txt and run a command\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-21T22:41:17+05:30.\n</ADDITIONAL_METADATA>" },
  { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(19), model: "gemini-helium-low", input_tokens: 100, cache_read_tokens: 0, output_tokens: 20,
    tool_calls: [{ name: "read_file", args: { Path: "/w/probe.txt" } }, { name: "run_command", args: { CommandLine: "false", WaitMsBeforeAsync: "5000" } }] },
  { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: at(22), content: "Created At: 2026-12-21T22:41:22+05:30\nCompleted At: 2026-12-21T22:41:22+05:30\nShowing lines 1-1 of 1\nFILE-CONTENT" },
  { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", exit_code: 1, created_at: at(25), content: "Created At: x\nCompleted At: y\nCommand exited with code 1." },
  { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(26), model: "gemini-helium-low", content: "done" },
  { step_index: 5, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: at(27), content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user." },
  { step_index: 6, source: "MODEL", type: "FUTURE_STEP_KIND", status: "DONE", created_at: at(28), content: "?" },
  { step_index: 7, source: "MODEL", type: "PLANNER_RESPONSE", status: "RUNNING", created_at: at(29), content: "partial" },
];
const jsonl = (r: unknown[]) => r.map(v => JSON.stringify(v)).join("\n") + "\n";

async function fixture(id = "11111111-2222-3333-4444-555555555555") {
  const repo = await makeTempRepo("cledger-agy-test-"); await makeCommit(repo);
  const home = await mkdtemp(join(tmpdir(), "cledger-agy-home-"));
  const path = antigravityTranscriptPath(id, home);
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, jsonl(rows));
  return { repo, home, id, path, async cleanup() { await rm(home, { recursive: true, force: true }); await cleanupRepo(repo); } };
}

test("antigravity-cli: user request, harness context, paired tool calls and results, notices and drift", async () => {
  const f = await fixture();
  try {
    const result = await captureAntigravityTranscript(f.path, f.repo.root);
    assert.deepEqual(result.unrecognized, { "type/FUTURE_STEP_KIND": 1 });
    const events = await readEvents(f.repo);
    for (const e of events) { assert.equal(e.producer.source, "antigravity-cli"); assert.equal(e.stream?.id, `antigravity-cli:${f.id}`); assert.equal(e.producer.session_id, f.id); }
    const turns = events.filter(e => e.kind === "conversation_turn");
    const human = turns.find(e => e.actor.type === "human")!;
    assert.deepEqual(c(human).blocks, [{ type: "text", text: "read probe.txt and run a command" }]);
    assert.equal(c(human).role, "user");
    const context = events.find(e => e.kind === "context_injection" && c(e).injection_type === "harness_context")!;
    assert.match(c(context).blocks[0].text, /ADDITIONAL_METADATA/);
    const call = turns.find(e => c(e).native_step_index === 1)!;
    assert.equal(call.actor.type, "agent");
    assert.equal(call.producer.model, "gemini-helium-low");
    assert.deepEqual(c(call).usage, { input_tokens: 100, cache_read_tokens: 0, output_tokens: 20 });
    assert.deepEqual(c(call).blocks.map((b: any) => [b.type, b.id, b.name]), [["tool_use", `${f.id}:1:0`, "read_file"], ["tool_use", `${f.id}:1:1`, "run_command"]]);
    const read = turns.find(e => c(e).native_step_index === 2)!, run = turns.find(e => c(e).native_step_index === 3)!;
    assert.deepEqual(c(read).blocks, [{ type: "tool_result", tool_use_id: `${f.id}:1:0`, name: "read_file", content: "Showing lines 1-1 of 1\nFILE-CONTENT" }]);
    assert.equal(c(run).blocks[0].tool_use_id, `${f.id}:1:1`);
    assert.equal(c(run).blocks[0].is_error, true);
    assert.equal(c(turns.find(e => c(e).native_step_index === 4)!).blocks[0].text, "done");
    assert.equal(events.find(e => c(e).injection_type === "system_message")?.actor.type, "system");
    assert(!events.some(e => c(e).native_step_index === 7), "a running step waits for a later capture");
    assert.equal(events.find(e => e.kind === "unrecognized") !== undefined, true);

    assert.equal((await captureAntigravityTranscript(f.path, f.repo.root)).appended, 0, "re-capture is idempotent");
    await appendFile(f.path, jsonl([{ step_index: 8, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(40), content: "<USER_REQUEST>\nnext\n</USER_REQUEST>" }]));
    assert.equal((await captureAntigravityTranscript(f.path, f.repo.root)).appended, 1);
  } finally { await f.cleanup(); }
});

test("antigravity-cli: transcript.jsonl string-encoded arguments are decoded", async () => {
  const f = await fixture();
  try {
    await writeFile(f.path, jsonl([{ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(1), tool_calls: [{ name: "read_file", args: { Path: "\"/w/a.txt\"" } }] }]));
    await captureAntigravityTranscript(f.path, f.repo.root);
    const turn = (await readEvents(f.repo)).find(e => e.kind === "conversation_turn")!;
    assert.deepEqual(c(turn).blocks[0].input, { Path: "/w/a.txt" });
  } finally { await f.cleanup(); }
});

test("antigravity-cli: Stop hook captures inside git, records nothing outside it, and links subagents", async () => {
  const f = await fixture();
  const outside = await mkdtemp(join(tmpdir(), "cledger-agy-nogit-"));
  try {
    const payload = (cwd: string, extra: Record<string, unknown> = {}) => JSON.stringify({ hookEventName: "Stop", conversationId: f.id, rootConversationId: f.id, cwd, workspacePaths: [cwd], transcriptPath: f.path, fullyIdle: true, ...extra });
    await runAntigravityHook(payload(outside));
    assert.equal((await readEvents(f.repo)).length, 0);
    await runAntigravityHook("not json");
    await runAntigravityHook(payload(f.repo.root, { rootConversationId: "root-conversation" }));
    const events = await readEvents(f.repo);
    assert(events.length > 0);
    assert(events.every(e => e.stream?.parent === "antigravity-cli:root-conversation"));
  } finally { await rm(outside, { recursive: true, force: true }); await f.cleanup(); }
});

test("antigravity-cli: --all backfills only conversations whose workspace is in this checkout", async () => {
  const f = await fixture("aaaaaaaa-0000-0000-0000-000000000001");
  const other = "bbbbbbbb-0000-0000-0000-000000000002";
  try {
    const otherPath = antigravityTranscriptPath(other, f.home);
    await mkdir(join(otherPath, ".."), { recursive: true });
    await writeFile(otherPath, jsonl(rows.slice(0, 1)));
    const db = join(f.home, "conversation_summaries.db");
    const uri = (p: string) => JSON.stringify([pathToFileURL(p).href]).replaceAll("'", "''");
    execFileSync("sqlite3", [db, `CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER);
      INSERT INTO conversation_summaries VALUES ('${f.id}', '${uri(join(f.repo.root, "sub"))}', '', 0), ('${other}', '${uri(tmpdir())}', '', 0);`]);
    await mkdir(join(f.repo.root, "sub"), { recursive: true });
    const result = await captureAntigravityAll(f.repo.root, f.home);
    assert(result.appended > 0);
    const streams = new Set((await readEvents(f.repo)).map(e => e.stream?.id));
    assert.deepEqual([...streams], [`antigravity-cli:${f.id}`]);
  } finally { await f.cleanup(); }
});

test("antigravity-cli: install writes a Stop hook under the cledger key, keeps other hooks, and is idempotent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cledger-agy-hooks-"));
  const file = join(dir, "hooks.json"), previous = process.env["CLEDGER_ANTIGRAVITY_HOOKS_FILE"];
  process.env["CLEDGER_ANTIGRAVITY_HOOKS_FILE"] = file;
  try {
    await writeFile(file, JSON.stringify({ "my-linter": { Stop: [{ type: "command", command: "lint" }] } }));
    assert.match(await installAntigravityCli(), /Stop hook added/);
    const config = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(config["my-linter"], { Stop: [{ type: "command", command: "lint" }] });
    assert.equal(config.cledger.Stop.length, 1);
    assert.match(config.cledger.Stop[0].command, /hook antigravity-cli$/);
    assert.equal(config.cledger.Stop[0].type, "command");
    assert.match(await installAntigravityCli(), /already installed/);
    assert.equal((await readdir(dir)).filter(n => n.startsWith("hooks.json.bak-")).length, 1);
  } finally {
    if (previous === undefined) delete process.env["CLEDGER_ANTIGRAVITY_HOOKS_FILE"]; else process.env["CLEDGER_ANTIGRAVITY_HOOKS_FILE"] = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("antigravity-cli: helpers split the user request from harness context and strip tool headers", () => {
  assert.deepEqual(splitUserInput("plain"), { request: "plain", context: "" });
  assert.deepEqual(splitUserInput("<USER_REQUEST>\nhi\n</USER_REQUEST>\n<X>y</X>"), { request: "hi", context: "<X>y</X>" });
  assert.equal(toolOutput("Created At: a\nCompleted At: b\nout\nCreated At: kept"), "out\nCreated At: kept");
});
