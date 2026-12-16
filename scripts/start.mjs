import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { startPythonServer } from "./python-server.mjs";

const stopping = new AbortController();
let server;
let tunnel;

function stop() {
  if (stopping.signal.aborted) return;
  stopping.abort();
  tunnel?.kill();
  server?.kill();
}

function fail(message) {
  if (stopping.signal.aborted) return;
  console.error(message);
  process.exitCode = 1;
  stop();
}

async function readSettings() {
  try {
    const file = await readFile(".env.local", "utf8");
    return { ...parseEnv(file), ...process.env };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return process.env;
  }
}

async function reserveHealthPort(port) {
  // Check for an older tunnel before trusting a readiness response on this port.
  const probe = createServer().listen({ port, host: "127.0.0.1", signal: stopping.signal });
  await once(probe, "listening", { signal: stopping.signal });
  const actualPort = probe.address().port;
  await new Promise((done) => probe.close(done));
  return actualPort;
}

async function waitForTunnel(url) {
  const deadline = Date.now() + 45_000;
  while (!stopping.signal.aborted && Date.now() < deadline) {
    const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(1000)]);
    const ready = await fetch(url, { signal })
      .then(async (response) => response.ok && (await response.text()).trim() === "ready")
      .catch(() => false);
    if (ready) return true;
    await delay(350, undefined, { signal: stopping.signal });
  }
  return false;
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);

try {
  const settings = await readSettings();
  const tunnelId = settings.CASEFILE_TUNNEL_ID?.trim();
  const key = settings.CASEFILE_TUNNEL_KEY?.trim();
  if (!tunnelId || !key) {
    throw new Error(".env.local에 CASEFILE_TUNNEL_ID와 CASEFILE_TUNNEL_KEY를 입력하세요. 예시는 .env.example에 있습니다.");
  }

  const installedClient = resolve("dist", "tools", "tunnel-client", "v0.0.21", "tunnel-client.exe");
  const defaultClient = process.platform === "win32" && existsSync(installedClient) ? installedClient : "tunnel-client";
  const executable = settings.CASEFILE_TUNNEL_CLIENT || defaultClient;
  const healthPort = await reserveHealthPort(Number(settings.CASEFILE_TUNNEL_HEALTH_PORT || 8080));
  const python = startPythonServer(Number(settings.CASEFILE_PORT || 8787), { settings, stdio: "inherit" });
  server = python.child;
  const serverUrl = await python.ready;
  server.once("exit", (code) => fail(`Python MCP 서버가 종료됐습니다 (${code}). 위 로그를 확인하세요.`));
  if (stopping.signal.aborted) {
    server.kill();
  } else {
    tunnel = spawn(executable, [
      "run",
      "--control-plane.tunnel-id", tunnelId,
      "--control-plane.api-key", "env:CASEFILE_TUNNEL_KEY",
      "--mcp.server-url", serverUrl,
      "--health.listen-addr", `127.0.0.1:${healthPort}`,
    ], { env: { ...process.env, CASEFILE_TUNNEL_KEY: key }, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    tunnel.once("error", (error) => {
      fail(`터널 클라이언트를 실행하지 못했습니다 (${error.code}). 설치 경로나 CASEFILE_TUNNEL_CLIENT를 확인하세요.`);
    });
    tunnel.once("exit", (code, signal) => {
      fail(`터널 클라이언트가 종료됐습니다 (${code ?? signal}). 위 로그를 확인하세요.`);
    });

    const readinessUrl = `http://127.0.0.1:${healthPort}/readyz`;
    if (await waitForTunnel(readinessUrl)) {
      console.log(`casefile-ai tunnel ready at ${readinessUrl}`);
      console.log("웹 ChatGPT에서 @casefile-ai를 선택해 조사를 시작하세요. Ctrl+C로 종료합니다.");
    } else {
      fail("터널이 45초 안에 준비되지 않았습니다. 위 로그에서 터널 권한과 연결 오류를 확인하세요.");
    }
  }
} catch (error) {
  if (error.code === "EADDRINUSE") {
    fail(`127.0.0.1:${error.port} 포트가 이미 사용 중입니다. 그 포트의 기존 casefile-ai 서버 또는 터널을 종료한 뒤 다시 실행하세요.`);
  } else {
    fail(error.message);
  }
}
