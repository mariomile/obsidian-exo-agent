/**
 * Upgrade guard for 0.51.x → 0.52 (provider profiles + opencode): an existing
 * Claude or Codex user must load the same settings, resolve the same CLI,
 * model and session signature fields, and keep background work on Claude.
 */
import { describe, expect, test } from "vitest";
import { DEFAULT_SETTINGS, defaultModel, stripObsoleteSettings, type MVASettings } from "../src/settings-schema";
import { PROFILES, providerStr, utilityProviderFor } from "../src/providers/profiles";
import { sessionSignature } from "../src/core/session-signature";
import { catalogsFromCache } from "../src/session-caps-cache";

/** The provider-related keys a 0.51.1 data.json carries. */
const saved051 = {
  provider: "codex",
  claudeModel: "claude-opus-5-5",
  codexModel: "gpt-6-astra",
  claudeBin: "/opt/homebrew/bin/claude",
  codexBin: "/usr/local/bin/codex",
  claudeCustomModels: "claude-opus-4-7",
  codexCustomModels: "gpt-5.5",
  claudeHiddenModels: ["claude-opus-4-6"],
  codexHiddenModels: [],
  codexSandbox: "workspace-write",
  codexApproval: "on-request",
  backgroundModel: "claude-sonnet-5-5",
} as const;

const load = (data: object): MVASettings => {
  const s = Object.assign({}, DEFAULT_SETTINGS, data) as MVASettings;
  stripObsoleteSettings(s);
  return s;
};

describe("upgrade from 0.51.1", () => {
  test("every saved provider key survives the load, opencode keys start empty", () => {
    const s = load(saved051);
    for (const [k, v] of Object.entries(saved051)) expect(s[k as keyof MVASettings]).toEqual(v);
    expect(s.opencodeBin).toBe("");
    expect(s.opencodeModel).toBe("");
  });

  test("bin and model resolve to the same keys the old ternaries read", () => {
    const s = load(saved051);
    expect(providerStr(s, "claude", "bin")).toBe(saved051.claudeBin);
    expect(providerStr(s, "codex", "bin")).toBe(saved051.codexBin);
    expect(defaultModel(s, "claude")).toBe(saved051.claudeModel);
    expect(defaultModel(s, "codex")).toBe(saved051.codexModel);
    expect(PROFILES.claude.cliName).toBe("claude");
    expect(PROFILES.codex.cliName).toBe("codex");
  });

  test("background work stays on Claude for Claude and Codex users", () => {
    expect(utilityProviderFor("claude")).toBe("claude");
    expect(utilityProviderFor("codex")).toBe("claude");
    expect(utilityProviderFor("opencode")).toBe("opencode");
    const s = load(saved051);
    expect(PROFILES.claude.utility.title(s)).toEqual({ model: "claude-haiku-5-5", effort: "low" });
    expect(PROFILES.claude.utility.pass(s)).toBe("claude-sonnet-5-5");
    expect(PROFILES.claude.utility.pass(s, "claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  test("the session signature still tracks the Codex sandbox, approval and binary", () => {
    const s = load(saved051);
    const c = { id: "x", provider: "codex" as const, model: "gpt-6-astra" };
    const base = sessionSignature(c, s, "{}");
    expect(sessionSignature(c, { ...s, codexSandbox: "read-only" }, "{}")).not.toBe(base);
    expect(sessionSignature(c, { ...s, codexApproval: "never" } as MVASettings, "{}")).not.toBe(base);
    expect(sessionSignature(c, { ...s, codexBin: "/x/codex" }, "{}")).not.toBe(base);
    const k = { id: "y", provider: "claude" as const, model: "claude-opus-5-5" };
    expect(sessionSignature(k, { ...s, claudeBin: "/x/claude" }, "{}")).not.toBe(sessionSignature(k, s, "{}"));
    expect(sessionSignature(k, { ...s, codexSandbox: "read-only" }, "{}")).toBe(sessionSignature(k, s, "{}"));
  });

  test("a 0.51 session-caps cache keeps the live Codex model list", () => {
    const models = [{ id: "gpt-6-astra", label: "GPT-6 Astra" }];
    expect(catalogsFromCache({ models })).toEqual({ codex: models });
    expect(catalogsFromCache({ models: [] })).toEqual({});
    expect(catalogsFromCache(null)).toEqual({});
  });
});
