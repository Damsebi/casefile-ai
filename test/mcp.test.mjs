import assert from "node:assert/strict";
import { test } from "node:test";
import { admission, challenge, createHarness, denial, ending, footageNext, footageNextAdmitted, pedestalNext, pedestalNextAdmitted } from "./harness.mjs";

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
  const ask = tools.find(({ name }) => name === "casefile_ask_minjae");
  assert.equal(ask._meta.ui.resourceUri, start._meta.ui.resourceUri);
  assert.equal(ask.inputSchema.properties.question.type, "string");
  assert.ok(!ask.inputSchema.required.includes("question"));
  for (const name of ["casefile_view", "casefile_inspect", "casefile_select_evidence", "casefile_submit_conclusion", "casefile_review_footage"]) {
    assert.deepEqual(tools.find((tool) => tool.name === name)._meta.ui.visibility, ["app"]);
  }
  const { resources } = await model.listResources();
  const uri = start._meta.ui.resourceUri;
  assert.equal(resources[0].uri, uri);
  const { contents: [resource] } = await model.readResource({ uri });
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  assert.deepEqual(resource._meta["openai/ui"].availableDisplayModes, ["inline", "pip"]);
  assert.match(resource.text, /<script type="module">/);
  const unreleased = /\bE0[1-7]\b|C01_ENTERED|촬영하려고|18:04:12|태그 감지 해제|단독으로|손을 뻗|가림판에 가려/g;
  assert.equal(resource.text.match(unreleased), null);
  const { result } = await open();
  assert.deepEqual(Object.keys(result.structuredContent), ["sessionId"]);
  assert.deepEqual(ids(result._meta.snapshot), []);
  assert.match(result._meta.snapshot.scene.premises.join("\n"), /감지 해제 기록은 실내에서 인장을 들어 받침대에서 뗄 때만 남습니다/);
  assert.match(result._meta.snapshot.scene.premises.join("\n"), /외부에서 받침대를 조작할 수 있는 장치는 없습니다/);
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
  assertReply(await session.ask(challenge), "E05", admission, pedestalNext);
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
  assertReply(await session.ask(challenge), "E05", admission, pedestalNextAdmitted);
  assertReply(await session.ask(), "E05", admission);
  assert.deepEqual(ids(await session.view()), ["E02", "E05"]);
});

test("older clients can challenge entry without sending question text", async (t) => {
  const session = await (await createHarness(t)).open();
  const legacyChallenge = { ...challenge, question: undefined };
  await session.inspect();
  assertReply(await session.ask(legacyChallenge), "E04", denial, notPresented);

  await session.select();
  assert.equal((await session.ask({ ...challenge, question: " " })).isError, true);
  assert.equal((await session.view()).selectedEvidenceId, "E02");
  assertReply(await session.ask(legacyChallenge), "E05", admission, pedestalNext);
});

test("asking whether Minjae saw the seal respects both sides of the admission", async (t) => {
  const session = await (await createHarness(t)).open();
  const sealQuestion = { intent: "ask_seal_during_visit", question: "입실했을 때 인장 봤어요?" };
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
  assertReply(await session.ask(challenge), "E05", admission, pedestalNext);
  assertReply(await session.ask(sealQuestion), null, "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.");
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05"]);
});

test("pressuring Minjae to admit seeing the seal gets the sighting reply", async (t) => {
  const session = await (await createHarness(t)).open();
  const question = "근데 그렇다면 너가 인장을 봤다고 인정하면 되잖아 그럼 범인에서 벗어날텐데";
  assertReply(await session.ask({ intent: "ask_about_seal", question }), "E04",
    `${denial}. 인장이 거기 있었는지는 제가 답할 수 없어요.`);

  await session.inspect();
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission, pedestalNext);
  assertReply(await session.ask({ intent: "accuse_minjae", question }), null,
    "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.");
  assert.deepEqual(ids(await session.view()), ["E04", "E02", "E05"]);
});

