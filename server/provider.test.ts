import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ProviderConnection,
  ProviderContent,
  ProviderEvent,
  ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { createPerplexityProvider } from "./provider.js";

// The provider reads this to size the two SIGINT grace windows; tests want them short.
process.env.PASEO_PPLX_STOP_GRACE_MS = "400";

const fakeCli = fileURLToPath(new URL("../test/fake-perplexity.mjs", import.meta.url));
const samplePath = fileURLToPath(new URL("../test/sample-turn.ndjson", import.meta.url));
const CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "session.configure",
  "session.persistence",
];

interface Harness {
  connection: ProviderConnection;
  events: ProviderEvent[];
  logPath: string;
  workspace: string;
}

const harnesses: Harness[] = [];

async function connectHarness(scenario: string): Promise<Harness> {
  const workspace = await mkdtemp(join(tmpdir(), "pplx-workspace-"));
  const logPath = join(workspace, "invocation.json");
  const connection = await createPerplexityProvider().connect({
    versions: [1],
    capabilities: CAPABILITIES,
    launch: {
      command: process.execPath,
      args: [fakeCli],
      env: { FAKE_PPLX_SCENARIO: scenario, FAKE_PPLX_LOG: logPath, FAKE_PPLX_SAMPLE: samplePath },
    },
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const harness: Harness = { connection, events, logPath, workspace };
  harnesses.push(harness);
  return harness;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for a provider event");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

interface OpenOverrides {
  providerOptions?: Record<string, unknown>;
  persistence?: ProviderPersistence;
  model?: string;
  thinkingOption?: string;
  systemPrompt?: string;
}

let counter = 0;

async function openSession(harness: Harness, overrides: OpenOverrides = {}): Promise<string> {
  const sessionId = `session-${++counter}`;
  await harness.connection.send({
    type: "session.open",
    requestId: `open-${counter}`,
    sessionId,
    config: {
      cwd: harness.workspace,
      env: {},
      mcpServers: {},
      settings: {},
      persist: false,
      ...(overrides.providerOptions !== undefined ? { providerOptions: overrides.providerOptions } : {}),
      ...(overrides.model !== undefined ? { model: overrides.model } : {}),
      ...(overrides.thinkingOption !== undefined ? { thinkingOption: overrides.thinkingOption } : {}),
      ...(overrides.systemPrompt !== undefined ? { systemPrompt: overrides.systemPrompt } : {}),
    },
    history: "skip",
    ...(overrides.persistence ? { persistence: overrides.persistence } : {}),
  });
  await waitFor(() => harness.events.some((event) => event.type === "session.ready"));
  return sessionId;
}

async function prompt(
  harness: Harness,
  sessionId: string,
  content: ProviderContent[],
  delivery: "auto" | "steer" = "auto",
): Promise<string> {
  const clientMessageId = `cm-${++counter}`;
  await harness.connection.send({
    type: "session.prompt",
    sessionId,
    prompt: { clientMessageId, delivery, input: { type: "message", content } },
  });
  return clientMessageId;
}

interface Invocation {
  argv: string[];
  stdin: string;
  signals: string[];
  beats: number;
}

async function readInvocation(harness: Harness): Promise<Invocation> {
  await waitFor(() => existsSync(harness.logPath));
  return JSON.parse(readFileSync(harness.logPath, "utf8")) as Invocation;
}

type TurnEvent = Extract<ProviderEvent, { type: "session.turn" }>;

function turnEvents(harness: Harness, state: TurnEvent["state"]): TurnEvent[] {
  return harness.events.filter(
    (event): event is TurnEvent => event.type === "session.turn" && event.state === state,
  );
}

async function waitForTurn(harness: Harness, state: TurnEvent["state"]): Promise<TurnEvent> {
  await waitFor(() => turnEvents(harness, state).length > 0);
  return turnEvents(harness, state)[0];
}

type TimelineItem = Extract<ProviderEvent, { type: "timeline.item" }>["item"];

function timeline<T extends TimelineItem["type"]>(
  harness: Harness,
  kind: T,
): Array<Extract<TimelineItem, { type: T }>> {
  return harness.events
    .filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item" && event.item.type === kind,
    )
    .map((event) => event.item as unknown as Extract<TimelineItem, { type: T }>);
}

async function assertProcessGone(harness: Harness): Promise<void> {
  const before = (await readInvocation(harness)).beats;
  await new Promise((resolve) => setTimeout(resolve, 400));
  const after = (await readInvocation(harness)).beats;
  expect(after).toBe(before); // the heartbeat stopped, so the CLI process is gone
}

/** Two SIGINTs, then the force-kill one grace time after the second. */
async function assertStopped(harness: Harness): Promise<void> {
  await waitFor(() => (JSON.parse(readFileSync(harness.logPath, "utf8")) as Invocation).signals.length === 2);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await assertProcessGone(harness);
}

async function waitForRunningCli(harness: Harness): Promise<void> {
  await readInvocation(harness); // the fake writes the log once stdin is consumed, so it is running
}

describe("perplexity provider", () => {
  beforeEach(() => {
    counter = 0;
  });

  afterEach(async () => {
    while (harnesses.length > 0) {
      const harness = harnesses.pop();
      await harness?.connection.close();
    }
  });

  it("maps the sample stream: prompt on stdin, tool step, answer, persistence", async () => {
    const harness = await connectHarness("sample");
    const sessionId = await openSession(harness);
    const text = "What is 17 times 23? Use the python tool once to check, then answer in one short sentence.";
    await prompt(harness, sessionId, [{ type: "text", text }]);
    await waitForTurn(harness, "completed");
    expect(timeline(harness, "user_message")[0]).toMatchObject({ type: "user_message", text });
    expect(timeline(harness, "tool_call").at(-1)).toMatchObject({
      type: "tool_call",
      name: "bash",
      status: "completed",
      detail: { type: "shell", command: 'python3 -c "print(17*23)"', output: "391" },
    });
    expect(timeline(harness, "assistant_message")).toHaveLength(1);
    expect(timeline(harness, "assistant_message")[0]).toMatchObject({
      type: "assistant_message",
      text: "17 times 23 is 391.",
    });
    expect(harness.events).toContainEqual({
      type: "session.persistence",
      sessionId,
      persistence: {
        version: 1,
        data: {
          threadId: "00000000-0000-4000-8000-000000000001",
          webUrl: "https://www.perplexity.ai/computer/tasks/00000000-0000-4000-8000-000000000001",
        },
      },
    });
    const invocation = await readInvocation(harness);
    expect(invocation.stdin).toBe(text);
    expect(invocation.argv).toEqual(
      expect.arrayContaining(["--non-interactive", "computer", "exec", "--json", "--on-interaction", "deny", "--device", "cloud", "-"]),
    );
    expect(invocation.argv).not.toContain("--model");
    expect(invocation.argv).not.toContain("--incognito");
  });

  it("sends only the new part when answer text grows", async () => {
    const harness = await connectHarness("grow");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForTurn(harness, "completed");
    const texts = timeline(harness, "assistant_message").map((item) => item.text);
    expect(texts).toEqual(["Hello", "Hello, world!", "Hello, world! 🎉 Done."]);
    for (let index = 1; index < texts.length; index += 1) {
      expect(texts[index].startsWith(texts[index - 1])).toBe(true); // each item extends the last
    }
  });

  it("reassembles chunks cut in the middle of a line and a UTF-8 character", async () => {
    const harness = await connectHarness("grow-split");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForTurn(harness, "completed");
    expect(timeline(harness, "assistant_message").at(-1)).toMatchObject({
      type: "assistant_message",
      text: "Hello, world! 🎉 Done.",
    });
  });

  it("fails a turn with the CLI's error and code", async () => {
    const harness = await connectHarness("fail-turn");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    const failed = await waitForTurn(harness, "failed");
    expect(failed.error?.message).toContain("The Perplexity CLI run failed.");
    expect(failed.error?.message).toContain("boom");
    expect(failed.error?.code).toBe("runtime_failed");
  });

  it.each([
    ["exit2", [/rejected the arguments/]],
    ["exit3", [/perplexity login/]],
    ["exit4", [/login` again/]],
    ["exit5", [/stopped to ask for input/, /Finish it on the web: https:\/\/www\.perplexity\.ai\/computer\/tasks\/T-5/, /before sending it again/]],
    ["exit6", [/not enabled for this account/]],
    ["exit7", [/try again later/]],
    ["exit8", [/perplexity update/]],
    ["exit9", [/out of Perplexity Computer credits/]],
    ["exit124", [/hit its time limit/]],
    ["exit130", [/interrupted/, /before sending it again/]],
  ])("reports the documented meaning of exit code %s", async (scenario, patterns) => {
    const harness = await connectHarness(scenario);
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    const failed = await waitForTurn(harness, "failed");
    for (const pattern of patterns) expect(failed.error?.message).toMatch(pattern);
  });

  it("stops a turn with one SIGINT and waits for turn.cancelled", async () => {
    const harness = await connectHarness("stop-first");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForRunningCli(harness);
    await harness.connection.send({ type: "session.interrupt", requestId: "stop-1", sessionId });
    await waitForTurn(harness, "canceled");
    expect(harness.events).toContainEqual({ type: "request.completed", requestId: "stop-1" });
    const invocation = await readInvocation(harness);
    expect(invocation.signals).toEqual(["SIGINT"]);
    await assertProcessGone(harness);
  });

  it("sends a second SIGINT after a grace time when the first is ignored", async () => {
    const harness = await connectHarness("stop-ignore-first");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForRunningCli(harness);
    await harness.connection.send({ type: "session.interrupt", requestId: "stop-2", sessionId });
    await waitForTurn(harness, "canceled");
    const invocation = await readInvocation(harness);
    expect(invocation.signals).toEqual(["SIGINT", "SIGINT"]);
    await assertProcessGone(harness);
  });

  it("force-kills a CLI that ignores both SIGINTs and leaves no process behind", async () => {
    const harness = await connectHarness("stop-ignore-all");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForRunningCli(harness);
    await harness.connection.send({ type: "session.interrupt", requestId: "stop-3", sessionId });
    const failed = await waitForTurn(harness, "failed");
    expect(failed.error?.message).toMatch(/did not confirm the stop.*may still be running/);
    const invocation = await readInvocation(harness);
    expect(invocation.signals).toEqual(["SIGINT", "SIGINT"]);
    await assertProcessGone(harness);
  });

  it("does not call a started session stopped without turn.cancelled, and closes its open step", async () => {
    const harness = await connectHarness("stop-unconfirmed");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitFor(() => timeline(harness, "tool_call").length > 0);
    await harness.connection.send({ type: "session.interrupt", requestId: "stop-5", sessionId });
    const failed = await waitForTurn(harness, "failed");
    expect(failed.error?.message).toContain("https://www.perplexity.ai/computer/tasks/T-stop");
    expect(turnEvents(harness, "canceled")).toHaveLength(0);
    expect(timeline(harness, "tool_call").at(-1)).toMatchObject({ status: "failed", error: { message: expect.stringMatching(/ended before/) } });
  });

  it("resumes the same Perplexity thread on follow-up prompts, without new-session flags", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "first" }]);
    await waitForTurn(harness, "completed");
    expect(harness.events).toContainEqual({
      type: "session.persistence",
      sessionId,
      persistence: { version: 1, data: { threadId: "T-1", webUrl: "https://www.perplexity.ai/computer/tasks/T-1" } },
    });
    await prompt(harness, sessionId, [{ type: "text", text: "second" }]);
    await waitFor(() => turnEvents(harness, "completed").length >= 2);
    const invocation = await readInvocation(harness);
    expect(invocation.argv).toEqual(expect.arrayContaining(["--resume", "T-1", "-"]));
    expect(invocation.argv).not.toContain("--model");
    expect(invocation.argv).not.toContain("--device");
    expect(invocation.argv).not.toContain("--incognito");
    expect(invocation.stdin).toBe("second");
  });

  it("resumes a persisted thread after a daemon restart", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness, {
      persistence: { version: 1, data: { threadId: "T-old", webUrl: "https://www.perplexity.ai/computer/tasks/T-old" } },
    });
    await prompt(harness, sessionId, [{ type: "text", text: "continue" }]);
    await waitForTurn(harness, "completed");
    const invocation = await readInvocation(harness);
    expect(invocation.argv).toEqual(expect.arrayContaining(["--resume", "T-old"]));
    expect(invocation.argv).not.toContain("--device");
  });

  it("ignores unknown events, unknown item kinds, and broken JSON lines", async () => {
    const harness = await connectHarness("unknown");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForTurn(harness, "completed");
    expect(timeline(harness, "assistant_message")).toEqual([
      { type: "assistant_message", id: "u1/answer", text: "Survived the junk.", revertToken: undefined },
    ]);
    const kinds = new Set(harness.events.filter((event) => event.type === "timeline.item").map((event) => event.item.type));
    expect([...kinds].sort()).toEqual(["assistant_message", "user_message"]);
  });

  it("passes a prompt with quotes, newlines, and code fences through unchanged", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness);
    const tricky =
      'He said "hi" and left.\n' +
      "second line\twith a tab — émoji 🎉\n" +
      "```bash\nrm -rf \"$HOME\"/tmp\n```\n" +
      "single 'quotes' and $dollar and \\backslash";
    await prompt(harness, sessionId, [{ type: "text", text: tricky }]);
    await waitForTurn(harness, "completed");
    const invocation = await readInvocation(harness);
    expect(invocation.stdin).toBe(tricky);
    expect(timeline(harness, "user_message")[0]).toMatchObject({ type: "user_message", text: tricky });
  });

  it("attaches files Paseo sends, and writes image parts to temporary files", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [
      { type: "text", text: "Summarize the attachment." },
      { type: "uploaded_file", id: "f1", fileName: "report.csv", mimeType: "text/csv", size: 12, path: "fixtures/report.csv" },
      { type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" },
      { type: "text", mimeType: "text/plain", contextKind: "file", title: "notes.txt", text: "Attached notes." },
    ]);
    await waitForTurn(harness, "completed");
    const invocation = await readInvocation(harness);
    const attached = invocation.argv.filter((value) => value !== "--attach");
    expect(attached).toContain("fixtures/report.csv");
    const image = invocation.argv.find((value) => /image-\d+\.png$/.test(value));
    expect(image).toBeDefined();
    expect(invocation.stdin).toContain("Summarize the attachment.");
    expect(invocation.stdin).toContain("Attached notes.");
    expect(existsSync(image as string)).toBe(false); // removed with the turn
  });

  it("accepts an image without text, and shows the user no words they did not type", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" }]);
    await waitForTurn(harness, "completed");
    expect((await readInvocation(harness)).stdin).toBe("See the attached file.");
    expect(timeline(harness, "user_message")[0]).toMatchObject({ text: "" });
  });

  it("sends the content of pull requests and review comments, not only their titles", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness);
    const line = { oldLineNumber: null, newLineNumber: 7, type: "add" as const, content: "const a = 1;" };
    await prompt(harness, sessionId, [
      { type: "github_pr", mimeType: "application/github-pr", number: 5, title: "Fix it", url: "https://example.com/5", body: "Body text", baseRefName: "main", headRefName: "fix" },
      {
        type: "review", mimeType: "application/paseo-review", cwd: "/work", mode: "uncommitted",
        comments: [{ filePath: "src/a.ts", side: "new", lineNumber: 7, body: "Rename this.", context: { hunkHeader: "@@ -1 +7 @@", targetLine: line, lines: [line] } }],
      },
    ]);
    await waitForTurn(harness, "completed");
    const { stdin } = await readInvocation(harness);
    for (const part of ["Fix it", "Body text", "Branch fix into main", "src/a.ts:7 (new side)", "+const a = 1;", "Rename this."]) expect(stdin).toContain(part);
  });

  it("runs on Perplexity Cloud by default and honors incognito, Projects, and local runs", async () => {
    const cloud = await connectHarness("thread-new");
    const cloudSession = await openSession(cloud);
    await prompt(cloud, cloudSession, [{ type: "text", text: "hello" }]);
    await waitForTurn(cloud, "completed");
    expect((await readInvocation(cloud)).argv).toEqual(expect.arrayContaining(["--device", "cloud"]));
    expect((await readInvocation(cloud)).argv).not.toContain("--incognito");
    expect((await readInvocation(cloud)).argv).not.toContain("--no-project");

    const local = await connectHarness("thread-new");
    const localSession = await openSession(local, {
      providerOptions: { incognito: true, noProject: true, runOnThisComputer: true },
    });
    await prompt(local, localSession, [{ type: "text", text: "hello" }]);
    await waitForTurn(local, "completed");
    const argv = (await readInvocation(local)).argv;
    expect(argv).toEqual(expect.arrayContaining(["--device", "here", "--cwd", local.workspace, "--incognito", "--no-project"]));
  });

  it("prepends the system prompt only to the first message of a new thread", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness, { systemPrompt: "Be terse." });
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForTurn(harness, "completed");
    expect((await readInvocation(harness)).stdin).toBe("Be terse.\n\nhello");
    expect(timeline(harness, "user_message")[0]).toMatchObject({ text: "hello" });
    await prompt(harness, sessionId, [{ type: "text", text: "again" }]);
    await waitFor(() => turnEvents(harness, "completed").length === 2);
    expect((await readInvocation(harness)).stdin).toBe("again");
  });

  it("takes models, modes, and efforts from the CLI catalog, nothing typed in by hand", async () => {
    const harness = await connectHarness("models");
    await harness.connection.send({ type: "catalog", requestId: "cat-1" });
    await waitFor(() => harness.events.some((event) => event.type === "catalog"));
    const catalog = harness.events.find((event): event is Extract<ProviderEvent, { type: "catalog" }> => event.type === "catalog");
    expect(catalog?.catalog.defaultModel).toBe("standard");
    expect(catalog?.catalog.modes).toEqual([]);
    expect(catalog?.catalog.models.map((model) => model.id)).toEqual(["light", "standard", "pplx-deep"]);
    expect(catalog?.catalog.models[1]).toMatchObject({ label: "Standard", isDefault: true });
    expect(catalog?.catalog.models[1].thinkingOptions).toBeUndefined();
    expect(catalog?.catalog.models[2]).toMatchObject({ label: "Deep", defaultThinkingOptionId: "high" });
    expect(catalog?.catalog.models[2].thinkingOptions?.map((option) => option.id)).toEqual(["low", "high"]);

    // The session applies the chosen model and effort to the exec command.
    const promptHarness = await connectHarness("thread-new");
    const sessionId = await openSession(promptHarness, { model: "pplx-pro", thinkingOption: "low" });
    const config = promptHarness.events.find(
      (event): event is Extract<ProviderEvent, { type: "session.config" }> => event.type === "session.config",
    );
    expect(config?.config.controls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "toggle", key: "incognito" }),
        expect.objectContaining({ type: "toggle", key: "runOnThisComputer" }),
        expect.objectContaining({ type: "toggle", key: "noProject" }),
      ]),
    );
    await prompt(promptHarness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForTurn(promptHarness, "completed");
    expect((await readInvocation(promptHarness)).argv).toEqual(
      expect.arrayContaining(["--model", "pplx-pro", "--effort", "low"]),
    );
  });

  it("fails the catalog request when the CLI output cannot be read", async () => {
    const harness = await connectHarness("models-bad");
    await harness.connection.send({ type: "catalog", requestId: "cat-2" });
    await waitFor(() => harness.events.some((event) => event.type === "request.failed"));
    const failed = harness.events.find(
      (event): event is Extract<ProviderEvent, { type: "request.failed" }> => event.type === "request.failed",
    );
    expect(failed?.error.message).toMatch(/answer could not be read/);
  });

  it("shares one model lookup between connections and waits out a busy CLI", async () => {
    const first = await connectHarness("models-busy-once");
    const second = await createPerplexityProvider().connect({
      versions: [1],
      capabilities: CAPABILITIES,
      launch: {
        command: process.execPath,
        args: [fakeCli],
        env: { FAKE_PPLX_SCENARIO: "models-busy-once", FAKE_PPLX_LOG: first.logPath, FAKE_PPLX_SAMPLE: samplePath },
      },
    });
    const events: ProviderEvent[] = [];
    second.onEvent((event) => events.push(event));
    await Promise.all([
      first.connection.send({ type: "catalog", requestId: "a" }),
      second.send({ type: "catalog", requestId: "b" }),
    ]);
    await waitFor(() => first.events.some((e) => e.type === "catalog") && events.some((e) => e.type === "catalog"));
    expect(await readFile(`${first.logPath}.lookups`, "utf8")).toBe("xx");
    await second.close();
  });

  it("keys the stored model list by account and settings, without writing a secret into the key", async () => {
    const key = (env: Record<string, string>) =>
      createPerplexityProvider().getCatalogCacheKey?.({ scope: "global", launch: { command: "perplexity", args: [], env } });
    const one = await key({ PERPLEXITY_API_KEY: "secret-one" });
    expect(one).not.toContain("secret-one");
    expect(await key({ PERPLEXITY_API_KEY: "secret-two" })).not.toBe(one);
    expect(await key({ PERPLEXITY_API_KEY: "secret-one", UNRELATED: "x" })).toBe(one);
  });

  it("applies option changes only before the Perplexity session starts", async () => {
    const harness = await connectHarness("thread-new");
    const sessionId = await openSession(harness);
    await harness.connection.send({
      type: "session.configure",
      requestId: "cfg-1",
      sessionId,
      changes: { providerOptions: { incognito: true } },
    });
    await waitFor(() => harness.events.some((event) => event.type === "request.completed"));
    await harness.connection.send({
      type: "session.configure",
      requestId: "cfg-2",
      sessionId,
      changes: { model: "pplx-pro" },
    });
    await waitFor(() => harness.events.filter((event) => event.type === "request.completed").length === 2);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForTurn(harness, "completed");
    expect((await readInvocation(harness)).argv).toEqual(expect.arrayContaining(["--model", "pplx-pro", "--incognito"]));

    await harness.connection.send({
      type: "session.configure",
      requestId: "cfg-3",
      sessionId,
      changes: { providerOptions: { incognito: false } },
    });
    await waitFor(() => harness.events.some((event) => event.type === "request.failed" && event.requestId === "cfg-3"));
    const refused = harness.events.find(
      (event): event is Extract<ProviderEvent, { type: "request.failed" }> => event.type === "request.failed" && event.requestId === "cfg-3",
    );
    expect(refused?.error.message).toMatch(/already started/);
  });

  it("rejects a second prompt while a turn is running, and steering outright", async () => {
    const harness = await connectHarness("slow");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "slow one" }]);
    await waitForRunningCli(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "too soon" }]);
    let failed = harness.events.find(
      (event): event is Extract<ProviderEvent, { type: "session.prompt_result" }> =>
        event.type === "session.prompt_result" && event.result.type === "failed",
    );
    expect(failed?.result.type).toBe("failed");
    if (failed?.result.type === "failed") expect(failed.result.error.message).toMatch(/already running/);
    await expect(
      harness.connection.send({
        type: "session.prompt",
        sessionId,
        prompt: { clientMessageId: "steer-1", delivery: "steer", input: { type: "message", content: [{ type: "text", text: "steer me" }] } },
      }),
    ).rejects.toThrow(/prompt.steer/); // the provider never negotiates steering
    await harness.connection.send({ type: "session.interrupt", requestId: "stop-4", sessionId });
    await waitForTurn(harness, "failed"); // this CLI never confirms the stop
  });

  it("stops the CLI process when the session or connection closes", async () => {
    const harness = await connectHarness("stop-ignore-all");
    const sessionId = await openSession(harness);
    await prompt(harness, sessionId, [{ type: "text", text: "hello" }]);
    await waitForRunningCli(harness);
    await harness.connection.send({ type: "session.close", requestId: "close-1", sessionId });
    await waitFor(() => harness.events.some((event) => event.type === "session.closed"));
    await assertStopped(harness);
    expect(harness.events.at(-1)).toEqual({ type: "request.completed", requestId: "close-1" }); // nothing after the close
    await expect(
      harness.connection.send({ type: "session.prompt", sessionId, prompt: { clientMessageId: "x", delivery: "auto", input: { type: "message", content: [{ type: "text", text: "nope" }] } } }),
    ).rejects.toThrow(/Unknown session/);

    const second = await connectHarness("stop-ignore-all");
    const secondSession = await openSession(second);
    await prompt(second, secondSession, [{ type: "text", text: "hello" }]);
    await waitForRunningCli(second);
    await second.connection.close();
    await assertStopped(second);
  });
});
