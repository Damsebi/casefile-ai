import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { admission, challenge, createHarness, denial, ending } from "./harness.mjs";

const ids = (snapshot) => snapshot.notebook.map(({ id }) => id);
const leftAt = "그 시각에 전시실을 나간 것으로 출입 기록에 나와요.";
const sealBefore = `${denial}. 인장이 거기 있었는지는 제가 답할 수 없어요.`;
const notPresented = "이번 질문에 출입 기록이 제시되지 않았습니다. 화면에서 E02를 선택한 뒤 다시 물어보세요.";
const footageBefore = "영상 속 사람이 손을 뻗는 건 보이네요. 그래도 손에 뭘 쥐었는지는 가림판에 가려서 안 보이잖아요.";
const footageAfter = "받침대 쪽으로 손을 뻗은 건 맞아요. 손에 뭘 쥐었는지는 영상에도 안 보이잖아요.";
const sawSeal = "받침대 옆에 있었던 건 맞아요. 그때 인장을 봤는지까지는 말씀드리고 싶지 않아요.";

test("turns keep the raw question and the full line, and two lines tied to E04 stay separate", async (t) => {
  const harness = await createHarness(t);
  const session = await harness.open();
  const other = await harness.open();

  const first = await session.ask({ question: "  그 시간에 전시실에 들어갔어요?  " });
  const second = await session.ask({ intent: "ask_seal_during_visit", question: "입실했을 때 인장 봤어요?" });
  const omitted = await session.ask({ ...challenge, question: undefined });
  assert.equal(second.structuredContent.reply.text, sealBefore);

  const turns = await session.dialogue();
  assert.deepEqual(turns.map(({ seq }) => seq), [1, 2, 3]);
  assert.deepEqual(turns.map(({ id }) => id), [first, second, omitted].map((result) => result._meta.dialogue.turnId));
  assert.deepEqual(turns.map(({ question }) => question), ["  그 시간에 전시실에 들어갔어요?  ", "입실했을 때 인장 봤어요?", ""]);
  assert.deepEqual(turns.map(({ text }) => text), [denial, sealBefore, denial]);
  assert.deepEqual(turns.map(({ statementId }) => statementId), ["E04", "E04", "E04"]);
  const view = await session.view();
  assert.deepEqual(view.dialogueTurns, { minjae: 3 });
  assert.deepEqual(view.notebook.map(({ id, text }) => [id, text]), [["E04", denial]]);
  assert.deepEqual((await session.dialogue(2)).map(({ seq }) => seq), [3]);

  // A quoted turn and the presented record travel separately in the same question.
  await session.reference(turns[1].id);
  await session.inspect();
  await session.select();
  const quoted = await session.view();
  assert.deepEqual([quoted.referencedTurnId, quoted.selectedEvidenceId], [turns[1].id, "E02"]);
  const reversal = await session.ask(challenge);
  assert.equal(reversal.structuredContent.reply.text, admission);
  assert.deepEqual(reversal.structuredContent.referencedTurn, { turnId: turns[1].id, speaker: "민재", text: sealBefore });
  assert.ok(reversal.content[0].text.startsWith(`[플레이어가 인용한 민재의 앞선 발언] “${sealBefore}”\n`));
  const stored = (await session.dialogue(3))[0];
  assert.deepEqual([stored.presentedEvidenceId, stored.referencedTurnId, stored.statementId], ["E02", turns[1].id, "E05"]);
  const cleared = await session.view();
  assert.deepEqual([cleared.referencedTurnId, cleared.selectedEvidenceId], [null, null]);

  // Only this session's lines with this NPC can be quoted.
  const foreign = await other.ask({ question: "그 시간에 전시실에 들어갔어요?" });
  assert.equal((await session.reference(foreign._meta.dialogue.turnId)).isError, true);
  assert.equal((await session.reference(turns[0].id, "yunseo")).isError, true);
  assert.equal((await other.reference(turns[0].id)).isError, true);
  assert.deepEqual((await other.dialogue()).map(({ text }) => text), [denial]);
  assert.equal((await session.view()).referencedTurnId, null);
});