test("questions about a specific minute get a reply without adding a new statement", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission, pedestalNextAdmitted);

  const undisclosed = "그 시각에 뭘 했는지는 말씀드리고 싶지 않아요.";
  assertReply(await session.ask({ intent: "other", question: "5분엔 뭘했지" }), null, undisclosed);
  assertReply(await session.ask({ question: "5분에 뭐했냐고" }), null, undisclosed);
  assertReply(await session.ask({ question: "18시 05분에 뭘 했지?" }), null, undisclosed);
  assertReply(await session.ask({ question: "오전 6시 4분에 어디 있었어?" }), null, undisclosed);
  assertReply(await session.ask({ question: "오후 6시 4분에 어디 있었어?" }), null, "그때쯤 받침대 옆에 있었어요.");
  assertReply(await session.ask({ question: "6분엔 뭘 했어?" }), null,
    "그 시각에 전시실을 나간 것으로 출입 기록에 나와요.");
  assertReply(await session.ask(), "E05", admission);
  assert.deepEqual(ids(await session.view()), ["E02", "E05"]);
});

test("bare evening times and sighting questions after the admission", async (t) => {
  const session = await (await createHarness(t)).open();
  const uncategorized = (question) => session.ask({ intent: "other", question });
  const nearPedestal = "그때쯤 받침대 옆에 있었어요.";
  const sawSeal = "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.";

  await session.inspect();
  assertReply(await uncategorized("3분에 뭐 했어?"), "E04", denial);
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission, pedestalNext);

  assertReply(await uncategorized("3분에 뭐 했어?"), null, "그때 전시실에 들어갔어요.");
  assertReply(await uncategorized("6시 4분에 뭐 했어?"), null, nearPedestal);
  assertReply(await uncategorized("6:04에 뭐 했어?"), null, nearPedestal);
  assertReply(await uncategorized("4분 뭐했어?"), null, nearPedestal);
  assertReply(await session.ask({ question: "4분 동안 뭐 했어?" }), "E05", admission);
  assertReply(await uncategorized("인장을 본 적 있어?"), null, sawSeal);
  assertReply(await uncategorized("인장 못 봤어?"), null, sawSeal);
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05"]);
});

test("the reported web chat gets specific replies without adding seal or accusation clues", async (t) => {
  const session = await (await createHarness(t)).open();
  const uncategorized = (question) => session.ask({ intent: "other", question });
  const sealQuestion = "18:03분에 인장이 있었어?";

  assertReply(await uncategorized("민재 심문"), null, "네. 제 행적이나 전시실 출입에 대해 물어보세요.");
  assertReply(await uncategorized("사라진 인장에 대해서 알고 있는것이 있어?"), null,
    "인장이 사라졌다는 건 알아요. 제 행적이 궁금하시면 어느 시간인지 말씀해 주세요.");
  assert.deepEqual(ids(await session.view()), []);

  await session.inspect();
  await session.select();
  assertReply(await uncategorized("민재야 너가 마지막으로 들어왔는데 너가 들어왔을 때 인장이 남아있었어?"),
    "E04", `${denial}. 인장이 거기 있었는지는 제가 답할 수 없어요.`);
  assertReply(await session.ask({ question: "전시실에 들어간 적이 있습니까?" }), "E04", denial);
  assertReply(await session.ask({ question: "사건 당시 어디에 있었습니까?" }), "E04", denial);
  assertReply(await uncategorized("범인은 너야"), null, "그렇게 생각하시는 근거가 뭔가요?");
  assert.deepEqual(ids(await session.view()), ["E02", "E04"]);

  const challengeQuestion = { ...challenge, question: "너가 18:03에 입실해서 18:06에 퇴실했다니까?" };
  assertReply(await session.ask(challengeQuestion), "E04", denial, notPresented);
  await session.select();
  assertReply(await session.ask(challengeQuestion), "E05", admission, pedestalNext);
  assertReply(await uncategorized(sealQuestion), null,
    "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.");
  assertReply(await uncategorized("범인은 너야"), null,
    "제가 들어간 건 인정했어요. 그걸로 제가 인장을 가져갔다고 할 수는 없잖아요.");
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05"]);
});

