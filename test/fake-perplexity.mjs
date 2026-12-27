// A fake `perplexity` CLI for tests. It parses the same argv the provider builds, records the
// invocation (argv, stdin, received signals, a heartbeat counter) to the file named by
// FAKE_PPLX_LOG, and replays the NDJSON scenario named by FAKE_PPLX_SCENARIO.
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const scenario = process.env.FAKE_PPLX_SCENARIO ?? "sample";
const logPath = process.env.FAKE_PPLX_LOG;
const log = { argv, stdin: "", signals: [], beats: 0 };
const writeLog = () => {
  if (!logPath) return;
  writeFileSync(`${logPath}.new`, JSON.stringify(log)); // renamed, so a test never reads half a file
  renameSync(`${logPath}.new`, logPath);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const webUrl = (id) => `https://www.perplexity.ai/computer/tasks/${id}`;

let sigintCount = 0;
process.on("SIGINT", () => {
  sigintCount += 1;
  log.signals.push("SIGINT");
  writeLog();
});
process.on("SIGTERM", () => {
  log.signals.push("SIGTERM");
  writeLog();
});

// `models` probes never write stdin, so answer them before waiting for it.
if (argv.includes("models")) {
  if (scenario === "models-busy-once") {
    // One "x" per lookup: the first is refused, as the real CLI does when two run at once.
    appendFileSync(`${logPath}.lookups`, "x");
    if (readFileSync(`${logPath}.lookups`, "utf8") === "x") process.exit(7);
  }
  if (scenario === "models-bad") {
    process.stdout.write("not json{{{\n");
    process.exit(0);
  }
  process.stdout.write(
    JSON.stringify({
      // The shape of the real CLI's answer (version of December 2026), with made-up names.
      modes: [
        { mode: "light", label: "Light", description: "Everyday tasks.", default: false },
        { mode: "standard", label: "Standard", description: "Balanced.", default: true },
      ],
      models: [
        {
          model: "pplx-deep", label: "Deep", description: "Complex tasks.", tag: null, default: false,
          speeds: [{ model: "pplx-deep", label: "Normal" }], efforts: ["low", "high"], default_effort: "high",
        },
      ],
    }) + "\n",
  );
  process.exit(0);
}

if (argv.includes("--version")) {
  process.stdout.write("perplexity 0.0.0\n");
  process.exit(0);
}
if (argv.includes("usage")) {
  if (scenario === "usage-bad") {
    process.stderr.write("someone@example.com is not signed in\n");
    process.exit(3);
  }
  process.stdout.write('{"balance":{"kind":"credits","credits":1234.5678,"pool_depleted":false}}\n');
  process.exit(0);
}

let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;
log.stdin = stdin;
writeLog();

// Polling sleep keeps the event loop alive while waiting for signals; a bare top-level await
// on a pending promise would let Node exit.
const waitForSignals = async (count) => {
  while (sigintCount < count) await sleep(20);
};

function sessionStarted(threadId, extra = {}) {
  return {
    schema_version: 1,
    seq: 1,
    type: "session.started",
    thread_id: threadId,
    web_url: webUrl(threadId),
    resumed: false,
    target: "cloud",
    incognito: false,
    ...extra,
  };
}

function growAnswer(threadId) {
  const id = `${threadId}/answer`;
  return [
    sessionStarted(threadId),
    { schema_version: 1, seq: 2, type: "turn.started", turn_key: threadId },
    { schema_version: 1, seq: 3, type: "item.started", turn_key: threadId, item: { id, kind: "answer_markdown", markdown: "Hello" } },
    { schema_version: 1, seq: 4, type: "item.updated", turn_key: threadId, item: { id, kind: "answer_markdown", markdown: "Hello, world!" } },
    { schema_version: 1, seq: 5, type: "item.updated", turn_key: threadId, item: { id, kind: "answer_markdown", markdown: "Hello, world! 🎉 Done." } },
    { schema_version: 1, seq: 6, type: "item.completed", turn_key: threadId, item: { id, kind: "answer_markdown", markdown: "Hello, world! 🎉 Done." } },
    { schema_version: 1, seq: 7, type: "turn.completed", turn_key: threadId, status: "completed", privacy_state: "STANDARD" },
    { schema_version: 1, seq: 8, type: "turn.usage", turn_key: threadId, credits: 42.5, turn_credits: 12, estimated: true, reads: 3 },
  ];
}

async function writePlain(events) {
  process.stdout.write(events.map((event) => JSON.stringify(event)).join("\n") + "\n");
}

// Writes in small chunks with cuts in the middle of lines and inside a multi-byte character,
// so the reader must buffer partial lines and partial UTF-8.
async function writeChunked(events) {
  const text = Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  const cuts = [];
  for (let i = 5; i < text.length; i += 7) cuts.push(i);
  const multibyte = text.findIndex((byte, index) => byte >= 0xf0 && text[index + 1] !== undefined);
  if (multibyte > 0) cuts.push(multibyte + 2); // inside the emoji's bytes
  cuts.sort((a, b) => a - b);
  let start = 0;
  for (const cut of cuts) {
    process.stdout.write(text.subarray(start, cut));
    start = cut;
    await sleep(3);
  }
  process.stdout.write(text.subarray(start));
}

async function heartbeatForever() {
  for (;;) {
    log.beats += 1;
    writeLog();
    await sleep(80);
  }
}

const resumedAt = argv.indexOf("--resume");
if (resumedAt >= 0) {
  const threadId = argv[resumedAt + 1];
  await writePlain([
    sessionStarted(threadId, { resumed: true, target: null }),
    { schema_version: 1, seq: 2, type: "turn.started", turn_key: "r1" },
    { schema_version: 1, seq: 3, type: "item.completed", turn_key: "r1", item: { id: "r1/answer", kind: "answer_markdown", markdown: "Follow-up answer." } },
    { schema_version: 1, seq: 4, type: "turn.completed", turn_key: "r1", status: "completed", privacy_state: "STANDARD" },
  ]);
  process.exit(0);
}

switch (scenario) {
  case "sample": {
    const sample = readFileSync(process.env.FAKE_PPLX_SAMPLE, "utf8");
    await writeChunked(sample.trimEnd().split("\n").map((line) => JSON.parse(line)));
    process.exit(0);
    break;
  }
  case "grow":
    await writePlain(growAnswer("T-grow"));
    process.exit(0);
    break;
  case "grow-split":
    await writeChunked(growAnswer("T-split"));
    process.exit(0);
    break;
  case "thread-new":
    await writePlain([
      sessionStarted("T-1"),
      { schema_version: 1, seq: 2, type: "turn.started", turn_key: "t1" },
      { schema_version: 1, seq: 3, type: "item.completed", turn_key: "t1", item: { id: "t1/answer", kind: "answer_markdown", markdown: "First answer." } },
      { schema_version: 1, seq: 4, type: "turn.completed", turn_key: "t1", status: "completed", privacy_state: "STANDARD" },
      { schema_version: 1, seq: 5, type: "turn.usage", turn_key: "t1", credits: 2, turn_credits: 1, estimated: false, reads: 1 },
    ]);
    process.exit(0);
    break;
  case "fail-turn":
    await writePlain([
      sessionStarted("T-fail"),
      { schema_version: 1, seq: 2, type: "turn.started", turn_key: "f1" },
      { schema_version: 1, seq: 3, type: "turn.failed", turn_key: "f1", status: "failed", error: { code: "runtime_failed", message: "boom" }, privacy_state: "STANDARD" },
    ]);
    process.exit(1);
    break;
  case "exit2":
  case "exit3":
  case "exit4":
  case "exit5":
  case "exit6":
  case "exit7":
  case "exit8":
  case "exit9":
  case "exit124":
  case "exit130": {
    const status = Number(scenario.slice(4));
    const byCode = {
      2: { code: "invalid_arguments", message: "bad flag" },
      3: { code: "sign_in_required", message: "Not signed in" },
      4: { code: "credentials_rejected", message: "Rejected" },
      5: { code: "interaction_required", message: "Needs input", thread: "T-5" },
      6: { code: "not_enabled", message: "CLI access disabled" },
      7: { code: "service_unavailable", message: "Try later" },
      8: { code: "update_required", message: "Update the CLI" },
      9: { code: "credits_exhausted", message: "No credits left" },
    }[status];
    // 124 (timeout) and 130 (interrupt) have no error event; 130 still shows the session started.
    const events = byCode
      ? [{ schema_version: 1, seq: 1, type: "error", error: byCode.message, code: byCode.code }]
      : [{ ...sessionStarted("T-130"), type: "session.started" }];
    if (byCode?.thread) {
      events[0].thread_id = byCode.thread;
      events[0].web_url = webUrl(byCode.thread);
      events[0].recovery = "retry";
    }
    await writePlain(events);
    process.exit(status);
    break;
  }
  case "unknown":
    await writePlain([
      sessionStarted("T-unknown"),
      { schema_version: 1, seq: 2, type: "turn.started", turn_key: "u1" },
      { schema_version: 1, seq: 3, type: "future.event", payload: { whatever: 1 } },
      { schema_version: 1, seq: 4, type: "item.started", turn_key: "u1", item: { id: "u1/x", kind: "hologram", sparkles: true } },
      { schema_version: 1, seq: 5, type: "note.marked", note: "not a real event shape" },
      { schema_version: 1, seq: 6, type: "item.completed", turn_key: "u1", item: { id: "u1/answer", kind: "answer_markdown", markdown: "Survived the junk." } },
      { schema_version: 1, seq: 7, type: "turn.completed", turn_key: "u1", status: "completed", privacy_state: "STANDARD" },
    ]);
    process.stdout.write("{this is not json\n");
    process.exit(0);
    break;
  case "slow":
    void heartbeatForever();
    await sleep(1200);
    await writePlain([
      { schema_version: 1, seq: 1, type: "turn.completed", turn_key: "s1", status: "completed", privacy_state: "STANDARD" },
    ]);
    process.exit(0);
    break;
  case "stop-first":
  case "stop-ignore-first":
    process.stdout.write(JSON.stringify(sessionStarted("T-stop")) + "\n");
    await waitForSignals(scenario === "stop-ignore-first" ? 2 : 1);
    await writePlain([{ schema_version: 1, seq: 2, type: "turn.cancelled", turn_key: "st1", by: "exec", privacy_state: "STANDARD" }]);
    process.exit(130);
    break;
  case "stop-unconfirmed":
    await writePlain([
      sessionStarted("T-stop"),
      { schema_version: 1, seq: 2, type: "item.started", turn_key: "st2", item: { id: "st2/step", kind: "step", title: "Running sleep 60", tool_name: "bash", status: "pending", detail: [{ kind: "command", text: "sleep 60" }] } },
    ]);
    await waitForSignals(1);
    process.exit(130);
    break;
  case "stop-ignore-all":
    void heartbeatForever();
    await sleep(60_000); // never stops on its own; the provider must force-kill it
    process.exit(7);
    break;
  default:
    process.stderr.write(`Unknown scenario: ${scenario}\n`);
    process.exit(2);
}
