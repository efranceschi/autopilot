/**
 * Entry point. Loads the server through a dynamic import, so that when an
 * update leaves a version that cannot load or start, the previous commit is
 * put back and started instead (update/restart.ts).
 */
import { bootWithRollback } from "./update/restart.js";

await bootWithRollback(async () => {
  const { start } = await import("./server-main.js");
  await start();
});
