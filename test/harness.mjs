import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startPythonServer } from "../scripts/python-server.mjs";

export const denial = "그 시간에는 전시실에 들어가지 않았어요";
export const admission = "18시 03분에 들어갔고, 18시 04분쯤 받침대 옆에 있었어요";
const pedestalStep = "다음으로 전시실의 받침대 센서를 확인해 인장이 받침대에서 떨어진 시각을 알아볼 수 있습니다.";
const footageStep = "받침대 기록의 시각으로 작업대 영상을 조회하거나, 확보한 기록으로 결론을 제출할 수 있습니다.";
// Guidance after E04 was heard and then E05 …
export const pedestalNext = `민재의 입실 모순이 확인됐습니다. ${pedestalStep}`;
export const footageNext = `민재의 입실 모순이 확인됐습니다. ${footageStep}`;
// … and after E05 came first, with no denial in this session.
export const pedestalNextAdmitted = `민재의 입실이 확인됐습니다. ${pedestalStep}`;
export const footageNextAdmitted = `민재의 입실이 확인됐습니다. ${footageStep}`;
export const ending = "18시 04분 12초, 받침대에서 인장 감지가 끊겼습니다. 그때 전시실에 있던 사람은 민재였습니다. 민재는 인장을 가까이에서 촬영하려고 허락 없이 꺼냈습니다. 무단 반출이 드러날까 봐 처음에는 방에 들어갔다는 사실을 숨겼습니다.";
export const challenge = {
  question: "출입 기록에 18시 03분에 들어갔다고 나오는데요?",
  intent: "challenge_entry",
  claimId: "C01_ENTERED",
  claimedEntryTime: "18:03",
};

// databaseFile: keep the dialogue in a SQLite file the test can open too; otherwise it stays in memory.
export async function createHarness(t, { databaseFile = false } = {}) {
  const directory = databaseFile ? mkdtempSync(join(tmpdir(), "casefile-dialogue-")) : null;
  const database = directory ? join(directory, "dialogue.sqlite3") : ":memory:";
  // Every scenario runs against the real Python MCP server over HTTP.
  const server = startPythonServer(0, { settings: { ...process.env, CASEFILE_DB: database } });
  t.after(async () => {
    // Wait for the server itself, not only its launcher, so it no longer holds the database file.
    await server.stop();
    if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const url = new URL(await server.ready);

  async function connect(name) {
    const client = new Client({ name, version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(url));
    t.after(() => client.close());
    return client;
  }

  const model = await connect("casefile-test-model");
  const widget = await connect("casefile-test-widget-host");

  async function open() {
    const result = await model.callTool({ name: "casefile_open", arguments: {} });
    const { sessionId } = result.structuredContent;
    const { widgetKey } = result._meta;
    const call = (name, args = {}) => widget.callTool({ name, arguments: { sessionId, widgetKey, ...args } });
    return {
      sessionId, widgetKey, result,
      view: async () => (await call("casefile_view")).structuredContent,
      inspect: (targetId = "access-terminal") => call("casefile_inspect", { targetId }),
      review: (time) => call("casefile_review_footage", { time }),
      submit: (evidenceIds, suspectId = "minjae", removedAt = "18:04:12") =>
        call("casefile_submit_conclusion", { suspectId, removedAt, evidenceIds }),
      select: (evidenceId = "E02") => call("casefile_select_evidence", { evidenceId }),
      ask: (args = {}, requestId) => model.callTool({
        name: "casefile_ask_minjae",
        arguments: {
          sessionId, targetId: "minjae", question: "그 시간에 전시실에 들어갔어요?",
          intent: "ask_whereabouts", claimId: null, claimedEntryTime: null, ...args,
        },
        ...(requestId && { _meta: { "casefile/requestId": requestId } }),
      }),
      dialogue: async (afterSeq) => (await call("casefile_read_dialogue", {
        npcId: "minjae", ...(afterSeq !== undefined && { afterSeq }),
      })).structuredContent.turns,
      reference: (turnId, npcId = "minjae") => call("casefile_reference_turn", { npcId, turnId }),
    };
  }

  return { open, model, widget, database };
}
