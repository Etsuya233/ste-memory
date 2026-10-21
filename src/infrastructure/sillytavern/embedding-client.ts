import type { EmbeddingConnection } from "../../features/settings/plugin-settings.ts";

/** OpenAI embeddings wire protocol. Direct browser requests require endpoint CORS support. */
export async function requestEmbeddings(
  connection: EmbeddingConnection,
  texts: readonly string[],
  signal: AbortSignal,
): Promise<readonly Float32Array[]> {
  if (!texts.length) return [];
  if (texts.some((text) => !text.trim() || Array.from(text).length > connection.maxInputChars))
    throw new Error("Embedding 输入为空或超过字符上限");
  const response = await fetch(`${connection.baseUrl.replace(/\/+$/, "")}/embeddings`, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      ...(connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {}),
    },
    body: JSON.stringify({ model: connection.model, input: texts, encoding_format: "float" }),
  });
  if (!response.ok)
    throw new Error(`Embedding 请求失败（${response.status}）：${await response.text()}`);
  const body = (await response.json()) as { data?: { index: number; embedding: number[] }[] };
  if (!Array.isArray(body.data) || body.data.length !== texts.length)
    throw new Error("Embedding 响应数量不匹配");
  const ordered = [...body.data].sort((a, b) => a.index - b.index);
  return ordered.map((item, index) => {
    if (
      item.index !== index ||
      !Array.isArray(item.embedding) ||
      item.embedding.length !== connection.dimensions ||
      item.embedding.some((value) => typeof value !== "number" || !Number.isFinite(value)) ||
      item.embedding.every((value) => value === 0)
    )
      throw new Error("Embedding 响应的序号、维度或数值无效");
    const vector = new Float32Array(item.embedding);
    if (vector.some((value) => !Number.isFinite(value)))
      throw new Error("Embedding 数值超过 Float32 范围");
    return vector;
  });
}