test("time and place fragments continue the last seal question in the same investigation", async (t) => {
  const harness = await createHarness(t);
  const session = await harness.open();
  const independent = await harness.open();
  const clarify = (question) => ({ intent: "other", question });
  const aboutSeal = "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.";
  const noPriorQuestion = "어느 시간에 있었던 일을 묻는 건지 조금 더 구체적으로 말씀해 주세요.";

  await session.inspect();
  assertReply(await session.ask({ question: "18시 3분에 어디에 있었지?" }), "E04", denial);
  await session.select();
  const reversal = await session.ask({ ...challenge, question: "실명출입기록을 보면 너가 3분에 입실했다고 되어있어" });
  assertReply(reversal, "E05", admission, pedestalNext);
  assert.equal(reversal.structuredContent.sessionId, session.sessionId);
  assert.equal(reversal._meta.widgetKey, session.widgetKey);
  assert.deepEqual(ids(reversal._meta.snapshot), ["E02", "E04", "E05"]);
  assert.equal(reversal.structuredContent.widgetKey, undefined);

  assertReply(await session.ask(clarify("그럼 너가 있을 때, 인장이 있었어?")), null, aboutSeal);
  assertReply(await session.ask(clarify("너가 받침대 옆에 있을 때")), null, aboutSeal);
  assertReply(await session.ask(clarify("너가 18시 04분에 받침대 옆에 있을 때")), null, aboutSeal);
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05"]);

  assertReply(await independent.ask(clarify("너가 받침대 옆에 있을 때")), null, noPriorQuestion);
  assert.deepEqual(ids(await independent.view()), []);
  await session.ask({ question: "전시실에 들어간 적이 있습니까?" });
  assertReply(await session.ask(clarify("너가 받침대 옆에 있을 때")), null, noPriorQuestion);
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
  assertReply(await session.ask({ ...challenge, claimedEntryTime: null }), "E05", admission, pedestalNext);
});

test("pedestal and terminal open in either order and E01 + E02 solves without statements", async (t) => {
  const session = await (await createHarness(t)).open();
  const pedestal = await session.inspect("pedestal");
  assert.deepEqual(ids(pedestal.structuredContent), ["E01"]);
  assert.equal(pedestal.structuredContent.notebook[0].source, "받침대");
  assert.match(pedestal.structuredContent.notebook[0].text, /18:04:12 인장 식별 태그 감지 해제\n18:07 분실 확인까지 감지 재개 기록 없음/);
  assert.equal(JSON.stringify(pedestal).match(/촬영하려고|18:03 입실/), null);
  await session.inspect();
  assert.deepEqual(ids(await session.view()), ["E01", "E02"]);
  assert.equal((await session.inspect("door")).isError, true);

  const solved = (await session.submit(["E01", "E02"])).structuredContent;
  assert.equal(solved.verdict.solved, true);
  assert.deepEqual(solved.verdict.checks, { claim: true, sufficient: true, relevant: true });
  assert.equal(solved.verdict.ending, ending);
  assert.match(solved.verdict.messages.join("\n"), /단독으로 머문 민재/);
  assert.equal(solved.selectedEvidenceId, null);
  assert.match((await session.submit(["E01", "E02"])).content[0].text, /이미 해결된 사건/);
});

test("E05 without E01 points to the pedestal, then the conclusion is judged and can be retried", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  assertReply(await session.ask(), "E04", denial);
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission, pedestalNext);
  const held = await session.view();
  assert.equal(held.guidance, pedestalNext);
  assert.equal(held.verdict, null);

  const unacquired = await session.submit(["E01", "E02"]);
  assert.equal(unacquired.isError, true);
  assert.match(unacquired.content[0].text, /확보한 자료만/);
  assert.equal((await session.submit(["E06"])).isError, true);
  assert.equal((await session.view()).verdict, null);

  const thin = (await session.submit(["E02", "E05"])).structuredContent.verdict;
  assert.deepEqual(thin.checks, { claim: null, sufficient: false, relevant: true });
  assert.deepEqual(thin.messages, ["입실 사실은 알 수 있지만, 인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다."]);
  assert.equal(thin.ending, undefined);

  const pedestal = await session.inspect("pedestal");
  assert.equal(pedestal.structuredContent.guidance, footageNext);
  assert.deepEqual(ids(pedestal.structuredContent), ["E02", "E04", "E05", "E01"]);
  assertReply(await session.ask(), "E05", admission, footageNext);
  assertReply(await session.ask(), "E05", admission);

  // Wrong suspect or wrong time must not reveal which part was wrong or the ending.
  for (const [suspect, time] of [["yunseo", "18:04:12"], ["minjae", "18:04"], ["minjae", "18:02:00"]]) {
    const wrong = await session.submit(["E01", "E02"], suspect, time);
    const verdict = wrong.structuredContent.verdict;
    assert.deepEqual(verdict.checks, { claim: false, sufficient: true, relevant: true });
    assert.equal(verdict.ending, undefined);
    assert.equal(JSON.stringify(verdict).match(/촬영하려고|민재/), null);
  }
  const timeOnly = (await session.submit(["E01"])).structuredContent.verdict;
  assert.deepEqual(timeOnly.checks, { claim: null, sufficient: false, relevant: true });
  assert.match(timeOnly.messages[0], /특정할 근거가 부족/);
  assert.equal((await session.submit(["E01", "E02"], "nobody")).isError, true);

  const solved = (await session.submit(["E01", "E02", "E04", "E05"])).structuredContent;
  assert.equal(solved.verdict.solved, true);
  assert.equal(solved.verdict.ending, ending);
  assert.deepEqual(ids(solved), ["E02", "E04", "E05", "E01"]);
});

