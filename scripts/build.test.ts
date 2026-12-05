import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildExtension, createEsbuildOptions, readPackageVersion } from "./build-lib.ts";

function tempOutdir(): string {
  return mkdtempSync(path.join(tmpdir(), "ste-memory-build-"));
}

describe("esbuild 构建链", () => {
  // 构建耗时随 bundle 体积与机器负载波动（全仓并行跑时曾多次超默认 5s）；
  // 构建测试关注产物契约而非速度，超时放宽到 30s。
  const BUILD_TIMEOUT_MS = 30_000;

  it(
    "产物包含插件、SQLite Worker/WASM、manifest 与样式",
    async () => {
      const outdir = tempOutdir();
      try {
        const files = await buildExtension({ outdir });

        expect(files.map((f) => path.basename(f)).sort()).toEqual([
          "index.js",
          "manifest.json",
          "sqlite-worker.js",
          "sqlite3.wasm",
          "style.css",
        ]);

        const manifest = JSON.parse(readFileSync(path.join(outdir, "manifest.json"), "utf8")) as {
          js: string;
          css: string;
          loading_order: number;
          generate_interceptor: string;
        };
        expect(existsSync(path.join(outdir, manifest.js))).toBe(true);
        expect(existsSync(path.join(outdir, manifest.css))).toBe(true);
        const css = readFileSync(path.join(outdir, manifest.css), "utf8");
        expect(css).toContain(".stm-luma");
        expect(css).toContain(".ste\\:rounded-4xl");
        expect(css).toContain("data:font/woff2;base64,");
        expect(css).not.toMatch(/@(?:import|theme|source|custom-variant)\b/);
        expect(css).not.toMatch(/https?:\/\/fonts\.(?:googleapis|gstatic)\.com/);
        expect(css).toContain("#ste-memory-app");
        expect(css).not.toContain(".stm-record-toolbar");
        expect(css).not.toContain(".ui-theme");
        const bundle = readFileSync(path.join(outdir, "index.js"), "utf8");
        expect(bundle).toContain("ste-memory-frontend-host");
        expect(bundle).not.toContain("stm-record-toolbar");
        // The cancellation gate must run before interceptors that can abort(true).
        expect(manifest.loading_order).toBe(-1000);
        expect(manifest.generate_interceptor).toBe("steMemoryGenerationInterceptor");
      } finally {
        rmSync(outdir, { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "浏览器 bundle 无外部模块依赖或 node_modules 路径",
    async () => {
      const outdir = tempOutdir();
      try {
        const { metafile } = await build({
          ...createEsbuildOptions(outdir, false),
          metafile: true,
        });
        // SDK 错误文本可能包含 import 示例，依赖记录只检查实际模块引用。
        expect(Object.values(metafile.outputs).flatMap((output) => output.imports)).toEqual([]);
        const bundle = readFileSync(path.join(outdir, "index.js"), "utf8");
        expect(bundle).not.toContain("node_modules");
      } finally {
        rmSync(outdir, { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "dev 构建产出 sourcemap，prod 构建清理残留 map",
    async () => {
      const outdir = tempOutdir();
      try {
        const devFiles = await buildExtension({ dev: true, outdir });
        expect(devFiles.map((f) => path.basename(f))).toContain("index.js.map");
        expect(existsSync(path.join(outdir, "index.js.map"))).toBe(true);

        await buildExtension({ outdir });
        expect(existsSync(path.join(outdir, "index.js.map"))).toBe(false);
      } finally {
        rmSync(outdir, { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    "manifest.version 与 package.json 一致，且版本号注入 bundle",
    async () => {
      const outdir = tempOutdir();
      try {
        await buildExtension({ outdir });

        const manifest = JSON.parse(readFileSync(path.join(outdir, "manifest.json"), "utf8")) as {
          version: string;
        };
        expect(manifest.version).toBe(readPackageVersion());

        const bundle = readFileSync(path.join(outdir, "index.js"), "utf8");
        // 版本号以字符串字面量注入（define），运行时拼进初始化日志
        expect(bundle).toContain(JSON.stringify(readPackageVersion()));
      } finally {
        rmSync(outdir, { recursive: true, force: true });
      }
    },
    BUILD_TIMEOUT_MS,
  );
});
