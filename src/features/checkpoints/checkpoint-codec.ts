import type { MemorySpaceBackup } from "../backup/index.ts";
import { migrateMemorySpaceSnapshot } from "../memory-snapshot/snapshot-migration.ts";
import type { CheckpointPayload, ChatPrefix } from "./checkpoint-model.ts";

/** 同步 SHA-256 用于同步读取/写入门控；HTTP 局域网 ST 同样可用。 */
const ROUND_CONSTANTS = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotate = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));
export function sha256(text: string): string {
  const input = new TextEncoder().encode(text);
  const bytes = new Uint8Array(Math.ceil((input.length + 9) / 64) * 64);
  bytes.set(input);
  bytes[input.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setBigUint64(bytes.length - 8, BigInt(input.length) * 8n);
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < bytes.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      words[i] = view.getUint32(offset + i * 4);
    }
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!;
      const y = words[i - 2]!;
      words[i] =
        words[i - 16]! +
        (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) +
        words[i - 7]! +
        (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = Array.from(hash) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let i = 0; i < 64; i++) {
      const first =
        (h +
          (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) +
          ((e & f) ^ (~e & g)) +
          ROUND_CONSTANTS[i]! +
          words[i]!) |
        0;
      const second =
        ((rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [a, b, c, d, e, f, g, h] = [(first + second) | 0, a, b, c, (d + first) | 0, e, f, g];
    }
    [a, b, c, d, e, f, g, h].forEach((value, i) => {
      hash[i] = hash[i]! + value;
    });
  }
  return Array.from(hash, (value) => value.toString(16).padStart(8, "0")).join("");
}

export interface PrefixMessage {
  readonly mes: string;
  readonly name: string;
  readonly is_user: boolean;
  readonly systemType: string | null;
}
/** 只投影填表语义，隐藏、书签链接、时间和未选中的 swipe 不参与。 */
export function projectMessages(messages: readonly unknown[]): readonly PrefixMessage[] {
  return messages.map((message, index) => {
    if (typeof message !== "object" || message === null) {
      throw new Error(`楼层 #${index} 消息损坏`);
    }
    const item = message as Record<string, unknown>;
    const extra =
      typeof item.extra === "object" && item.extra !== null
        ? (item.extra as Record<string, unknown>)
        : undefined;
    if (
      typeof item.mes !== "string" ||
      typeof item.name !== "string" ||
      (item.is_user !== undefined && typeof item.is_user !== "boolean")
    ) {
      throw new Error(`楼层 #${index} 消息语义字段损坏`);
    }
    return {
      mes: item.mes,
      name: item.name,
      is_user: item.is_user === true,
      // ST /hide 与 /unhide 改写 is_system；真正消息类型使用稳定的 extra.type。
      systemType: typeof extra?.type === "string" ? extra.type : null,
    };
  });
}
export function capturePrefix(
  messages: readonly PrefixMessage[],
  length = messages.length,
): ChatPrefix {
  if (length > messages.length) {
    throw new Error("对话前缀已被截断");
  }
  return {
    version: 1,
    length,
    digest: sha256(`ste-memory-prefix-v1\n${JSON.stringify(messages.slice(0, length))}`),
  };
}
export function prefixCompatible(prefix: ChatPrefix, messages: readonly PrefixMessage[]): boolean {
  return (
    messages.length >= prefix.length &&
    capturePrefix(messages, prefix.length).digest === prefix.digest
  );
}
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
export async function encodeCheckpoint(
  snapshot: MemorySpaceBackup,
  includeHistory: boolean,
): Promise<{ hash: string; payload: CheckpointPayload; binary: Uint8Array<ArrayBuffer> }> {
  const projected = { ...snapshot, history: includeHistory ? snapshot.history : [] };
  const text = canonicalJson(projected);
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const binary = new Uint8Array(await new Response(stream).arrayBuffer());
  let encoded = "";
  for (const byte of binary) {
    encoded += String.fromCharCode(byte);
  }
  return {
    hash: sha256(text),
    binary,
    payload: {
      encoding: "gzip-base64-v1",
      schemaVersion: snapshot.schemaVersion,
      data: btoa(encoded),
    },
  };
}
export async function decodeCheckpoint(
  payload: CheckpointPayload,
  hash: string,
): Promise<MemorySpaceBackup> {
  if (payload.encoding !== "gzip-base64-v1") {
    throw new Error("回溯点压缩版本无法识别");
  }
  const bytes = Uint8Array.from(atob(payload.data), (char) => char.charCodeAt(0));
  const text = await new Response(
    new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).text();
  if (sha256(text) !== hash) {
    throw new Error("回溯点内容摘要不一致，原始载荷已保留");
  }
  return migrateMemorySpaceSnapshot({ version: payload.schemaVersion, snapshot: JSON.parse(text) });
}