test("thin evidence gets the same verdict for either suspect, and a denial alone is not proof of entry", async (t) => {
  const harness = await createHarness(t);
  const session = await harness.open();
  await session.inspect("pedestal");
  const verdicts = [];
  for (const suspect of ["minjae", "yunseo"]) {
    const { verdict } = (await session.submit(["E01"], suspect)).structuredContent;
    verdicts.push(verdict);
  }
  assert.deepEqual(verdicts[0], verdicts[1]);
  assert.deepEqual(verdicts[0].checks, { claim: null, sufficient: false, relevant: true });
  assert.deepEqual(verdicts[0].messages, ["인장이 사라진 시각은 확인했지만, 그 시각에 인장을 들어낸 사람을 특정할 근거가 부족합니다."]);

  const denied = await harness.open();
  assertReply(await denied.ask(), "E04", denial);
  const { verdict } = (await denied.submit(["E04"])).structuredContent;
  assert.deepEqual(verdict.messages, ["인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다."]);
  assert.deepEqual(verdict, (await denied.submit(["E04"], "yunseo")).structuredContent.verdict);
});

test("footage opens only for a time from the held pedestal record, and E01 + E03 solves", async (t) => {
  const session = await (await createHarness(t)).open();
  const hidden = /손을 뻗|가림판|18:04:1[0-4]/;
  const early = await session.review("18:04:12");
  assert.equal(early.isError, true);
  assert.equal(early.content[0].text, "조회할 시각이 없습니다. 받침대를 조사해 기록된 시각을 확인하세요.");
  const blank = await session.view();
  assert.deepEqual(blank.footageTimes, []);
  assert.equal(blank.footage, null);
  assert.equal((await session.submit(["E01", "E03"])).isError, true);

  await session.inspect("pedestal");
  const held = await session.view();
  assert.deepEqual(held.footageTimes, ["18:04:12", "18:07"]);
  assert.equal(JSON.stringify(held.footage).match(hidden), null);
  assert.match((await session.review("18:05:00")).content[0].text, /확보한 기록에 나온 시각만/);
  assert.match((await session.review("18:07")).content[0].text, /18:07 전후로 저장된 작업대 영상이 없습니다/);
  assert.equal((await session.submit(["E01", "E03"])).isError, true);
  const unchanged = await session.view();
  assert.deepEqual(ids(unchanged), ["E01"]);
  assert.equal(unchanged.footage, null);
  assert.equal(unchanged.revision, held.revision);

  const reviewed = (await session.review("18:04:12")).structuredContent;
  assert.deepEqual(ids(reviewed), ["E01", "E03"]);
  const e03 = reviewed.notebook[1];
  assert.deepEqual([e03.kind, e03.source], ["observation", "작업대 영상"]);
  assert.match(e03.text, /18:04:12 민재가 받침대의 인장 위치로 손을 뻗어 들어 올림\n받침대 앞 가림판에 가려 손에 쥔 물체는 보이지 않음/);
  assert.deepEqual(reviewed.footage.frames.map(({ time, pose }) => [time, pose]),
    [["18:04:10", "approach"], ["18:04:11", "reach"], ["18:04:12", "lift"]]);
  assert.match(reviewed.footage.frames[2].caption, /가림판에 가려 보이지 않습니다/);
  const again = (await session.review("18:04:12")).structuredContent;
  assert.deepEqual(ids(again), ["E01", "E03"]);
  assert.equal(again.revision, reviewed.revision);

  const thin = (await session.submit(["E03"])).structuredContent.verdict;
  assert.deepEqual(thin.checks, { claim: null, sufficient: false, relevant: true });
  assert.deepEqual(thin.messages, ["인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다."]);
  assert.deepEqual(thin, (await session.submit(["E03"], "yunseo")).structuredContent.verdict);

  const solved = (await session.submit(["E01", "E03"])).structuredContent;
  assert.equal(solved.verdict.solved, true);
  assert.equal(solved.verdict.ending, ending);
  assert.deepEqual(solved.verdict.messages, [
    "결론과 근거가 기록과 일치합니다. 사건이 해결됐습니다.",
    "작업대 영상: 감지가 끊긴 순간 민재가 인장 위치로 손을 뻗어 들어 올립니다.",
  ]);
  assert.deepEqual(ids(solved), ["E01", "E03"]);
});

