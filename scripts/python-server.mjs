import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const venvPython = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";

export function pythonExecutable(settings = process.env) {
  if (settings.CASEFILE_PYTHON) return settings.CASEFILE_PYTHON;
  const local = fileURLToPath(new URL(`../${venvPython}`, import.meta.url));
  return existsSync(local) ? local : "python";
}

// Starts the Python MCP server and resolves once it prints its address. Port 0 picks a free port.
export function startPythonServer(port, { settings = process.env, stdio = "pipe" } = {}) {
  const child = spawn(pythonExecutable(settings), ["-m", "casefile", String(port)], {
    cwd: root,
    env: {
      ...process.env, PYTHONPATH: fileURLToPath(new URL("../src", import.meta.url)), PYTHONUTF8: "1", PYTHONUNBUFFERED: "1",
      // The dialogue database path in .env.local is relative to where npm was started, not to the server.
      ...(settings.CASEFILE_DB && { CASEFILE_DB: settings.CASEFILE_DB === ":memory:" ? ":memory:" : resolve(settings.CASEFILE_DB) }),
    },
    stdio: ["ignore", "pipe", stdio === "inherit" ? "inherit" : "pipe"],
    windowsHide: true,
  });
  const ready = new Promise((resolve, reject) => {
    let output = "";
    const collect = (chunk) => {
      output += chunk;
      if (stdio === "inherit") process.stdout.write(chunk);
      const url = /casefile-ai MCP at (http:\/\/\S+)/.exec(output)?.[1];
      if (url) resolve(url);
    };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr?.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.once("error", (error) => reject(Object.assign(new Error(
      `Python을 실행하지 못했습니다 (${error.code}). .venv를 만들거나 CASEFILE_PYTHON을 설정하세요.`), { cause: error })));
    child.once("exit", (code) => reject(Object.assign(new Error(
      `Python MCP 서버가 시작 전에 종료됐습니다 (${code}).${output.trim() ? `\n${output.trim()}` : ""}`), { exitCode: code })));
  });
  // On Windows the venv's python.exe is a launcher: the server is its child and ends a moment after the launcher does.
  async function stop() {
    const url = await ready.catch(() => null);
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    if (url) await portClosed(Number(new URL(url).port));
  }
  return { child, ready, stop };
}

async function portClosed(port, timeoutMs = 10_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await delay(50)) {
    const open = await new Promise((resolve) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    if (!open) return;
  }
  throw new Error(`Python MCP 서버가 127.0.0.1:${port}에서 종료되지 않았습니다.`);
}
