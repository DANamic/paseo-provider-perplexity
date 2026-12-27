import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createPerplexityProvider } from "./server/provider.js";
import { createPerplexityUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createPerplexityProvider());
  server.registerUsageSource(createPerplexityUsage());
  return () => {};
}
