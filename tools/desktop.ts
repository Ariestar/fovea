// Development entry point for a running local fovead. Never bundle the daemon config.
import { resolve } from "node:path";

const path = Bun.argv[2];
if (!path) throw new Error("Usage: bun tools/desktop.ts <local-fovead-config.json>");
const { token, port = 47831 } = await Bun.file(resolve(path)).json();
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("Use the fixed port of your local daemon.");
}
if (typeof token !== "string" || !/^[!-~]{32,256}$/.test(token)) {
  throw new Error("Invalid local daemon token.");
}
const desktop = Bun.spawn(["nsh", "run", ".", "--auto-reload"], {
  cwd: resolve(import.meta.dir, "../apps/fovea"),
  env: { ...process.env, FOVEA_LOCAL_PORT: String(port), FOVEA_LOCAL_TOKEN: token },
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exitCode = await desktop.exited;
