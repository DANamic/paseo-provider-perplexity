# Paseo provider plugin for Perplexity

A Paseo plugin that adds **Perplexity** as an agent provider, chatting with Perplexity Computer through the official `perplexity` CLI. A Paseo user picks "Perplexity", sends a message, and the plugin runs one headless `perplexity computer exec` per turn, streaming the CLI's NDJSON events into the Paseo timeline.

This is an independent, community plugin. It is **not made by, endorsed by, or affiliated with Perplexity**.

## What it does

- One turn is one `perplexity --non-interactive computer exec --json --on-interaction deny --verbose=2` process, with the prompt on standard input (never as a command-line argument).
- Follow-up prompts run with `--resume <thread_id>`. The thread id is persisted with the agent, so a chat continues after the Paseo daemon restarts.
- Models, modes (Light, Standard, High, Ultra), and reasoning efforts come from `perplexity computer models --json --efforts`; the CLI's default is the default. No model names are hardcoded.
- `answer_markdown` items become the assistant message (only changed text is re-sent while an answer grows) and `step` items become tool calls with their command and output (that is what `--verbose=2` is for). Unknown events and item kinds are ignored.
- `turn.failed`, `error`, and the process exit code produce a message with the documented meaning: not signed in, out of credits, CLI update needed, temporarily unavailable, or the session needs an answer on the web (with the link).
- Stop sends SIGINT to that process, waits for `turn.cancelled`, sends a second SIGINT after a grace period, then force-kills the CLI. If Perplexity never confirms the stop, the turn is shown as failed with a note to check the session, because it may still be running. Closing the agent stops its turn the same way.
- Your remaining Perplexity credits appear in Paseo's usage panel, read with `perplexity computer usage`, which spends nothing.
- New chats run on **Perplexity Cloud** (`--device cloud`). "Run on this computer" is a separate, clearly named option that is **off by default**, because it lets the agent use files and tools on the machine that runs Paseo. After a force-kill, a command the agent had started there can keep running.

## Setup

Requirements: Paseo 0.22.4 or later, and the Perplexity CLI installed and signed in on the machine that runs the Paseo daemon (`perplexity login`, or `perplexity login --device-auth` over SSH).

```bash
paseo plugin install git:DANamic/paseo-provider-perplexity
```

Settings:

- CLI path and arguments: `agents.providers.perplexity.command` in the Paseo daemon config, for example `["/full/path/to/perplexity"]`.
- A different CLI state folder: set `PPLX_HOME` in `agents.providers.perplexity.env`.
- Per-agent options in the composer: **Incognito** (no memory, session deleted after a day), **Run on this computer** (run on the daemon machine instead of Cloud), **Stay out of Projects** (pass `--no-project`).
- Files Paseo sends are passed with `--attach`; pull requests, issues and review comments go into the prompt as text; image attachments are written to a temporary folder that is deleted after the turn.

## Limits

- The Perplexity CLI cannot take Paseo's host MCP tools, so the provider does not offer or imitate them.
- Credits per turn are not shown: asking the CLI for them (`--usage`) keeps the chat busy for up to 45 seconds after each answer.
- No steering mid-turn; stop the turn and send a new message.
- The model and options are fixed once the chat starts (a resumed Perplexity session keeps them); later changes are refused with that explanation.
- After a daemon restart the chat continues, but earlier messages are not re-rendered in the timeline.
- Cited sources, artifacts, subagent links, notices, plan notes, progress updates, and file diffs from the Perplexity transcript are not rendered.
- Perplexity does not document the output of `perplexity computer models --json`. If a CLI update changes it, the model list fails with a clear message instead of guessing.
- The CLI refuses two model lookups at the same moment, so all agents share one running lookup, tried once more when the CLI is busy.

## Privacy and safety

The plugin never reads, stores, or logs sign-in data; never installs anything; never retries a prompt whose session already started (a run that dies mid-turn fails with the session link and a warning not to resend); sends nothing anywhere except through the CLI; and has no telemetry and no runtime dependencies (host-provided modules only).

## Development

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
```

The tests run against a fake CLI (`test/fake-perplexity.mjs`) that replays a real recorded turn (`test/sample-turn.ndjson`) plus synthetic streams: growing text, tool steps, every documented exit code, stop and resume, unconfirmed stops, unknown events, broken JSON lines, chunks cut mid-line and mid-UTF-8, and prompts with quotes and newlines.

## License

MIT. See `LICENSE`.

The icon is from [Simple Icons](https://github.com/simple-icons/simple-icons) (CC0). The mark belongs to Perplexity.
