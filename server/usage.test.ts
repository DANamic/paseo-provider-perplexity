import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { createPerplexityUsage } from "./usage.js";

const fakeCli = fileURLToPath(new URL("../test/fake-perplexity.mjs", import.meta.url));
const source = createPerplexityUsage();
const launch = (env: Record<string, string> = {}) => ({ command: process.execPath, args: [fakeCli], env });

afterEach(() => {
  delete process.env.FAKE_PPLX_SCENARIO;
});

it("shows the credit balance", async () => {
  const [account] = await source.discover({ kind: "global", launch: launch() });
  expect(await source.fetch(account.input)).toEqual({
    status: "available",
    windows: [],
    balances: [{ id: "credits", label: "Credits", remaining: 1234.57, unit: "credits", tone: "ok" }],
  });
});

it("keeps where the login is, and never a token", async () => {
  const [account] = await source.discover({ kind: "global", launch: launch({ PPLX_HOME: "/made/up", PERPLEXITY_API_KEY: "made-up-secret" }) });
  expect(account.input).toMatchObject({ env: { PPLX_HOME: "/made/up" } });
  expect(JSON.stringify(account)).not.toContain("made-up-secret");
  const [other] = await source.discover({ kind: "global", launch: launch({ PPLX_HOME: "/another" }) });
  expect(other.key).not.toBe(account.key);
});

it("shows no card for another provider or without the CLI", async () => {
  expect(await source.discover({ kind: "session", provider: "claude", env: {}, launch: launch() })).toEqual([]);
  expect(await source.discover({ kind: "global", launch: { command: "/no/such/perplexity", args: [], env: {} } })).toEqual([]);
});

it("reports a failed reading without the CLI's own words", async () => {
  const [account] = await source.discover({ kind: "global", launch: launch() });
  process.env.FAKE_PPLX_SCENARIO = "usage-bad";
  const report = await source.fetch(account.input);
  expect(report).toMatchObject({ status: "error" });
  expect(JSON.stringify(report)).not.toContain("someone@example.com");
});