test("a general answer with no statement ID is recalled by search twenty turns later", async (t) => {
  const harness = await createHarness(t);
  const session = await harness.open();
  const other = await harness.open();
  for (const game of [session, other]) {
    await game.inspect();
    await game.select();
    await game.ask(challenge);
  }
  const target = await session.ask({ question: "6분엔 뭘 했어?" });
  assert.deepEqual([target.structuredContent.reply.text, target.structuredContent.reply.statementId], [leftAt, null]);
  await other.ask({ question: "6분엔 뭘 했어?" });

  const otherTopics = ["인장 봤어?", "4분 뭐했어?", "범인은 너야", "민재 심문", "사라진 인장에 대해서 알고 있는것이 있어?"];
  for (let i = 0; i < 20; i += 1) await session.ask({ intent: "other", question: otherTopics[i % otherTopics.length] });

  const recall = await session.ask({ intent: "other", question: "아까 나갔다던 때 말이야. 그걸 어디서 확인했어?" });
  const { recalledTurns, referencedTurnId } = recall._meta.dialogue;
  const turnId = target._meta.dialogue.turnId;
  assert.equal(referencedTurnId, null);
  assert.equal(recalledTurns[0].id, turnId);
  assert.equal(recalledTurns[0].text, leftAt);
  assert.ok(recalledTurns.length <= 3);
  const ownTurns = new Set((await session.dialogue()).map(({ id }) => id));
  assert.ok(recalledTurns.every(({ id }) => ownTurns.has(id)));
  // The answer is 22 turns back, outside the recent window, and not a notebook statement.
  assert.equal(recall._meta.dialogue.seq - target._meta.dialogue.seq, 21);
  assert.equal((await session.view()).notebook.some(({ text }) => text === leftAt), false);
});

test("a demand to answer continues the topic, while a new topic or record is answered on its own", async (t) => {
  const harness = await createHarness(t);
  const session = await harness.open();
  const interrogation = (result) => result._meta.dialogue.interrogation;
  assert.equal((await session.ask({ intent: "other", question: "답해" })).structuredContent.reply.text,
    "무엇에 대해 답하라는 건지 먼저 말씀해 주세요.");

  await session.inspect();
  await session.ask();
  const lie = await session.ask({ intent: "other", question: "왜 거짓말했어?" });
  assert.equal(lie.structuredContent.reply.text, "거짓말한 적 없어요. 그 시간에는 전시실에 들어가지 않았다고 말씀드렸잖아요.");
  assert.deepEqual(interrogation(lie), {
    topic: "lie_about_entry", basis: { kind: "statement", id: "E04" }, pressCount: 0, lastTurnId: lie._meta.dialogue.turnId,
  });
  for (const pressCount of [1, 2]) {
    const pressed = await session.ask({ intent: "other", question: "답해" });
    assert.equal(pressed.structuredContent.reply.mode, "compose");
    assert.equal(pressed.structuredContent.reply.text, "몇 번을 물으셔도 같아요. 거짓말한 적 없어요.");
    assert.deepEqual([interrogation(pressed).topic, interrogation(pressed).pressCount], ["lie_about_entry", pressCount]);
  }

  const seal = await session.ask({ intent: "other", question: "그럼 인장은 봤어?" });
  assert.equal(seal.structuredContent.reply.text, sealBefore);
  assert.deepEqual([interrogation(seal).topic, interrogation(seal).pressCount], ["seal", 0]);

  // Footage shown before the reversal gets a reaction to what it shows, never the admission.
  await session.inspect("pedestal");
  await session.review("18:04:12");
  await session.select("E03");
  const footage = await session.ask({ intent: "other", question: "답해" });
  assert.deepEqual(footage.structuredContent.reply, { speaker: "민재", statementId: null, text: footageBefore });
  assert.deepEqual(interrogation(footage).basis, { kind: "evidence", id: "E03" });
  assert.equal(footage._meta.dialogue.presentedEvidenceId, "E03");
  await session.select("E03");
  const footageChallenge = await session.ask(challenge);
  assert.deepEqual(footageChallenge.structuredContent.reply, { speaker: "민재", statementId: "E04", text: `${footageBefore} ${denial}` });
  assert.equal(footageChallenge.structuredContent.feedback, notPresented);

  // A record mentioned earlier is context only; this question presents nothing.
  const pressedChallenge = await session.ask({ intent: "other", question: "대답해" });
  assert.equal(pressedChallenge.structuredContent.reply.text, `몇 번을 물으셔도 같아요. ${denial}`);
  assert.equal(pressedChallenge.structuredContent.feedback, notPresented);
  const mentioned = await session.ask({ ...challenge, question: "아까 보여준 출입 기록 말이야, 18시 03분에 들어갔잖아" });
  assert.deepEqual([mentioned.structuredContent.reply.statementId, mentioned._meta.dialogue.presentedEvidenceId], ["E04", null]);
  assert.equal((await session.view()).notebook.some(({ id }) => id === "E05"), false);

  await session.select();
  const admitted = await session.ask(challenge);
  assert.deepEqual([admitted.structuredContent.reply.statementId, admitted._meta.dialogue.presentedEvidenceId], ["E05", "E02"]);
  await session.select("E03");
  const after = await session.ask({ intent: "other", question: "이 영상 봐" });
  assert.equal(after.structuredContent.reply.text, footageAfter);
  assert.equal((await session.submit(["E01", "E03"])).structuredContent.verdict.ending, ending);
});

