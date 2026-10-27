import path from "node:path";
import { buildUI, workspace } from "./build.mjs";

export function uiStyles() {
  let pending = Promise.resolve();
  const styles = path.join(workspace, "packages/ui/src/styles") + path.sep;
  return {
    name: "ste-ui-styles",
    configureServer(server) {
      server.watcher.add(styles);
    },
    async handleHotUpdate(context) {
      if (!path.resolve(context.file).startsWith(styles)) return;
      pending = pending.then(
        () => buildUI(),
        () => buildUI(),
      );
      try {
        await pending;
      } catch (error) {
        context.server.ws.send({
          type: "error",
          err: {
            message: error.message,
            stack: error.stack,
            plugin: "ste-ui-styles",
            id: context.file,
          },
        });
        throw error;
      }
      // The stylesheet and the generated scope module must advance together.
      context.server.ws.send({ type: "full-reload" });
      return [];
    },
  };
}
