import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { admission, challenge, createHarness, denial } from "./harness.mjs";

test("sandboxed widget shares the chat session and renders the server's exact statements", { timeout: 30_000 }, async (t) => {
  const harness = await createHarness(t);
  const session = await harness.open();
  const { resources: [resource] } = await harness.model.listResources();
  const { contents: [content] } = await harness.model.readResource({ uri: resource.uri });
  const host = await build({
    stdin: {
      contents: `
        import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

        window.startCasefileWidget = async (html, result) => {
          const frame = document.querySelector("iframe");
          const transport = new PostMessageTransport(frame.contentWindow, frame.contentWindow);
          const bridge = new AppBridge(null, { name: "Browser test host", version: "1.0.0" }, { serverTools: {} });
          bridge.oncalltool = (params) => window.callCasefileTool(params);
          bridge.oninitialized = async () => {
            await bridge.sendToolInput({ arguments: {} });
            await bridge.sendToolResult(result);
          };
          await bridge.connect(transport);
          frame.srcdoc = html;
        };
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "browser",
    write: false,
  });

  const browser = await chromium.launch(process.env.CASEFILE_BROWSER
    ? { executablePath: process.env.CASEFILE_BROWSER }
    : { channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 860, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.exposeFunction("callCasefileTool", (params) => harness.widget.callTool(params));
  const hostUrl = "http://casefile.test/";
  await page.route(hostUrl, (route) => route.fulfill({
    contentType: "text/html",
    body: '<iframe title="전시실" sandbox="allow-scripts" style="width: 100%; height: 820px; border: 0"></iframe>',
  }));
  await page.goto(hostUrl);
  await page.addScriptTag({ content: host.outputFiles[0].text });
  await page.evaluate(({ html, result }) => window.startCasefileWidget(html, result), {
    html: content.text, result: session.result,
  });

  const widget = page.frameLocator("iframe");
  await widget.getByRole("heading", { name: "닫힌 전시실의 인장" }).waitFor();
  assert.equal(await widget.locator("#evidence").isVisible(), false);
  await widget.getByRole("button", { name: /출입 단말/ }).click();
  await widget.getByText("E02", { exact: true }).waitFor();
  assert.equal(await widget.locator("#evidence").getAttribute("aria-pressed"), "false");

  const before = await session.ask(challenge);
  assert.equal(before.structuredContent.reply.text, denial);
  assert.match(before.structuredContent.feedback, /출입 기록이 제시되지 않았습니다/);
  await widget.getByText(before.structuredContent.reply.text, { exact: true }).waitFor();
  await widget.getByRole("button", { name: "E02 실명 출입 기록" }).click();
  await widget.getByRole("button", { pressed: true }).waitFor();
  const after = await session.ask(challenge);
  assert.equal(after.structuredContent.reply.text, admission);
  await widget.getByText(after.structuredContent.reply.text, { exact: true }).waitFor();
  assert.deepEqual(await widget.locator(".note-id").allTextContents(), ["E02", "E04", "E05"]);
  assert.equal(await widget.locator("#evidence").getAttribute("aria-pressed"), "false");

  await page.setViewportSize({ width: 360, height: 900 });
  assert.equal(await widget.locator("html").evaluate((html) => html.scrollWidth <= html.clientWidth), true);
  assert.deepEqual(errors, []);
});
