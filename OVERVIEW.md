Adds Perplexity Computer as an agent provider for Paseo. A Paseo user picks "Perplexity", writes a message, and chats with Perplexity Computer through the official `perplexity` command-line tool. This is an independent community plugin: it is not made by, endorsed by, or affiliated with Perplexity.

Each message starts one headless `perplexity computer exec` run. The plugin streams the CLI's event feed into the Paseo timeline: the answer's text and each tool step with its command and output. The Perplexity session's id is saved with the agent, so follow-up messages resume the same chat and a chat keeps going after the Paseo daemon restarts.

New chats run on Perplexity Cloud. The "Run on this computer" option runs them on the machine that runs Paseo instead, where the agent can read and change that machine's files and use its tools; it is off by default for exactly that reason.

Your remaining Perplexity credits appear in Paseo's usage panel. The plugin reads them with `perplexity computer usage`, which spends nothing.

Setup: the Perplexity CLI must be installed and signed in on the machine that runs the Paseo daemon. Sign in there with `perplexity login` (or `perplexity login --device-auth` over SSH). If the CLI is not on the PATH, point Paseo at it with `agents.providers.perplexity.command` in the daemon config; set `PPLX_HOME` through `agents.providers.perplexity.env` to use a separate CLI state folder. Requires Paseo 0.22.4 or later.

Settings and behavior:

- Models, modes, and reasoning efforts come from `perplexity computer models`; the CLI's default model is the default. Nothing is hardcoded.
- "Incognito" starts the chat without memory, and Perplexity deletes it after a day.
- "Stay out of Projects" stops the chat being filed into a Perplexity Project.
- A model, effort, or option change applies before the chat starts; once the first message is sent, the Perplexity session keeps them, so the change is refused with that explanation.
- Files are passed with `--attach`; pull requests, issues and review comments go into the prompt as text; image attachments are written to a temporary folder that is deleted after the turn.
- Stop ends the CLI process for that turn only: the plugin sends SIGINT, waits for the CLI to confirm the stop, sends a second SIGINT after a grace period, then force-kills. If Perplexity does not confirm the stop, the turn is shown as failed with a note to check the session, because it may still be running.

Where data goes: prompts, attachments, and tool results are sent to Perplexity through its CLI, the same as running the CLI yourself. Cloud sessions run on Perplexity's servers; "Run on this computer" sessions run on the daemon machine. The plugin itself collects nothing, sends nothing anywhere except through the CLI, never reads or stores sign-in data, never installs anything, and never resends a prompt whose session already started.

Limits: the Perplexity CLI cannot take Paseo's host MCP tools, so those are not offered and not imitated. There is no steering mid-turn. Credits per turn are not shown, because asking the CLI for them keeps the chat busy for up to 45 seconds after each answer. The model and options are fixed once a chat starts. After a daemon restart the chat continues, but earlier messages are not re-rendered in the timeline. Some transcript items (cited sources, artifacts, subagents, notices, plan notes, progress updates, file diffs) are not shown. A turn that needs an answer on the web fails with the session's link instead of a prompt.