const afterDenial = "처음에 들어가지 않았다고 한 건 맞아요. 왜 그렇게 말했는지는 지금 답하고 싶지 않아요.";
const neverDenied = "제가 들어가지 않았다고 말씀드린 적은 없어요. 들어간 건 이미 인정했잖아요.";
// The same confrontation repeated hardens Minjae's tone without changing his position.
const afterDenialPressed = "들어가지 않았다고 한 건 이미 인정했잖아요. 이유는 말하지 않겠다고 했어요.";
const neverDeniedPressed = "몇 번을 물으셔도 같아요. 저는 들어가지 않았다고 한 적이 없어요.";
const pressedDirection = /같은 추궁을 반복하고 있습니다/;

function assertComposed(result, fallback, saidStatements, feedback) {
  assert.equal(result.isError, undefined);
  const { reply } = result.structuredContent;
  assert.deepEqual({ ...reply, direction: undefined }, {
    speaker: "민재", text: fallback, statementId: null, mode: "compose", saidStatements, direction: undefined,
  });
  assert.equal(result.structuredContent.feedback, feedback);
  const [message, ...rest] = result.content.map(({ text }) => text);
  assert.match(message, /^\[민재 대사 작성\] /);
  assert.ok(message.includes(reply.direction));
  assert.ok(saidStatements.every((text) => message.includes(`“${text}”`)));
  assert.ok(message.endsWith(`민재: “${fallback}”`));
  assert.deepEqual(rest, feedback ? [feedback] : []);
  assert.equal(JSON.stringify(result.structuredContent).match(/18:04:12|촬영|태그|단독|가림판/), null);
  return reply;
}

test("the reported chat: why did you lie gets a composed reply grounded in the denial and the admission", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  assertReply(await session.ask({ question: "민재야, 행적 알려줘." }), "E04", denial);
  await session.select();
  assertReply(await session.ask({ ...challenge, question: "6시 3분에 입실한 기록이 있어." }), "E05", admission, pedestalNext);
  const before = await session.view();

  const first = assertComposed(await session.ask({ intent: "other", question: "근데 왜 거짓말했어?" }),
    afterDenial, [denial, admission]);
  assert.match(first.direction, /들어가지 않았다고 말한 사실은 인정하되 왜 그렇게 말했는지는 밝히지 말고/);
  assert.match(first.direction, /시각을 되묻거나 입실 시각만 반복하지 마세요/);
  assert.doesNotMatch(first.direction, pressedDirection);
  let pressed;
  for (const args of [
    { question: "네가 들어간 적 없다고 했잖아" },
    { intent: "confront_lie", question: "그니까 왜 거짓말했냐고" },
    { intent: "other", question: "그니까 왜 그랬냐고" },
    { intent: "accuse_minjae", question: "너 분명 안 들어갔다고 했잖아" },
    { ...challenge, question: "출입 기록 보면 18시 03분에 들어갔는데 왜 안 들어갔다고 했어?" },
  ]) {
    const reply = assertComposed(await session.ask(args), afterDenialPressed, [denial, admission]);
    assert.ok(reply.direction.startsWith(first.direction));
    assert.match(reply.direction, pressedDirection);
    if (pressed) assert.deepEqual(reply, pressed);
    pressed = reply;
  }
  const after = await session.view();
  assert.deepEqual(ids(after), ["E02", "E04", "E05"]);
  assert.deepEqual(after.notebook, before.notebook);
  assert.equal(after.guidance, pedestalNext);
  assertReply(await session.ask({ question: "6분엔 뭘 했어?" }), null, "그 시각에 전시실을 나간 것으로 출입 기록에 나와요.");
});

