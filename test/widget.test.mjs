import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { admission, challenge, createHarness, denial, ending, footageNext, footageNextAdmitted, pedestalNext, pedestalNextAdmitted } from "./harness.mjs";

const turnLines = (frame) => frame.locator("#dialogue-log .turn-text").allTextContents();

async function openWidget(t) {
  const harness = await createHarness(t);
  const session = await harness.open();
  const { resources: [resource] } = await harness.model.listResources();
  const { contents: [content] } = await harness.model.readResource({ uri: resource.uri });
  const host = await build({
    stdin: {
      contents: `
        import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

        window.startCasefileWidget = async (html, result, frameId, availableDisplayModes) => {
          const frame = document.getElementById(frameId);
          const transport = new PostMessageTransport(frame.contentWindow, frame.contentWindow);
          const bridge = new AppBridge(null, { name: "Browser test host", version: "1.0.0" }, { serverTools: {} }, {
            hostContext: { displayMode: "inline", availableDisplayModes },
          });
          bridge.oncalltool = (params) => window.callCasefileTool(params);
          bridge.onrequestdisplaymode = async ({ mode }) => {
            if (!bridge.getAppCapabilities()?.availableDisplayModes?.includes(mode)) return { mode: "inline" };
            frame.classList.toggle("pip", mode === "pip");
            bridge.setHostContext({ displayMode: mode, availableDisplayModes });
            return { mode };
          };
          window.limitCasefileToInline = () => bridge.setHostContext({ displayMode: "inline", availableDisplayModes: ["inline"] });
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
    body: `<style>
      iframe { width: 100%; height: 820px; border: 0; }
      iframe.pip { position: fixed; top: 12px; right: 12px; width: min(420px, calc(100% - 24px)); height: 520px; }
      .chat { height: 1800px; }
    </style><iframe id="opening" title="전시실" sandbox="allow-scripts"></iframe><div class="chat"></div>`,
  }));
  await page.goto(hostUrl);
  await page.addScriptTag({ content: host.outputFiles[0].text });
  await page.evaluate(({ html, result }) => window.startCasefileWidget(html, result, "opening", ["inline", "pip"]), {
    html: content.text, result: session.result,
  });
  return { harness, session, content, page, errors };
}

test("pinned and inline follow-up widgets render the same chat session", { timeout: 30_000 }, async (t) => {
  const { harness, session, content, page, errors } = await openWidget(t);

  const widget = page.frameLocator("iframe");
  await widget.getByRole("heading", { name: "닫힌 전시실의 인장" }).waitFor();
  await widget.getByText(/감지 해제 기록은 실내에서 인장을 들어 받침대에서 뗄 때만 남습니다/).waitFor();
  await widget.getByRole("button", { name: "조사창 고정" }).click();
  await widget.getByRole("button", { name: "고정 해제" }).waitFor();
  assert.equal(await widget.locator("html").getAttribute("data-display-mode"), "pip");
  const top = await page.locator("iframe").evaluate((frame) => frame.getBoundingClientRect().top);
  await page.evaluate(() => window.scrollTo(0, 1000));
  assert.ok(await page.evaluate(() => window.scrollY > 0));
  assert.equal(await page.locator("iframe").evaluate((frame) => frame.getBoundingClientRect().top), top);

  assert.equal(await widget.locator("#evidence-options button").count(), 0);
  assert.equal(await widget.locator("#submit-conclusion").isDisabled(), true);
  await widget.getByRole("button", { name: /출입 단말/ }).click();
  await widget.getByText("E02", { exact: true }).waitFor();
  assert.equal(await widget.getByRole("button", { name: "E02 실명 출입 기록" }).getAttribute("aria-pressed"), "false");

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
  assert.equal(await widget.getByRole("button", { name: "E02 실명 출입 기록" }).getAttribute("aria-pressed"), "false");
  assert.equal(after.structuredContent.feedback, pedestalNext);
  await widget.getByText(pedestalNext, { exact: true }).waitFor();

  // A general answer leaves the notebook as it is, yet the pinned widget shows the new turn.
  const general = await session.ask({ intent: "other", question: "6분엔 뭘 했어?" });
  assert.deepEqual(general._meta.snapshot.notebook.map(({ id }) => id), ["E02", "E04", "E05"]);
  await widget.locator("#dialogue-log .turn-text").filter({ hasText: general.structuredContent.reply.text }).waitFor();
  const stored = (await session.dialogue()).map(({ text }) => `“${text}”`);
  assert.deepEqual(stored, [`“${denial}”`, `“${admission}”`, `“${general.structuredContent.reply.text}”`]);
  assert.deepEqual(await turnLines(widget), stored);

  await page.setViewportSize({ width: 360, height: 900 });
  assert.equal(await widget.locator("html").evaluate((html) => html.scrollWidth <= html.clientWidth), true);
  await widget.getByRole("button", { name: "고정 해제" }).click();
  await widget.getByRole("button", { name: "조사창 고정" }).waitFor();
  assert.equal(await widget.locator("html").getAttribute("data-display-mode"), "inline");
  await page.evaluate(() => window.limitCasefileToInline());
  await widget.locator("#display-mode").waitFor({ state: "hidden" });

  await page.evaluate(async ({ html, result }) => {
    const frame = document.createElement("iframe");
    frame.id = "latest";
    frame.title = "최신 수사 노트";
    frame.setAttribute("sandbox", "allow-scripts");
    document.body.append(frame);
    await window.startCasefileWidget(html, result, frame.id, ["inline"]);
    frame.scrollIntoView();
  }, { html: content.text, result: after });
  const latest = page.frameLocator("#latest");
  await latest.getByText(admission, { exact: true }).waitFor();
  assert.deepEqual(await latest.locator(".note-id").allTextContents(), ["E02", "E04", "E05"]);
  // Opened from an older result, the new widget still catches up to every confirmed turn, once and in order.
  await latest.locator("#dialogue-log .turn-text").filter({ hasText: general.structuredContent.reply.text }).waitFor();
  assert.deepEqual(await turnLines(latest), stored);
  assert.deepEqual(await turnLines(page.frameLocator("#opening")), stored);
  await latest.getByRole("button", { name: "E02 실명 출입 기록" }).click();
  await latest.getByRole("button", { pressed: true }).waitFor();
  assert.equal((await session.view()).selectedEvidenceId, "E02");
  // Quoting a past line is a separate choice from the evidence for the next question.
  await latest.getByRole("button", { name: "1번 발언 인용", exact: true }).click();
  await latest.getByRole("button", { name: "1번 발언 인용 취소", exact: true }).waitFor();
  const quoting = await session.view();
  assert.deepEqual([quoting.referencedTurnId, quoting.selectedEvidenceId], [(await session.dialogue())[0].id, "E02"]);

  // The conclusion's basis checkboxes are independent of the evidence chosen for the next question.
  const verdict = latest.locator("#verdict");
  await latest.getByRole("radio", { name: "민재 (설치 담당)" }).check();
  await latest.locator("#removed-at").fill("18:04:12");
  await latest.getByRole("checkbox", { name: "E02 실명 출입 기록" }).check();
  await latest.getByRole("checkbox", { name: "E05 민재의 번복 진술" }).check();
  await latest.getByRole("button", { name: "결론 제출" }).click();
  await verdict.getByText(/인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다/).waitFor();
  assert.equal(await latest.locator("#ending").isVisible(), false);
  assert.equal((await session.view()).selectedEvidenceId, "E02");
  assert.equal(await latest.getByRole("button", { name: /E02 실명 출입 기록/ }).getAttribute("aria-pressed"), "true");

  await latest.getByRole("button", { name: /받침대/ }).click();
  await latest.getByText(/18:04:12 인장 식별 태그 감지 해제/).waitFor();
  await latest.locator("#guidance").getByText(footageNext, { exact: true }).waitFor();
  assert.equal(await latest.getByRole("checkbox", { name: "E05 민재의 번복 진술" }).isChecked(), true);

  await latest.getByRole("radio", { name: "윤서 (큐레이터)" }).check();
  await latest.getByRole("checkbox", { name: "E05 민재의 번복 진술" }).uncheck();
  await latest.getByRole("checkbox", { name: "E01 받침대 기록" }).check();
  await latest.getByRole("button", { name: "결론 제출" }).click();
  await verdict.getByText(/용의자나 인장을 들어낸 시각이 확보한 기록과 맞지 않습니다/).waitFor();
  assert.equal(await latest.locator("#ending").isVisible(), false);

  await latest.getByRole("radio", { name: "민재 (설치 담당)" }).check();
  await latest.getByRole("button", { name: "결론 제출" }).click();
  await latest.getByText(ending, { exact: true }).waitFor();
  await latest.locator("#guidance").waitFor({ state: "hidden" });
  await verdict.getByText(/단독으로 머문 민재/).waitFor();
  assert.equal(await latest.locator("#conclusion-form").isVisible(), false);
  assert.equal(await latest.locator("html").evaluate((html) => html.scrollWidth <= html.clientWidth), true);
  await page.locator("#opening").scrollIntoViewIfNeeded();
  await page.frameLocator("#opening").getByText(ending, { exact: true }).waitFor({ timeout: 6_000 });
  assert.deepEqual(errors, []);
});

test("footage path: pedestal time, sandboxed clip and E01 + E03 conclusion", { timeout: 30_000 }, async (t) => {
  const { session, page, errors } = await openWidget(t);
  const widget = page.frameLocator("#opening");
  const panel = widget.locator("#footage-panel");
  await widget.getByRole("heading", { name: "닫힌 전시실의 인장" }).waitFor();

  await widget.getByRole("button", { name: /작업대 영상/ }).click();
  await panel.getByText("조회할 시각이 없습니다. 받침대를 조사해 기록된 시각을 확인하세요.").waitFor();
  assert.equal(await widget.locator("#footage-query").isVisible(), false);
  assert.equal(await widget.locator("#footage-view").isVisible(), false);

  const sensor = widget.getByRole("button", { name: /^받침대 센서 확인/ });
  assert.equal(await sensor.locator("#pedestal-state").textContent(), "조사하기");
  await sensor.click();
  await widget.getByText("E01", { exact: true }).waitFor();
  assert.equal(await widget.locator("#status").textContent(), "받침대 센서에서 인장 감지 기록을 확인했습니다.");
  assert.equal(await sensor.locator("#pedestal-state").textContent(), "기록 확보");
  assert.deepEqual(await widget.locator(".note-title").allTextContents(), ["받침대 기록"]);
  const time = panel.getByLabel("기록에서 조회할 시각");
  assert.deepEqual(await time.locator("option").allTextContents(), ["시각을 선택하세요", "18:04:12", "18:07"]);
  assert.equal(await time.inputValue(), "");
  assert.equal(await panel.getByRole("button", { name: "영상 조회" }).isDisabled(), true);
  await time.selectOption("18:07");
  await panel.getByRole("button", { name: "영상 조회" }).click();
  await panel.getByText("18:07 전후로 저장된 작업대 영상이 없습니다.").waitFor();
  assert.equal(await widget.locator("#footage-view").isVisible(), false);
  assert.deepEqual(await widget.locator(".note-id").allTextContents(), ["E01"]);

  await time.selectOption("18:04:12");
  await panel.getByRole("button", { name: "영상 조회" }).click();
  await widget.locator("#footage-view").waitFor();
  await panel.locator("figcaption").getByText(/18:04:12 · .*가림판에 가려 보이지 않습니다/).waitFor({ timeout: 5_000 });
  assert.equal(await widget.locator("#footage-stage").getAttribute("data-pose"), "lift");
  assert.equal(await widget.locator("#footage-rec").textContent(), "REC 18:04:12");
  await panel.getByRole("button", { name: "18:04:11" }).click();
  assert.equal(await widget.locator("#footage-stage").getAttribute("data-pose"), "reach");
  assert.equal(await time.inputValue(), "18:04:12");
  await panel.getByRole("button", { name: "영상 조회" }).click();
  assert.deepEqual(await widget.locator(".note-id").allTextContents(), ["E01", "E03"]);
  assert.equal(await widget.getByRole("button", { name: /작업대 영상/ }).filter({ hasText: "영상 확보" }).count(), 1);

  const verdict = widget.locator("#verdict");
  await widget.getByRole("radio", { name: "민재 (설치 담당)" }).check();
  await widget.locator("#removed-at").fill("18:04:12");
  await widget.getByRole("checkbox", { name: "E03 작업대 영상" }).check();
  await widget.getByRole("button", { name: "결론 제출" }).click();
  await verdict.getByText("인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다.").waitFor();
  await widget.getByRole("checkbox", { name: "E01 받침대 기록" }).check();
  await widget.getByRole("button", { name: "결론 제출" }).click();
  await widget.getByText(ending, { exact: true }).waitFor();
  await verdict.getByText("작업대 영상: 감지가 끊긴 순간 민재가 인장 위치로 손을 뻗어 들어 올립니다.").waitFor();
  assert.equal(await verdict.getByText(/출입 기록/).count(), 0);
  assert.deepEqual((await session.view()).notebook.map(({ id }) => id), ["E01", "E03"]);
  assert.deepEqual(errors, []);
});

test("an admission without an earlier denial shows the entry as confirmed, not as a contradiction", { timeout: 30_000 }, async (t) => {
  const { session, page, errors } = await openWidget(t);
  const widget = page.frameLocator("#opening");
  const guidance = widget.locator("#guidance");
  await widget.getByRole("heading", { name: "닫힌 전시실의 인장" }).waitFor();
  await widget.getByRole("button", { name: /출입 단말/ }).click();
  await widget.getByRole("button", { name: "E02 실명 출입 기록" }).click();
  await widget.getByRole("button", { pressed: true }).waitFor();

  const admitted = await session.ask({ ...challenge, question: "출입 기록에 네가 18시 03분에 전시실에 들어갔다고 나와." });
  assert.equal(admitted.structuredContent.feedback, pedestalNextAdmitted);
  await guidance.getByText(pedestalNextAdmitted, { exact: true }).waitFor();
  assert.deepEqual(await widget.locator(".note-id").allTextContents(), ["E02", "E05"]);

  await widget.getByRole("button", { name: /^받침대 센서 확인/ }).click();
  await guidance.getByText(footageNextAdmitted, { exact: true }).waitFor();
  assert.equal((await session.ask()).structuredContent.feedback, footageNextAdmitted);
  assert.equal((await session.ask()).structuredContent.feedback, undefined);
  assert.equal(await guidance.textContent(), footageNextAdmitted);
  assert.equal(await widget.getByText(/입실 모순/).count(), 0);
  assert.deepEqual(errors, []);
});
