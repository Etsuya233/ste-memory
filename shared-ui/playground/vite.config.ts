import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { uiStyles } from "../scripts/vite-ui-styles.mjs";

export default defineConfig({
  plugins: [uiStyles()],
  server: { host: "127.0.0.1" },
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: [
      {
        find: /^@ste\/ui$/,
        replacement: fileURLToPath(new URL("../packages/ui/src/index.ts", import.meta.url)),
      },
    ],
  },
});
