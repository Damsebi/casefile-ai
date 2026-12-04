import assert from "node:assert/strict";
import { test } from "node:test";
import { admission, challenge, createHarness, denial } from "./harness.mjs";

const ids = (snapshot) => snapshot.notebook.map(({ id }) => id);

function assertReply(result, id, text, feedback) {
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent.reply, { speaker: "민재", statementId: id, text });
  assert.equal(result.structuredContent.feedback, feedback);
  const expectedContent = [{ type: "text", text: `민재: “${text}”` }];
  if (feedback) expectedContent.push({ type: "text", text: feedback });
  assert.deepEqual(result.content, expectedContent);
}

const notPresented = "이번 질문에 출입 기록이 제시되지 않았습니다. 화면에서 E02를 선택한 뒤 다시 물어보세요.";
const claimMismatch = "출입 기록은 제시됐습니다. 기록의 입실 시각을 확인한 뒤, 증거를 다시 선택하고 민재의 입실을 따져 보세요.";

test("MCP advertises official UI, private UI actions, and only released data", async (t) => {
  const { model, open } = await createHarness(t);
  const { tools } = await model.listTools();
  const start = tools.find(({ name }) => name === "casefile_open");
  for (const name of ["casefile_view", "casefile_inspect", "casefile_select_evidence"]) {
    assert.deepEqual(tools.find((tool) => tool.name === name)._meta.ui.visibility, ["app"]);
  }
  const { resources } = await model.listResources();
  const uri = start._meta.ui.resourceUri;
  assert.equal(resources[0].uri, uri);
  const { contents: [resource] } = await model.readResource({ uri });
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  assert.match(resource.text, /<script type="module">/);
  const unreleased = /\bE0[1-7]\b|C01_ENTERED|촬영하려고|18:04:12/g;
  assert.equal(resource.text.match(unreleased), null);
  const { result } = await open();
  assert.deepEqual(Object.keys(result.structuredContent), ["sessionId"]);
  assert.deepEqual(ids(result._meta.snapshot), []);
  assert.equal(JSON.stringify(result).match(unreleased), null);
});

test("held E02 and a reference to the log leave Minjae on E04 until explicitly presented", async (t) => {
  const session = await (await createHarness(t)).open();
  const inspected = await session.inspect();
  assert.deepEqual(ids(inspected.structuredContent), ["E02"]);
  assert.match(inspected.structuredContent.notebook[0].text, /윤서 17:58 입실 · 18:02 퇴실\n민재 18:03 입실 · 18:06 퇴실\n점검 구간 단말 상태 정상/);
  assert.deepEqual(ids((await session.inspect()).structuredContent), ["E02"]);
  assertReply(await session.ask(), "E04", denial);
  assertReply(await session.ask(challenge), "E04", denial, notPresented);
  assert.deepEqual(ids(await session.view()), ["E02", "E04"]);

  await session.select();
  assert.equal((await session.view()).selectedEvidenceId, "E02");
  assertReply(await session.ask(challenge), "E05", admission);
  assertReply(await session.ask(), "E05", admission);
  const after = await session.view();
  assert.equal(after.selectedEvidenceId, null);
  assert.deepEqual(ids(after), ["E02", "E04", "E05"]);
  assert.deepEqual(after.notebook.slice(1).map(({ source, text, kind }) => [source, text, kind]), [
    ["민재", denial, "statement"], ["민재", admission, "statement"],
  ]);
});

test("rejects unacquired evidence, injected attachment, and a different session's widget key", async (t) => {
  const harness = await createHarness(t);
  const fresh = await harness.open();
  const other = await harness.open();
  await other.inspect();
  assert.notEqual(fresh.sessionId, other.sessionId);
  const unacquired = await fresh.select();
  assert.equal(unacquired.isError, true);
  assert.match(unacquired.content[0].text, /확보한 자료/);
  assert.equal((await fresh.ask({ ...challenge, presentedEvidenceIds: ["E02"] })).isError, true);
  const crossed = await harness.widget.callTool({
    name: "casefile_select_evidence",
    arguments: { sessionId: fresh.sessionId, widgetKey: other.widgetKey, evidenceId: "E02" },
  });
  assert.equal(crossed.isError, true);
  assert.deepEqual(ids(await fresh.view()), []);
  assert.equal((await fresh.view()).selectedEvidenceId, null);
  assertReply(await fresh.ask(challenge), "E04", denial,
    "출입 단말을 조사해 출입 기록을 확보하고, 화면에서 선택한 뒤 다시 물어보세요.");
  assert.deepEqual(ids(await other.view()), ["E02"]);
});

test("valid first-question presentation records E05 only, including on later questions", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission);
  assertReply(await session.ask(), "E05", admission);
  assert.deepEqual(ids(await session.view()), ["E02", "E05"]);
});

test("asking whether Minjae saw the seal respects both sides of the admission", async (t) => {
  const session = await (await createHarness(t)).open();
  const sealQuestion = { intent: "ask_seal_during_visit" };
  const replyBefore = `${denial}. 인장이 거기 있었는지는 제가 답할 수 없어요.`;
  await session.inspect();
  await session.select();

  assertReply(await session.ask({ ...challenge, ...sealQuestion }), "E04", replyBefore);
  assertReply(await session.ask(sealQuestion), "E04", replyBefore);
  const before = await session.view();
  assert.equal(before.selectedEvidenceId, null);
  assert.deepEqual(ids(before), ["E02", "E04"]);
  assert.equal(before.notebook[1].text, denial);

  await session.select();
  assertReply(await session.ask(challenge), "E05", admission);
  assertReply(await session.ask(sealQuestion), null, "받침대 옆에 있었던 건 맞아요. 인장에 대해서는 더 할 말 없어요.");
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05"]);
});

test("wrong claim or time, review-only and clearing a selection cannot trigger admission", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  await session.select();
  const review = await session.ask({ intent: "review_evidence" });
  assert.equal(review.structuredContent.reply.statementId, null);
  assert.deepEqual(ids(await session.view()), ["E02"]);
  assert.equal((await session.view()).selectedEvidenceId, null);
  assertReply(await session.ask(challenge), "E04", denial, notPresented);
  await session.select();
  assertReply(await session.ask(), "E04", denial,
    "출입 기록은 제시됐습니다. 기록을 근거로 입실을 따지려면 증거를 다시 선택한 뒤 질문하세요.");
  await session.select();
  assertReply(await session.ask({ ...challenge, claimId: null }), "E04", denial, claimMismatch);
  await session.select();
  assertReply(await session.ask({ ...challenge, claimedEntryTime: "18:04" }), "E04", denial, claimMismatch);
  await session.select();
  await session.select(null);
  assertReply(await session.ask(challenge), "E04", denial, notPresented);
  assert.deepEqual(ids(await session.view()), ["E02", "E04"]);
  await session.select();
  assertReply(await session.ask({ ...challenge, claimedEntryTime: null }), "E05", admission);
});
