import {
  negotiateProviderCapabilities,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderModel,
  type ProviderOptionControl,
  type ProviderPersistence,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderTimelineItem,
  type ProviderToolCallDetail,
} from "@getpaseo/plugin/server/provider";
import { execCommand, spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CAPABILITIES = ["prompt.message", "prompt.image", "session.configure", "session.persistence"] as const;
const CATALOG_TIMEOUT_MS = 15_000;
const CATALOG_RETRY_MS = 2_000;
const DEFAULT_STOP_GRACE_MS = 8_000;

/**
 * Composer controls for the provider's own options. A control holds no value; Paseo reads it from
 * the agent's `providerOptions`. The CLI reads every key when the Perplexity session starts, so
 * `session.configure` applies changes only before the first message.
 */
const CONTROLS: ProviderOptionControl[] = [
  { type: "toggle", key: "incognito", label: "Incognito", icon: "EyeOff", description: "No memory, and Perplexity deletes the session after a day. New chats only." },
  {
    type: "toggle",
    key: "runOnThisComputer",
    label: "Run on this computer",
    icon: "Laptop",
    defaultValue: false,
    description: "Run on the machine that runs Paseo, where the agent can use its files and tools. Off runs on Perplexity Cloud.",
  },
  { type: "toggle", key: "noProject", label: "Stay out of Projects", icon: "FolderX", description: "Do not file the chat into a Perplexity Project." },
];

/** Documented meanings of the CLI's error codes (docs/reference/cli-commands.md). */
const CODE_MEANINGS: Record<string, string> = {
  sign_in_required: "Perplexity is not signed in. Run `perplexity login` on the machine that runs Paseo.",
  credentials_rejected: "The saved Perplexity sign-in was rejected. Run `perplexity login` again.",
  invalid_code: "The sign-in code was rejected. Run `perplexity login` again.",
  login_denied: "The Perplexity sign-in was denied. Run `perplexity login` again.",
  login_expired: "The Perplexity sign-in expired. Run `perplexity login` again.",
  enrollment_rejected: "The device enrollment token was rejected.",
  interaction_required: "The Perplexity session stopped to ask for input.",
  confirmation_required: "The Perplexity session stopped to ask for confirmation.",
  not_enabled: "Perplexity CLI access is not enabled for this account.",
  auth_unavailable: "Perplexity sign-in is temporarily unavailable; try again later.",
  rate_limited: "Perplexity rate-limited this run; try again later.",
  service_unavailable: "Perplexity is temporarily unavailable; try again later.",
  privacy_unread: "Perplexity could not read the session's privacy state; try again later.",
  release_unavailable: "Perplexity is temporarily unavailable; try again later.",
  update_required: "The Perplexity CLI is no longer served. Run `perplexity update` on the machine that runs Paseo.",
  credits_exhausted: "This account is out of Perplexity Computer credits or hit a spending limit. Only billing on the Perplexity website can clear it.",
  status_unavailable: "The session was accepted, but its status could not be read. Do not resend the prompt; open the session on the web.",
  runtime_failed: "The Perplexity CLI run failed.",
  connect_timed_out: "A connector sign-in was not seen in time.",
  invalid_arguments: "The Perplexity CLI rejected the arguments.",
  invalid_request: "The Perplexity CLI rejected the request.",
  unknown_key: "The Perplexity CLI rejected an unknown setting.",
};

const EXIT_CODES: Record<number, string> = {
  3: "sign_in_required", 4: "credentials_rejected", 5: "interaction_required",
  6: "not_enabled", 7: "service_unavailable", 8: "update_required", 9: "credits_exhausted",
};
const EXIT_MEANINGS: Record<number, string> = {
  1: "The Perplexity CLI run failed.", 2: "The Perplexity CLI rejected the arguments.",
  124: "The run hit its time limit.", 129: "The run was interrupted by a hangup signal.",
  130: "The run was interrupted.", 131: "The run was interrupted by a quit signal.", 143: "The run was terminated.",
};

interface SessionOptions { incognito?: boolean; runOnThisComputer?: boolean; noProject?: boolean }

/** One `perplexity computer exec` process plus what the plugin learned from its stream. */
interface Turn {
  turnId: string;
  child: ChildProcess;
  stopRequested: boolean;
  stopStage: 0 | 1 | 2 | 3;
  graceTimer: NodeJS.Timeout | null;
  settled: boolean;
  sawThread: boolean;
  terminal: "completed" | "failed" | "canceled" | null;
  terminalCode: string | null;
  terminalMessage: string | null;
  streamCode: string | null;
  streamMessage: string | null;
  streamWebUrl: string | null;
  sentText: Map<string, string>;
  /** Tool rows still shown as running; the end of the turn closes them. */
  openSteps: Map<string, ToolCall>;
  tempDir: string | null;
}

type ToolCall = Extract<ProviderTimelineItem, { type: "tool_call" }>;

interface Session {
  id: string;
  config: ProviderSessionConfig;
  options: SessionOptions;
  model?: string;
  thinking?: string;
  threadId: string | null;
  persisted: string | null;
  webUrl: string | null;
  turn: Turn | null;
}

export function createPerplexityProvider(): ProviderRegistration {
  return {
    id: "perplexity",
    label: "Perplexity",
    description: "Perplexity Computer through the official Perplexity CLI",
    icon: "icon.svg",
    docsUrl: "https://github.com/perplexityai/perplexity",
    command: ["perplexity"],
    catalogRefresh: "on_demand",
    async getCatalogCacheKey({ launch }) {
      return catalogKey(launch?.command ?? "perplexity", launch?.args ?? [], launch?.env ?? process.env);
    },
    async status(request) {
      const launch = request.launch ?? { command: "perplexity", args: [], env: process.env };
      try {
        await execCommand(launch.command, [...launch.args, "--version"], { env: launch.env, timeout: 10_000 });
        return { available: true };
      } catch (error) {
        return {
          available: false,
          diagnostic:
            `Could not run the Perplexity CLI (${errorMessage(error)}). Install it, sign in with ` +
            "`perplexity login`, and set `agents.providers.perplexity.command` in the Paseo daemon config if it is not on the PATH.",
        };
      }
    },
    async connect(request) {
      if (!request.versions.includes(1)) throw new Error("Provider protocol version 1 is required");
      return createConnection(negotiateProviderCapabilities(request.capabilities, CAPABILITIES), request.launch);
    },
  };
}

function createConnection(capabilities: readonly string[], launch: ProviderLaunch | undefined): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, Session>();
  let catalog: ProviderCatalog | null = null;
  let closed = false;

  const emit = (event: ProviderEvent) => {
    if (!closed) for (const listener of listeners) listener(event);
  };
  const command = () => launch?.command ?? "perplexity";
  const baseArgs = (): string[] => [...(launch?.args ?? [])];
  const env = (config?: ProviderSessionConfig): NodeJS.ProcessEnv => ({ ...(launch?.env ?? process.env), ...(config?.env ?? {}) });

  async function handle(input: ProviderInput): Promise<void> {
    switch (input.type) {
      case "catalog":
        return probeCatalog(input.requestId);
      case "session.open":
        return openSession(input.sessionId, input.requestId, input.config, input.persistence);
      case "session.prompt":
        return promptSession(input.sessionId, input.prompt.clientMessageId, input.prompt.delivery, input.prompt.input);
      case "session.interrupt":
        return interruptSession(input.sessionId, input.requestId);
      case "session.configure":
        return configureSession(input.sessionId, input.requestId, input.changes);
      case "session.close":
        return closeSession(input.sessionId, input.requestId);
      default:
        return;
    }
  }

  function probeCatalog(requestId: string): void {
    listModels(command(), baseArgs(), env()).then(
      (parsed) => {
        catalog = parsed;
        emit({ type: "catalog", requestId, catalog: parsed });
      },
      (error) => {
        emit({ type: "request.failed", requestId, error: { message: `Could not list Perplexity models: ${errorMessage(error)}` } });
      },
    );
  }

  function openSession(sessionId: string, requestId: string, config: ProviderSessionConfig, persistence: ProviderPersistence | undefined): void {
    const stored = isRecord(persistence?.data) ? persistence.data : null;
    const threadId = asString(stored?.threadId);
    const model = config.model ?? catalog?.defaultModel;
    const session: Session = {
      id: sessionId,
      config,
      options: readOptions(config.providerOptions),
      model,
      thinking: config.thinkingOption ?? defaultThinking(catalog, model),
      threadId,
      persisted: threadId,
      webUrl: asString(stored?.webUrl),
      turn: null,
    };
    sessions.set(sessionId, session);
    emit({
      type: "session.opened", requestId, sessionId, capabilities, restoration: "core",
      ...(persistence ? { persistence } : {}), ...(config.title ? { title: config.title } : {}), cwd: config.cwd,
    });
    emit({ type: "session.config", sessionId, config: configState(session) });
    emit({ type: "session.ready", requestId, sessionId });
  }

  function promptSession(
    sessionId: string,
    clientMessageId: string,
    delivery: "auto" | "steer",
    input: { type: "message"; content: unknown[] } | { type: "command"; name: string; arguments: string },
  ): void {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const fail = (message: string) =>
      emit({ type: "session.prompt_result", sessionId, clientMessageId, result: { type: "failed", error: { message } } });
    if (delivery === "steer") return fail("Perplexity has no mid-turn steering. Stop the turn, then send the message.");
    if (input.type !== "message") return fail("This provider does not support slash commands.");
    if (session.turn) return fail("A turn is already running. Stop it first.");

    const texts: string[] = [];
    const files: string[] = [];
    const images: Array<{ data: string; mimeType: string }> = [];
    for (const part of input.content) {
      if (!isRecord(part)) continue;
      if (part.type === "text") {
        const text = asString(part.text);
        if (text !== null) texts.push(text); // covers inline text and text attachments alike
      } else if (part.type === "uploaded_file") {
        const path = asString(part.path);
        if (path !== null) files.push(path);
      } else if (part.type === "image") {
        const data = asString(part.data);
        const mimeType = asString(part.mimeType);
        if (data !== null && mimeType !== null) images.push({ data, mimeType });
      } else {
        const described = describeAttachment(part);
        if (described) texts.push(described);
      }
    }
    const text = texts.join("\n\n");
    if (!text && !files.length && !images.length) return fail("The prompt is empty.");
    // The timeline shows only what the user sent; the system prompt goes to the CLI alone.
    const systemPrompt = session.threadId ? undefined : session.config.systemPrompt;
    const stdin = [systemPrompt, text || "See the attached file."].filter(Boolean).join("\n\n");

    // Written without waiting, so nothing can close the session or start a second turn in between.
    let tempDir: string | null = null;
    try {
      for (const [index, image] of images.entries()) {
        tempDir ??= mkdtempSync(join(tmpdir(), "paseo-perplexity-"));
        const file = join(tempDir, `image-${index}${imageExtension(image.mimeType)}`);
        writeFileSync(file, Buffer.from(image.data, "base64"));
        files.push(file);
      }
    } catch (error) {
      removeTempDir(tempDir);
      return fail(`Could not write the image to a temporary file: ${errorMessage(error)}`);
    }

    emit({ type: "timeline.item", sessionId, item: { type: "user_message", id: `user:${clientMessageId}`, text, clientMessageId } });
    const turnId = randomUUID();
    emit({ type: "session.prompt_result", sessionId, clientMessageId, result: { type: "turn", turnId } });
    emit({ type: "session.turn", sessionId, turnId, state: "started" });

    // One turn is one `perplexity computer exec` process; the prompt travels on stdin, never argv.
    // Without --verbose the CLI leaves the command and output out of its step events. --usage is left out:
    // with it the CLI stays open for up to 45 seconds after the answer, and the chat stays busy.
    const args = [...baseArgs(), "--non-interactive", "computer", "exec", "--json", "--on-interaction", "deny", "--verbose=2"];
    if (session.threadId) {
      args.push("--resume", session.threadId);
    } else {
      args.push("--device", session.options.runOnThisComputer ? "here" : "cloud");
      if (session.options.runOnThisComputer && session.config.cwd) args.push("--cwd", session.config.cwd);
      if (session.model) args.push("--model", session.model);
      if (session.thinking) args.push("--effort", session.thinking);
      if (session.options.incognito) args.push("--incognito");
      if (session.options.noProject) args.push("--no-project");
    }
    for (const file of files) args.push("--attach", file);
    args.push("-");

    const turn: Turn = {
      turnId, child: undefined as unknown as ChildProcess, stopRequested: false, stopStage: 0, graceTimer: null,
      settled: false, sawThread: false, terminal: null, terminalCode: null, terminalMessage: null,
      streamCode: null, streamMessage: null, streamWebUrl: null, sentText: new Map(), openSteps: new Map(), tempDir,
    };
    session.turn = turn;
    let child: ChildProcess;
    try {
      child = spawnProcess(command(), args, { env: env(session.config), cwd: session.config.cwd, stdio: ["pipe", "pipe", "ignore"] });
    } catch (error) {
      session.turn = null;
      removeTempDir(tempDir);
      emit({ type: "session.turn", sessionId, turnId, state: "failed", error: { message: `Could not start the Perplexity CLI: ${errorMessage(error)}` } });
      return;
    }
    turn.child = child;
    if (!child.stdin) {
      session.turn = null;
      void terminateProcess(child).catch(() => undefined);
      removeTempDir(tempDir);
      emit({ type: "session.turn", sessionId, turnId, state: "failed", error: { message: "Could not write the prompt to the Perplexity CLI." } });
      return;
    }
    child.stdin.on("error", () => undefined); // EPIPE when the CLI exits early; the exit path settles the turn.
    child.stdin.end(stdin);

    child.stdout?.setEncoding("utf8");
    let buffer = "";
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        onStreamLine(session, turn, line);
      }
    });
    child.on("error", (error) => {
      turn.terminal ??= "failed";
      turn.terminalMessage ??= `Could not run the Perplexity CLI: ${errorMessage(error)}`;
    });
    child.on("close", (code) => {
      if (buffer.trim()) onStreamLine(session, turn, buffer);
      settle(session, turn, code);
    });
  }

  function onStreamLine(session: Session, turn: Turn, line: string): void {
    if (turn.settled || !line.trim() || sessions.get(session.id) !== session) return;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return; // a broken JSON line is ignored
    }
    if (!isRecord(event)) return;
    switch (event.type) {
      case "session.started": {
        turn.sawThread = true;
        const threadId = asString(event.thread_id);
        if (!threadId) break;
        session.threadId = threadId;
        const webUrl = asString(event.web_url);
        if (webUrl) session.webUrl = webUrl;
        if (session.persisted !== threadId) {
          session.persisted = threadId;
          emit({
            type: "session.persistence", sessionId: session.id,
            persistence: { version: 1, data: { threadId, ...(webUrl ? { webUrl } : {}) } },
          });
        }
        break;
      }
      case "turn.completed":
        turn.terminal ??= "completed";
        break;
      case "turn.failed": {
        turn.terminal ??= "failed";
        const error = isRecord(event.error) ? event.error : null;
        turn.terminalCode = asString(error?.code);
        turn.terminalMessage = asString(error?.message);
        if (event.status === "exhausted") turn.terminalCode ??= "credits_exhausted";
        break;
      }
      case "turn.cancelled":
        turn.terminal ??= "canceled";
        break;
      case "error": {
        turn.streamCode = asString(event.code);
        turn.streamMessage = asString(event.error);
        turn.streamWebUrl = asString(event.web_url);
        const threadId = asString(event.thread_id);
        if (threadId) {
          turn.sawThread = true;
          session.threadId = threadId;
        }
        if (turn.streamWebUrl) session.webUrl = turn.streamWebUrl;
        break;
      }
      case "item.started":
      case "item.updated":
      case "item.completed": {
        const item = isRecord(event.item) ? event.item : null;
        if (item) mapItem(session, turn, item);
        break;
      }
      default:
        return; // unknown event types are ignored
    }
  }

  function mapItem(session: Session, turn: Turn, item: Record<string, unknown>): void {
    const id = asString(item.id);
    if (!id || turn.settled) return;
    const emitItem = (timeline: ProviderTimelineItem) => emit({ type: "timeline.item", sessionId: session.id, item: timeline });
    switch (asString(item.kind)) {
      case "answer_markdown": {
        const markdown = asString(item.markdown);
        if (markdown === null || turn.sentText.get(id) === markdown) return;
        turn.sentText.set(id, markdown); // unchanged updates are not re-sent; the item grows by replacement
        emitItem({ type: "assistant_message", id, text: markdown });
        return;
      }
      case "step": {
        const entries = Array.isArray(item.detail) ? item.detail.filter(isRecord) : [];
        const commandText = asString(entries.find((entry) => asString(entry.kind) === "command")?.text);
        const output = entries.filter((entry) => asString(entry.kind) === "output").map((entry) => asString(entry.text) ?? "").filter(Boolean).join("\n");
        const name = asString(item.tool_name) ?? "step";
        const detail: ProviderToolCallDetail =
          commandText !== null
            ? { type: "shell", command: commandText, ...(output ? { output } : {}) }
            : { type: "plain_text", label: name, text: [asString(item.title), output].filter(Boolean).join("\n") || undefined };
        const status = asString(item.status);
        const state = status === "completed" ? "completed" : status === "failed" ? "failed" : status === "cancelled" ? "canceled" : "running";
        const row: ToolCall = {
          type: "tool_call", id, callId: id, name, detail,
          ...(state === "failed"
            ? { status: "failed", error: { message: asString(item.title) ?? "The step failed" } }
            : { status: state, error: null }),
        };
        if (state === "running") turn.openSteps.set(id, row);
        else turn.openSteps.delete(id);
        emitItem(row);
        return;
      }
      default:
        return; // unknown item kinds, including the echoed prompt, are ignored
    }
  }

  function settle(session: Session, turn: Turn, exitStatus: number | null): void {
    if (turn.settled) return;
    turn.settled = true;
    if (turn.graceTimer) clearTimeout(turn.graceTimer);
    if (session.turn === turn) session.turn = null;
    removeTempDir(turn.tempDir);
    if (sessions.get(session.id) !== session) return; // closed: Paseo no longer knows this session
    // Without `turn.cancelled` a session that had started may still be running, so it is not reported as stopped.
    const stopped = turn.stopRequested && session.threadId === null && turn.stopStage < 3;
    const state = turn.terminal ?? (stopped ? "canceled" : "failed");
    for (const row of turn.openSteps.values()) {
      const item = state === "failed"
        ? { ...row, status: "failed" as const, error: { message: "The turn ended before this step finished." } }
        : { ...row, status: state, error: null };
      emit({ type: "timeline.item", sessionId: session.id, item: item as ToolCall });
    }
    if (state === "failed") {
      emit({ type: "session.turn", sessionId: session.id, turnId: turn.turnId, state: "failed", error: failure(session, turn, exitStatus) });
    } else {
      emit({ type: "session.turn", sessionId: session.id, turnId: turn.turnId, state });
    }
  }

  function failure(session: Session, turn: Turn, exitStatus: number | null): { message: string; code?: string } {
    const code = turn.terminalCode ?? turn.streamCode ?? (exitStatus !== null ? (EXIT_CODES[exitStatus] ?? null) : null);
    const meaning = code !== null ? (CODE_MEANINGS[code] ?? null) : null;
    const raw = turn.terminalMessage ?? turn.streamMessage;
    let message = meaning ?? raw ?? (exitStatus !== null ? (EXIT_MEANINGS[exitStatus] ?? null) : null) ?? "The Perplexity CLI run failed.";
    if (meaning && raw && !message.includes(raw)) message = `${message} (${raw})`;
    const webUrl = turn.streamWebUrl ?? session.webUrl;
    if (code === "interaction_required" || code === "confirmation_required") {
      message += webUrl ? ` Finish it on the web: ${webUrl}` : " Open the session on the web to answer it.";
    }
    if (turn.terminal === null && turn.stopRequested) {
      const where = webUrl ?? "the session on the web";
      return { message: `Perplexity did not confirm the stop, so the turn may still be running. Check ${where} before sending another message.` };
    }
    if (turn.terminal === null && turn.sawThread) {
      // Never retry a prompt that already started a session; point at the web session instead.
      message += ` The CLI exited before the turn finished (status ${exitStatus ?? "unknown"}), so the prompt may already be in the Perplexity session. Check ${webUrl ?? "the session on the web"} before sending it again.`;
    }
    return { message, ...(code ? { code } : {}) };
  }

  function interruptSession(sessionId: string, requestId: string): void {
    const session = sessions.get(sessionId);
    emit({ type: "request.completed", requestId });
    const turn = session?.turn;
    if (!session || !turn || turn.settled) return;
    stop(turn);
  }

  function stop(turn: Turn | null): void {
    if (!turn || turn.stopRequested) return;
    turn.stopRequested = true;
    stopFlow(turn);
  }

  /** SIGINT, wait for `turn.cancelled`; a second SIGINT after a grace time; then force-kill. */
  function stopFlow(turn: Turn): void {
    if (turn.settled) return;
    const grace = stopGraceMs();
    if (turn.stopStage < 2) {
      turn.stopStage = (turn.stopStage + 1) as 1 | 2;
      try {
        turn.child.kill("SIGINT");
      } catch {
        /* the process is already gone; the exit path settles the turn */
      }
      turn.graceTimer = setTimeout(() => stopFlow(turn), grace);
      return;
    }
    turn.stopStage = 3;
    void terminateProcess(turn.child).catch(() => undefined);
  }

  function configureSession(
    sessionId: string,
    requestId: string,
    changes: { model?: string | null; mode?: string | null; thinkingOption?: string | null; providerOptions?: Readonly<Record<string, unknown>> },
  ): void {
    const session = sessions.get(sessionId);
    if (!session) throw new Error(`Unknown session: ${sessionId}`);
    const fail = (message: string) => emit({ type: "request.failed", requestId, error: { message } });
    if (session.threadId || session.turn) {
      return fail("The Perplexity session has already started and keeps its model and settings. Create a new agent to change them.");
    }
    const options: SessionOptions = { ...session.options };
    for (const [key, value] of Object.entries(changes.providerOptions ?? {})) {
      if (key !== "incognito" && key !== "runOnThisComputer" && key !== "noProject") return fail(`Unknown option: ${key}`);
      if (value === null) delete options[key as keyof SessionOptions];
      else if (typeof value === "boolean") options[key as keyof SessionOptions] = value;
      else return fail(`Cannot set ${key} to ${JSON.stringify(value)}.`);
    }
    session.options = options;
    if (changes.model !== undefined) session.model = changes.model === null ? catalog?.defaultModel : changes.model;
    if (changes.thinkingOption !== undefined) session.thinking = changes.thinkingOption === null ? undefined : changes.thinkingOption;
    emit({ type: "session.config", sessionId, config: configState(session) });
    emit({ type: "request.completed", requestId });
  }

  function closeSession(sessionId: string, requestId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    stop(session.turn); // asks Perplexity to cancel first, so a cloud turn does not run on
    sessions.delete(sessionId);
    emit({ type: "session.closed", sessionId });
    emit({ type: "request.completed", requestId });
  }

  function configState(session: Session): ProviderConfigState {
    return {
      model: session.model, thinkingOption: session.thinking,
      models: catalog?.models ?? [], modes: [], thinkingOptions: [],
      controls: CONTROLS, providerOptions: { ...session.options },
    };
  }

  return {
    version: 1,
    capabilities,
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      validate(input, capabilities, sessions);
      await handle(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      closed = true;
      for (const session of sessions.values()) stop(session.turn);
      sessions.clear();
      listeners.clear();
    },
  };
}

