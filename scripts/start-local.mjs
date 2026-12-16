import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { startPythonServer } from "./python-server.mjs";

// Python MCP server only, without the tunnel. Settings come from .env.local like npm start.
const file = await readFile(".env.local", "utf8").catch((error) => (error.code === "ENOENT" ? "" : Promise.reject(error)));
const settings = { ...parseEnv(file), ...process.env };
const { child, ready } = startPythonServer(Number(settings.CASEFILE_PORT || 8787), { settings, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill());
child.once("exit", (code) => { process.exitCode = code ?? 0; });
ready.catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
