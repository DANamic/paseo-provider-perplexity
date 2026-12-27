import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  balanceToneFromRemaining,
  hashAccountKey,
  type UsageReport,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";

// Where the CLI keeps its login. Names of places only: a token never goes into the account's input.
const LOCATORS = ["PPLX_HOME", "PERPLEXITY_CLI_CREDENTIAL_STORE"] as const;

const inputSchema = z.object({ command: z.string().min(1), args: z.array(z.string()), env: z.record(z.string(), z.string()) }).strict();
const answerSchema = z.object({ balance: z.object({ credits: z.number().finite() }) });

export function createPerplexityUsage(): UsageSourceRegistration {
  return {
    id: "perplexity",
    label: "Perplexity",
    icon: "icon.svg",
    provider: "perplexity",
    providers: ["perplexity"],
    locatorEnvKeys: LOCATORS,
    input: inputSchema,
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== "perplexity") return [];
      const { command = "perplexity", args = [], env: launchEnv = {} } = scope.launch ?? {};
      const all: NodeJS.ProcessEnv = { ...process.env, ...launchEnv, ...(scope.kind === "session" ? scope.env : {}) };
      try {
        await promisify(execFile)(command, [...args, "--version"], { env: all, timeout: 10_000, windowsHide: true });
      } catch {
        return []; // not installed: no card
      }
      const env = Object.fromEntries(LOCATORS.flatMap((name) => (all[name] ? [[name, all[name]]] : [])));
      return [{ key: hashAccountKey(JSON.stringify([command, args, env])), provider: "perplexity", input: { command, args, env } }];
    },
    async fetch(input): Promise<UsageReport> {
      const { command, args, env } = inputSchema.parse(input);
      try {
        const { stdout } = await promisify(execFile)(command, [...args, "--non-interactive", "computer", "usage", "--json"], {
          env: { ...process.env, ...env },
          timeout: 30_000,
          windowsHide: true,
        });
        const { credits } = answerSchema.parse(JSON.parse(stdout)).balance;
        const remaining = Math.round(credits * 100) / 100;
        return {
          status: "available",
          windows: [],
          balances: [{ id: "credits", label: "Credits", remaining, unit: "credits", tone: balanceToneFromRemaining(remaining) }],
        };
      } catch {
        // The CLI's own output can name the account, so it is not passed on.
        return { status: "error", error: "Could not read the credit balance. Check the sign-in with `perplexity account`." };
      }
    },
  };
}
