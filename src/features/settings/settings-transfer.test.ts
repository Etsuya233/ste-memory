import { describe, it, expect } from "vitest";
import { DEFAULT_SETTINGS, mergeSettings } from "./plugin-settings.ts";
import { serializeSettings, parseSettingsFile } from "./settings-transfer.ts";

describe("全局配置文件", () => {
  it("完整保留连接、选择、密钥、自定义请求头及其他设置", () => {
    const common = { model: "model", maxInputChars: 2048, timeoutSeconds: 60 };
    const baseUrl = "https://example.test/v1";
    const settings = mergeSettings({
      agentConnections: [
        {
          id: "a",
          name: "test",
          baseUrl,
          model: "test",
          apiKey: "agent-key",
          sessionMode: "custom",
          sessionHeader: "X-Session-Id",
          customHeaders: { Authorization: "Bearer test", "X-Test": "test" },
        },
      ],
      queryChatConnectionId: "a",
      fillTaskConnectionId: "a",
      embeddingConnection: { ...common, baseUrl, apiKey: "embedding-key" },
      rerank: {
        enabled: true,
        candidateLimit: 30,
        connection: { ...common, endpoint: baseUrl + "/rerank", apiKey: "rerank-key" },
      },
      entryPlacement: "both",
      macroName: "global",
      vectorQueuePaused: true,
    });
    const text = serializeSettings(settings, "1.2.3");
    expect(JSON.parse(text)).toMatchObject({
      format: "ste-memory-config",
      version: 1,
      pluginVersion: "1.2.3",
      exportedAt: expect.any(String),
    });
    expect(parseSettingsFile(text).settings).toStrictEqual(settings);
    expect(text).toContain("Bearer test");
  });
  function file(settings: unknown, version = 1) {
    return JSON.stringify({ format: "ste-memory-config", version, settings });
  }
  it("复用缺省值和悬空引用回退，提示旧规则清空", () => {
    const result = parseSettingsFile(
      file({
        enabled: false,
        extra: true,
        queryChatConnectionId: "missing",
        cleaningSchemaVersion: 2,
        cleaningRuleLists: [{ id: "old" }],
      }),
    );
    expect(result.resetsCleaning).toBe(true);
    expect(result.settings).toEqual({ ...DEFAULT_SETTINGS, enabled: false });
  });
  it.each([
    "{",
    "{}",
    file(null),
    file([]),
    file({}),
    file({ unknown: 1 }),
    file(DEFAULT_SETTINGS, 2),
    file({ cleaningSchemaVersion: 999 }),
    file({ macroSchemaVersion: 999 }),
  ])("拒绝无效文件或不支持的版本 %#", (text) => {
    expect(() => parseSettingsFile(text)).toThrow();
  });
});