function validate(input: ProviderInput, capabilities: readonly string[], sessions: Map<string, Session>): void {
  if (input.type === "session.open") {
    if (sessions.has(input.sessionId)) throw new Error(`Session already exists: ${input.sessionId}`);
    requireProviderCapabilities(capabilities, input);
    return;
  }
  if ("sessionId" in input && !sessions.has(input.sessionId)) throw new Error(`Unknown session: ${input.sessionId}`);
  requireProviderCapabilities(capabilities, input);
}

function stopGraceMs(): number {
  const value = Number(process.env.PASEO_PPLX_STOP_GRACE_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_STOP_GRACE_MS;
}

function readOptions(raw: unknown): SessionOptions {
  const options: SessionOptions = {};
  if (!isRecord(raw)) return options;
  for (const key of ["incognito", "runOnThisComputer", "noProject"] as const) {
    if (raw[key] === true || raw[key] === false) options[key] = raw[key];
  }
  return options;
}

function imageExtension(mimeType: string): string {
  return ({ "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" } as Record<string, string>)[mimeType] ?? ".png";
}

function describeAttachment(part: Record<string, unknown>): string | null {
  const title = asString(part.title);
  const url = asString(part.url);
  if (title && url) {
    const branches = asString(part.headRefName) && asString(part.baseRefName) ? `Branch ${part.headRefName} into ${part.baseRefName}` : null;
    return [`${title}: ${url}`, branches, asString(part.body)].filter(Boolean).join("\n\n");
  }
  if (part.type === "review" && Array.isArray(part.comments)) {
    const comments = part.comments.filter(isRecord).map((comment) => {
      const context = isRecord(comment.context) ? comment.context : {};
      const lines = (Array.isArray(context.lines) ? context.lines.filter(isRecord) : [])
        .map((line) => `${line.type === "add" ? "+" : line.type === "remove" ? "-" : " "}${asString(line.content) ?? ""}`);
      const diff = [asString(context.hunkHeader), ...lines].filter((line) => line !== null).map((line) => `    ${line}`);
      return [`${comment.filePath}:${comment.lineNumber} (${comment.side} side)`, ...diff, asString(comment.body) ?? ""].join("\n");
    });
    return [`Review comments on ${asString(part.cwd) ?? "the workspace"}:`, ...comments].join("\n\n");
  }
  return null;
}

function removeTempDir(path: string | null): void {
  if (path) rmSync(path, { recursive: true, force: true });
}

/** What decides which CLI, account and settings answer. Hashed, because Paseo stores the key and it can hold an API key. */
function catalogKey(command: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const names = Object.keys(env).filter((name) => /^(PPLX_|PERPLEXITY_|XDG_)/.test(name) || name === "PATH" || name === "HOME").sort();
  return createHash("sha256").update(JSON.stringify([command, args, names.map((name) => [name, env[name]])])).digest("hex");
}

/** Lookups in flight, by CLI and settings: Perplexity refuses two at the same moment (exit 7). */
const lookups = new Map<string, Promise<ProviderCatalog>>();

function listModels(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<ProviderCatalog> {
  const key = catalogKey(command, args, env);
  const running = lookups.get(key);
  if (running) return running;
  const lookup = readCatalog(command, args, env, true).finally(() => lookups.delete(key));
  lookups.set(key, lookup);
  return lookup;
}

async function readCatalog(command: string, args: string[], env: NodeJS.ProcessEnv, retry: boolean): Promise<ProviderCatalog> {
  let stdout: string;
  try {
    ({ stdout } = await execCommand(command, [...args, "--non-interactive", "computer", "models", "--json", "--efforts"], {
      env,
      timeout: CATALOG_TIMEOUT_MS,
    }));
  } catch (error) {
    const status = isRecord(error) ? asNumber(error.code) : null;
    if (status === 7 && retry) {
      await new Promise((resolve) => setTimeout(resolve, CATALOG_RETRY_MS));
      return readCatalog(command, args, env, false);
    }
    const meaning = status !== null ? (CODE_MEANINGS[EXIT_CODES[status] ?? ""] ?? EXIT_MEANINGS[status]) : undefined;
    throw new Error(meaning ?? errorMessage(error));
  }
  const catalog = parseCatalog(stdout);
  if (!catalog) throw new Error("the CLI's answer could not be read. Update the CLI and try again.");
  return catalog;
}

/** Reads `perplexity computer models --json --efforts`. Presets come first; no model name is typed in here. */
function parseCatalog(stdout: string): ProviderCatalog | null {
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(root)) return null;
  const models = [...readModels(root.modes, "mode"), ...readModels(root.models, "model")];
  if (!models.length) return null;
  const defaultModel = models.find((model) => model.isDefault)?.id;
  return { models, modes: [], ...(defaultModel ? { defaultModel } : {}) };
}

function readModels(raw: unknown, idKey: "mode" | "model"): ProviderModel[] {
  return (Array.isArray(raw) ? raw.filter(isRecord) : []).flatMap((entry) => {
    const id = asString(entry[idKey]);
    if (!id) return [];
    const efforts = Array.isArray(entry.efforts) ? entry.efforts.filter((effort) => typeof effort === "string") : [];
    const defaultEffort = asString(entry.default_effort);
    const description = asString(entry.description);
    return [{
      id,
      label: asString(entry.label) ?? id,
      ...(description ? { description } : {}),
      ...(entry.default === true ? { isDefault: true } : {}),
      ...(efforts.length ? { thinkingOptions: efforts.map((effort) => ({ id: effort, label: effort, ...(effort === defaultEffort ? { isDefault: true } : {}) })) } : {}),
      ...(defaultEffort ? { defaultThinkingOptionId: defaultEffort } : {}),
    }];
  });
}

function defaultThinking(catalog: ProviderCatalog | null, modelId: string | undefined): string | undefined {
  const model = catalog?.models.find((candidate) => candidate.id === modelId);
  return model?.defaultThinkingOptionId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
