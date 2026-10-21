import { afterEach, describe, expect, it, vi } from "vitest";
import { requestEmbeddings } from "./embedding-client.ts";

const connection = {
  baseUrl: "https://example.test/v1/",
  apiKey: "key",
  model: "embedding",
  dimensions: 2,
  maxInputChars: 2000,
};
afterEach(() => vi.unstubAllGlobals());

describe("embedding protocol", () => {
  it("orders the response and sends only model input encoding and authentication", async () => {
    const fetch = vi.fn(async () =>
      Response.json({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetch);
    const result = await requestEmbeddings(
      connection,
      ["one", "two"],
      new AbortController().signal,
    );
    expect(result.map((row) => [...row])).toEqual([
      [1, 0],
      [0, 1],
    ]);
    const [url, request] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example.test/v1/embeddings");
    expect(JSON.parse(request.body as string)).toEqual({
      model: "embedding",
      input: ["one", "two"],
      encoding_format: "float",
    });
  });

  it.each([
    { data: [] },
    { data: [{ index: 1, embedding: [1, 2] }] },
    { data: [{ index: 0, embedding: [1] }] },
    { data: [{ index: 0, embedding: [0, 0] }] },
    { data: [{ index: 0, embedding: [1e100, 0] }] },
  ])("rejects incompatible vector responses %j", async (body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(body)),
    );
    await expect(
      requestEmbeddings(connection, ["one"], new AbortController().signal),
    ).rejects.toThrow();
  });
});
