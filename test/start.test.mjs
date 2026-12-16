import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../scripts/start.mjs", import.meta.url));
const fakeKey = "fixture-runtime-key";

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "casefile-start-"));
  const files = [];
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(files.map((file) => rm(file, { force: true })));
    await rmdir(cwd);
  });
  return {
    async write(name, content) {
      const file = join(cwd, name);
      files.push(file);
      await writeFile(file, content);
    },
    start(settings = {}) {
      const env = { ...process.env };
      for (const name of ["CASEFILE_TUNNEL_ID", "CASEFILE_TUNNEL_KEY", "CASEFILE_TUNNEL_CLIENT",
        "CASEFILE_PORT", "CASEFILE_TUNNEL_HEALTH_PORT"]) delete env[name];
      child = spawn(process.execPath, [launcher], { cwd, env: { ...env, ...settings }, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
      const closed = once(child, "close");
      return { child, closed, output: () => output };
    },
  };
}

test("start with partial configuration refuses to launch and names the settings", { timeout: 8_000 }, async (t) => {
  const launcherTest = await setup(t);
  await launcherTest.write(".env.local", "CASEFILE_TUNNEL_ID=tunnel_test\n");
  const app = launcherTest.start();
  assert.deepEqual(await app.closed, [1, null]);
  assert.match(app.output(), /\.env\.local.*CASEFILE_TUNNEL_ID.*CASEFILE_TUNNEL_KEY/);
  assert.doesNotMatch(app.output(), /casefile-ai MCP at/);
});

test("start loads local settings, waits for tunnel readiness, and closes MCP when the tunnel exits", { timeout: 15_000 }, async (t) => {
  const launcherTest = await setup(t);
  await launcherTest.write(".env.local", [
    "CASEFILE_TUNNEL_ID=tunnel_test", `CASEFILE_TUNNEL_KEY=${fakeKey}`,
    "CASEFILE_PORT=0", "CASEFILE_TUNNEL_HEALTH_PORT=0", "CASEFILE_DB=:memory:",
  ].join("\n"));
  // Using Node as the executable lets this stand in for `tunnel-client run` on any platform.
  await launcherTest.write("run", `
    const assert = require("node:assert/strict");
    const { existsSync } = require("node:fs");
    const { createServer } = require("node:http");
    const args = process.argv.slice(2);
    const option = (name) => args[args.indexOf(name) + 1];
    async function main() {
      assert.equal(option("--control-plane.tunnel-id"), "tunnel_test");
      assert.equal(option("--control-plane.api-key"), "env:CASEFILE_TUNNEL_KEY");
      assert.equal(process.env.CASEFILE_TUNNEL_KEY, ${JSON.stringify(fakeKey)});
      assert.equal(args.includes(process.env.CASEFILE_TUNNEL_KEY), false);
      const mcp = await fetch(option("--mcp.server-url"));
      assert.equal(mcp.status, 405);
      const [host, port] = option("--health.listen-addr").split(":");
      createServer((_request, response) => response.end("ready")).listen(Number(port), host);
      setInterval(() => { if (existsSync("exit-tunnel")) process.exit(7); }, 50);
      setTimeout(() => process.exit(8), 10_000);
    }
    main().catch(() => process.exit(9));
  `);
  const app = launcherTest.start({ CASEFILE_TUNNEL_CLIENT: process.execPath });
  const status = await new Promise((resolve, reject) => {
    app.child.stdout.on("data", () => {
      const match = app.output().match(/casefile-ai MCP at (http:\/\/\S+)[\s\S]*?casefile-ai tunnel ready at (http:\/\/\S+)/);
      if (match) resolve({ mcpUrl: match[1], readinessUrl: match[2] });
    });
    app.closed.then(([code]) => reject(new Error(`Launcher exited before readiness (${code}): ${app.output()}`)), reject);
  });
  assert.equal((await fetch(status.readinessUrl)).status, 200);
  assert.equal((await fetch(status.mcpUrl)).status, 405);

  await launcherTest.write("exit-tunnel", "");
  assert.deepEqual(await app.closed, [1, null]);
  assert.match(app.output(), /터널 클라이언트가 종료됐습니다 \(7\)/);
  assert.equal(app.output().includes(fakeKey), false);
  await assert.rejects(fetch(status.mcpUrl), { name: "TypeError" });
});