test("E05 on the first question: Minjae never admits a denial he did not make", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission, pedestalNextAdmitted);
  for (const [question, fallback] of [["왜 거짓말했어?", neverDenied], ["네가 들어간 적 없다고 했잖아", neverDeniedPressed]]) {
    const reply = assertComposed(await session.ask({ intent: "other", question }), fallback, [admission]);
    assert.match(reply.direction, /입실을 부인한 적이 없고/);
    assert.match(reply.direction, /전제를 인정하지 말고/);
  }
  assert.deepEqual(ids(await session.view()), ["E02", "E05"]);
});

test("before the admission a lie accusation keeps the denial, and a log challenge still unlocks E05", async (t) => {
  const session = await (await createHarness(t)).open();
  assertReply(await session.ask({ intent: "other", question: "왜 거짓말했어?" }), null, "제가 무슨 거짓말을 했다는 건가요? 아직 제 행적에 대해 말씀드린 게 없어요.");
  assert.deepEqual(ids(await session.view()), []);
  assertReply(await session.ask(), "E04", denial);
  const kept = assertComposed(await session.ask({ intent: "confront_lie", question: "거짓말하지 마" }),
    "거짓말한 적 없어요. 그 시간에는 전시실에 들어가지 않았다고 말씀드렸잖아요.", [denial]);
  assert.match(kept.direction, /부인을 유지하세요/);
  assert.deepEqual(ids(await session.view()), ["E04"]);

  await session.inspect();
  await session.select();
  assertReply(await session.ask({ ...challenge, question: "들어간 적 없다고 했잖아, 기록엔 18시 03분 입실이야" }),
    "E05", admission, pedestalNext);
  assertComposed(await session.ask({ question: "왜 거짓말했어?" }), afterDenial, [denial, admission]);
});

test("next-step guidance follows the held records and reaches the chat once per step", async (t) => {
  const session = await (await createHarness(t)).open();
  await session.inspect();
  await session.ask();
  await session.select();
  assertReply(await session.ask(challenge), "E05", admission, pedestalNext);
  assertComposed(await session.ask({ question: "왜 거짓말했어?" }), afterDenial, [denial, admission]);
  assertReply(await session.ask(), "E05", admission);

  await session.inspect("pedestal");
  assert.equal((await session.view()).guidance, footageNext);
  assertComposed(await session.ask({ question: "왜 거짓말했어?" }), afterDenial, [denial, admission], footageNext);
  assertComposed(await session.ask({ question: "왜 거짓말했어?" }), afterDenialPressed, [denial, admission]);
  assertReply(await session.ask(), "E05", admission);

  await session.review("18:04:12");
  assert.equal((await session.view()).guidance, null);
  assertComposed(await session.ask({ question: "왜 그랬냐고" }), afterDenial, [denial, admission]);
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05", "E01", "E03"]);
  assert.equal((await session.submit(["E01", "E02"])).structuredContent.verdict.solved, true);
});

test("a lie remark attached to a concrete question leaves that question as asked", async (t) => {
  const session = await (await createHarness(t)).open();
  const sawSeal = "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.";
  const leftAt = "그 시각에 전시실을 나간 것으로 출입 기록에 나와요.";
  await session.inspect();
  await session.ask();
  await session.select();
  await session.ask(challenge);
  for (const intent of ["other", "ask_whereabouts", "confront_lie"]) {
    assertReply(await session.ask({ intent, question: "거짓말 말고 6분에 뭐 했어?" }), null, leftAt);
    assertReply(await session.ask({ intent, question: "왜 거짓말했어? 6분엔 뭘 했는데?" }), null, leftAt);
  }
  for (const intent of ["other", "ask_seal_during_visit", "confront_lie"]) {
    assertReply(await session.ask({ intent, question: "거짓말 말고 인장 봤어?" }), null, sawSeal);
  }
  for (const question of ["거짓말 말고 똑바로 말해", "거짓말 말고 대답해"]) {
    assert.equal((await session.ask({ intent: "other", question })).structuredContent.reply.mode, undefined);
  }
  assertComposed(await session.ask({ intent: "other", question: "근데 왜 거짓말했어?" }), afterDenial, [denial, admission]);
  assert.deepEqual(ids(await session.view()), ["E02", "E04", "E05"]);
});

