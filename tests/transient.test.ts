/**
 * runTransient is the lifecycle every one-shot caller now shares (inline edit,
 * AI titles, background passes). It must keep the 0.51 contract: tool-less,
 * fast startup, usage read before dispose, dispose on abort and at the end.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../src/providers/types";
import { DEFAULT_SETTINGS } from "../src/settings-schema";

const calls: { opts: Record<string, unknown>; disposed: string[]; disposedBeforeUsage: boolean }[] = [];
const resolved: { name: string; bin: string }[] = [];

vi.mock("../src/cli", () => ({
  resolveCli: async (name: string, bin: string) => {
    resolved.push({ name, bin });
    return { path: bin || name, pathEnv: "" };
  },
}));

vi.mock("../src/providers/registry", () => {
  const make = () => ({
    createSession: (opts: Record<string, unknown>) => {
      const rec = { opts, disposed: [] as string[], disposedBeforeUsage: false };
      calls.push(rec);
      let hang: (() => void) | null = null;
      return {
        onCaps: undefined as undefined | (() => void),
        async send(prompt: string, on: (e: AgentEvent) => void) {
          if (prompt === "hang") return new Promise<void>((r) => { hang = r; });
          on({ kind: "text-delta", text: "Hello " } as AgentEvent);
          on({ kind: "text-delta", text: "world" } as AgentEvent);
        },
        lastTurnTokens() {
          rec.disposedBeforeUsage = rec.disposed.length > 0;
          return 42;
        },
        dispose(reason: string) {
          rec.disposed.push(reason);
          hang?.();
        },
      };
    },
    models: () => [],
  });
  return { ADAPTERS: { claude: make(), codex: make(), opencode: make() } };
});

const { runTransient } = await import("../src/providers/transient");

beforeEach(() => {
  calls.length = 0;
  resolved.length = 0;
});

const settings = { ...DEFAULT_SETTINGS, claudeBin: "/b/claude", codexBin: "/b/codex", opencodeBin: "/b/opencode" };

describe("runTransient", () => {
  it.each([
    ["claude", "/b/claude"],
    ["codex", "/b/codex"],
    ["opencode", "/b/opencode"],
  ] as const)("%s: resolves its own CLI, runs tool-less, returns the text and usage", async (provider, bin) => {
    const usage: number[] = [];
    const out = await runTransient({
      provider, settings, cwd: "/v", model: "m", effort: "low", prompt: "p",
      signal: new AbortController().signal, tag: "title", onUsage: (t) => usage.push(t),
    });
    expect(out).toBe("Hello world");
    expect(resolved).toEqual([{ name: provider, bin }]);
    expect(calls[0].opts).toMatchObject({ toolsEnabled: false, fastStartup: true, permissionMode: "default", model: "m", effort: "low", cwd: "/v" });
    expect(usage).toEqual([42]);
    expect(calls[0].disposedBeforeUsage).toBe(false);
    expect(calls[0].disposed).toEqual(["title-run-end"]);
  });

  it("aborting disposes the session", async () => {
    const ctrl = new AbortController();
    const run = runTransient({ provider: "claude", settings, cwd: "/v", model: "m", effort: "low", prompt: "hang", signal: ctrl.signal, tag: "utility-pass" });
    await new Promise((r) => setTimeout(r, 0));
    ctrl.abort();
    await run;
    expect(calls[0].disposed[0]).toBe("utility-pass-aborted");
  });
});
