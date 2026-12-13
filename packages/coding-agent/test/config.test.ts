import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDefaultConfig,
  loadConfig,
  resolveApiKey,
  resolveModel,
  type CletusConfig,
} from "../src/config.js";

function config(): CletusConfig {
  return {
    providers: {
      openai: { baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY" },
      anthropic: { baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY" },
    },
    models: [
      {
        provider: "anthropic",
        id: "deepseek-v4.1-flash-1017",
        ref: "aliyun-token-plan/deepseek-v4.1-flash-1017",
        baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic",
        apiKeyId: "aliyun-token-plan",
        contextWindow: 983616,
        maxOutputTokens: 32768,
      },
    ],
    compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
    maxTurns: 500,
    maxAutoContinues: 3,
    webSearch: { enabled: false, order: [], timeoutSeconds: 30 },
    skillOverrides: {},
    agentOverrides: {},
    permissions: { allowWrite: [] },
    tui: {
      showThinking: false,
      theme: "dark",
      keybindings: {},
      symbols: { preset: "nerd", overrides: {} },
    },
    defaultModel: "aliyun-token-plan/deepseek-v4.1-flash-1017",
  };
}

describe("resolveModel", () => {
  it("resolves a model by its ref", () => {
    const model = resolveModel(config(), { keys: {} }, "aliyun-token-plan/deepseek-v4.1-flash-1017");
    expect(model.ref).toBe("aliyun-token-plan/deepseek-v4.1-flash-1017");
  });

  // The bash tool exports CLETUS_MODEL as `${provider}/${id}`, and nested
  // cletus runs read it back. If that form does not resolve, every resume
  // started from inside a cletus session dies with "Unknown model".
  it("resolves a model by provider/id", () => {
    const model = resolveModel(config(), { keys: {} }, "anthropic/deepseek-v4.1-flash-1017");
    expect(model.ref).toBe("aliyun-token-plan/deepseek-v4.1-flash-1017");
  });

  it("resolves a model by bare id", () => {
    const model = resolveModel(config(), { keys: {} }, "deepseek-v4.1-flash-1017");
    expect(model.ref).toBe("aliyun-token-plan/deepseek-v4.1-flash-1017");
  });

  it("still rejects an unknown reference", () => {
    expect(() => resolveModel(config(), { keys: {} }, "nope/nope")).toThrow(/Unknown model/);
  });

  it("passes supportsImages through resolveModel", () => {
    const cfg = config();
    cfg.models.push({
      provider: "openai",
      id: "no-vision",
      contextWindow: 100000,
      maxOutputTokens: 1000,
      supportsImages: false,
    });
    expect(resolveModel(cfg, { keys: {} }, "openai/no-vision").supportsImages).toBe(false);
    expect(
      resolveModel(cfg, { keys: {} }, "aliyun-token-plan/deepseek-v4.1-flash-1017").supportsImages,
    ).toBeUndefined();
  });

  it("agentOverrides defaults and merges", async () => {
    expect(createDefaultConfig().agentOverrides).toEqual({});
    const home = await mkdtemp(join(tmpdir(), "cletus-cfg-"));
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ agentOverrides: { explore: "off" } }),
      "utf8",
    );
    const cfg = await loadConfig(home);
    expect(cfg.agentOverrides).toEqual({ explore: "off" });
  });
});

describe("resolveApiKey", () => {
  const savedEnv = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined): void => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  afterEach(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
  });

  it("does not fall back to provider apiKeyEnv when model.apiKeyId is explicitly set and missing", () => {
    setEnv("ANTHROPIC_API_KEY", "sk-ant-real-secret");
    const cfg = config();
    const model = resolveModel(cfg, { keys: {} }, "aliyun-token-plan/deepseek-v4.1-flash-1017");
    expect(resolveApiKey(cfg, { keys: {} }, model)).toBeUndefined();
  });

  it("does not fall back to provider apiKeyEnv when model.apiKeyEnv is explicitly set and unset", () => {
    setEnv("OPENAI_API_KEY", "sk-openai-real-secret");
    setEnv("CUSTOM_MODEL_KEY", undefined);
    const cfg = config();
    cfg.models.push({
      provider: "openai",
      id: "gpt-custom",
      apiKeyEnv: "CUSTOM_MODEL_KEY",
      contextWindow: 128000,
      maxOutputTokens: 4096,
    });
    const model = resolveModel(cfg, { keys: {} }, "openai/gpt-custom");
    expect(resolveApiKey(cfg, { keys: {} }, model)).toBeUndefined();
  });

  it("does not fall back to provider apiKeyEnv when model.baseUrl differs from provider baseUrl", () => {
    setEnv("OPENAI_API_KEY", "sk-openai-real-secret");
    const cfg = config();
    cfg.models.push({
      provider: "openai",
      id: "ollama-llama",
      baseUrl: "http://localhost:11434/v1",
      contextWindow: 128000,
      maxOutputTokens: 4096,
    });
    const model = resolveModel(cfg, { keys: {} }, "openai/ollama-llama");
    expect(resolveApiKey(cfg, { keys: {} }, model)).toBeUndefined();
  });

  it("falls back to provider apiKeyEnv when baseUrl matches provider baseUrl ignoring trailing slash", () => {
    setEnv("OPENAI_API_KEY", "sk-openai-real-secret");
    const cfg = config();
    cfg.models.push({
      provider: "openai",
      id: "gpt-4o",
      baseUrl: "https://api.openai.com/v1/",
      contextWindow: 128000,
      maxOutputTokens: 4096,
    });
    const model = resolveModel(cfg, { keys: {} }, "openai/gpt-4o");
    expect(resolveApiKey(cfg, { keys: {} }, model)).toBe("sk-openai-real-secret");
  });

  it("uses explicit model credentials even when baseUrl differs from provider", () => {
    setEnv("ANTHROPIC_API_KEY", "sk-ant-real-secret");
    const cfg = config();
    const model = resolveModel(cfg, { keys: {} }, "aliyun-token-plan/deepseek-v4.1-flash-1017");
    expect(resolveApiKey(cfg, { keys: { "aliyun-token-plan": "sk-aliyun" } }, model)).toBe(
      "sk-aliyun",
    );
  });
});