test("a failed save keeps the notebook and selection, and a resent request is stored once", async (t) => {
  const harness = await createHarness(t, { databaseFile: true });
  const session = await harness.open();
  await session.inspect();
  await session.select();
  const before = await session.view();

  const lock = new DatabaseSync(harness.database);
  lock.exec("BEGIN EXCLUSIVE");
  const failed = await session.ask(challenge, "request-1");
  lock.exec("ROLLBACK");
  lock.close();
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /대화를 저장하지 못했습니다/);
  const kept = await session.view();
  assert.deepEqual(kept, before);
  assert.deepEqual([kept.selectedEvidenceId, ids(kept), kept.dialogueTurns], ["E02", ["E02"], {}]);

  const saved = await session.ask(challenge, "request-1");
  assert.equal(saved.structuredContent.reply.text, admission);
  const resent = await session.ask(challenge, "request-1");
  assert.deepEqual(resent.structuredContent, saved.structuredContent);
  assert.deepEqual(resent.content, saved.content);
  assert.equal(resent._meta.dialogue.turnId, saved._meta.dialogue.turnId);
  assert.equal(resent._meta.dialogue.replayed, true);
  assert.equal((await session.dialogue()).length, 1);
  assert.deepEqual(ids(await session.view()), ["E02", "E05"]);

  // Asking again on purpose, without the same request ID, is a new turn.
  await session.ask(challenge);
  assert.deepEqual((await session.dialogue()).map(({ seq, text }) => [seq, text]), [[1, admission], [2, admission]]);
  await session.inspect("pedestal");
  assert.equal((await session.submit(["E01", "E02"])).structuredContent.verdict.ending, ending);
});

test("footage presented with a concrete question gets a reaction first, then the question's own answer", async (t) => {
  const session = await (await createHarness(t)).open();
  const question = { intent: "other", question: "영상에 인장 쪽으로 손을 뻗는 동작이 보여. 그때 인장은 봤어?" };
  await session.inspect("pedestal");
  await session.review("18:04:12");
  await session.inspect();

  await session.select("E03");
  const before = await session.ask(question);
  assert.deepEqual(before.structuredContent.reply, { speaker: "민재", statementId: "E04", text: `${footageBefore} ${sealBefore}` });
  assert.equal(before._meta.dialogue.presentedEvidenceId, "E03");
  assert.deepEqual(before._meta.dialogue.interrogation.basis, { kind: "evidence", id: "E03" });
  const held = await session.view();
  assert.deepEqual([ids(held), held.selectedEvidenceId], [["E01", "E03", "E02", "E04"], null]);

  await session.select("E03");
  const lie = await session.ask({ intent: "confront_lie", question: "영상에 너 찍혔잖아. 왜 거짓말했어?" });
  assert.deepEqual([lie.structuredContent.reply.text, lie.structuredContent.reply.statementId], [footageBefore, null]);
  assert.equal((await session.view()).notebook.some(({ id }) => id === "E05"), false);

  await session.select();
  assert.equal((await session.ask(challenge)).structuredContent.reply.statementId, "E05");
  await session.select("E03");
  const after = await session.ask(question);
  assert.deepEqual(after.structuredContent.reply, { speaker: "민재", statementId: null, text: `${footageAfter} ${sawSeal}` });
  assert.deepEqual((await session.dialogue()).map(({ text }) => text).slice(-1), [`${footageAfter} ${sawSeal}`]);
});