test("a lie confrontation that presents the log is judged as an entry challenge first", async (t) => {
  const question = "출입 기록에 18시 03분 입실이라고 나와. 왜 안 들어갔다고 거짓말했어?";
  const harness = await createHarness(t);
  const claimed = await harness.open();
  await claimed.inspect();
  await claimed.select();
  assertReply(await claimed.ask({ ...challenge, intent: "confront_lie", question }), "E05", admission, pedestalNextAdmitted);
  assert.deepEqual(ids(await claimed.view()), ["E02", "E05"]);

  const unclear = await harness.open();
  await unclear.inspect();
  assertReply(await unclear.ask(), "E04", denial);
  await unclear.select();
  assertReply(await unclear.ask({ intent: "confront_lie", question, claimId: null, claimedEntryTime: null }), "E04", denial, claimMismatch);
  assert.equal((await unclear.view()).selectedEvidenceId, null);
  assertComposed(await unclear.ask({ intent: "confront_lie", question }), "거짓말한 적 없어요. 그 시간에는 전시실에 들어가지 않았다고 말씀드렸잖아요.", [denial]);
  await unclear.select();
  assertReply(await unclear.ask({ ...challenge, intent: "confront_lie", question }), "E05", admission, pedestalNext);
  assert.deepEqual(ids(await unclear.view()), ["E02", "E04", "E05"]);
});

test("input validation matches the JavaScript baseline: ASCII times, trimmed questions, empty resource templates", async (t) => {
  const { model, open } = await createHarness(t);
  const game = await open();
  await game.inspect();
  await game.select();
  const fullWidth = await game.ask({ intent: "challenge_entry", claimId: "C01_ENTERED", claimedEntryTime: "18:0３" });
  assert.equal(fullWidth.isError, true);
  let view = await game.view();
  assert.equal(view.selectedEvidenceId, "E02");
  assert.deepEqual(view.notebook.map(({ id }) => id), ["E02"]);
  assert.equal((await game.review("18:0４")).isError, true);

  const padded = await game.ask({ question: `${" ".repeat(1000)}그 시간에 전시실에 들어갔어요?` });
  assert.equal(padded.isError, undefined);
  assert.equal((await game.ask({ question: "   " })).isError, true);

  assert.deepEqual((await model.listResourceTemplates()).resourceTemplates, []);
});

test("guidance opens with a contradiction only when this session heard the denial before the admission", async (t) => {
  const harness = await createHarness(t);
  const direct = await harness.open();
  await direct.inspect();
  await direct.select();
  const claimedDenial = { ...challenge, question: "아까 안 들어갔다고 했잖아. 출입 기록에 네가 18시 03분에 전시실에 들어갔다고 나와." };
  assertReply(await direct.ask(claimedDenial), "E05", admission, pedestalNextAdmitted);
  assert.deepEqual(ids(await direct.view()), ["E02", "E05"]);
  assert.equal((await direct.view()).guidance, pedestalNextAdmitted);
  assertReply(await direct.ask(), "E05", admission);
  await direct.inspect("pedestal");
  assert.equal((await direct.view()).guidance, footageNextAdmitted);
  assertReply(await direct.ask(), "E05", admission, footageNextAdmitted);
  assertReply(await direct.ask(), "E05", admission);
  assert.equal((await direct.review("18:04:12")).structuredContent.guidance, null);

  const denied = await harness.open();
  await denied.inspect();
  assertReply(await denied.ask(), "E04", denial);
  await denied.select();
  assertReply(await denied.ask(challenge), "E05", admission, pedestalNext);
  assert.equal((await denied.view()).guidance, pedestalNext);
  await denied.inspect("pedestal");
  assert.equal((await denied.view()).guidance, footageNext);
  assertReply(await denied.ask(), "E05", admission, footageNext);
  assertReply(await denied.ask(), "E05", admission);
  assert.equal((await denied.submit(["E01", "E02"])).structuredContent.guidance, null);
});
