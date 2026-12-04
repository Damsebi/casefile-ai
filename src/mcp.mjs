import { randomUUID } from "node:crypto";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GameError, Investigation } from "./game/investigation.mjs";

const resourceUri = "ui://casefile-ai/exhibition-room-v1.html";
const appOnly = {
  ui: { visibility: ["app"] },
  "openai/visibility": "private",
  "openai/widgetAccessible": true,
};
const closedWorld = { openWorldHint: false, destructiveHint: false };
const gameId = z.string().min(1).max(64);
const uuid = z.uuid();
const widgetAccess = { sessionId: uuid, widgetKey: uuid };
const named = { id: gameId, name: z.string() };
const snapshotSchema = z.object({
  scene: z.object({
    title: z.string(), briefing: z.string(),
    location: z.object(named), terminal: z.object(named), npc: z.object({ ...named, role: z.string() }),
  }),
  revision: z.number().int().nonnegative(),
  notebook: z.array(z.object({
    id: gameId, kind: z.enum(["observation", "statement"]), title: z.string(),
    source: z.string(), text: z.string(), acquiredBy: z.string(),
  })),
  selectedEvidenceId: gameId.nullable(),
});
const replySchema = z.object({
  speaker: z.string(), text: z.string(), statementId: gameId.nullable(),
});

function toolResult(structuredContent, message) {
  return { structuredContent, content: message ? [{ type: "text", text: message }] : [] };
}

export function createMcpServer(sessions, widgetHtml) {
  const server = new McpServer({ name: "casefile-ai", version: "0.1.0" });

  registerAppResource(server, "전시실 조사 화면", resourceUri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{
      uri: resourceUri, mimeType: RESOURCE_MIME_TYPE, text: widgetHtml,
      _meta: { ui: { prefersBorder: true, csp: {} } },
    }],
  }));

  function sessionGame({ sessionId, widgetKey }, requiresWidgetKey) {
    const session = sessions.get(sessionId);
    if (!session || (requiresWidgetKey && session.widgetKey !== widgetKey)) {
      throw new GameError("조사 세션에 연결할 수 없습니다. 사건을 다시 열어 주세요.");
    }
    return session.game;
  }

  registerAppTool(server, "casefile_open", {
    title: "전시실 조사 시작",
    description: "‘닫힌 전시실의 인장’의 새 플레이를 시작하고 전시실 위젯을 엽니다. 첫 시작 또는 명시적으로 새 세션을 요청한 경우 호출하세요. 이어지는 민재 질문에는 이 결과의 sessionId를 그대로 쓰세요.",
    inputSchema: z.strictObject({}),
    outputSchema: z.object({ sessionId: uuid }),
    annotations: { ...closedWorld, readOnlyHint: false, idempotentHint: false },
    _meta: { ui: { resourceUri, visibility: ["model"] } },
  }, async () => {
    const sessionId = randomUUID();
    const widgetKey = randomUUID();
    const game = new Investigation();
    sessions.set(sessionId, { game, widgetKey });
    return {
      ...toolResult({ sessionId }, "전시실을 열었습니다. 화면에서 조사하고 이 채팅에서 민재에게 질문할 수 있습니다."),
      _meta: { widgetKey, snapshot: game.view() },
    };
  });

  function registerWidgetTool(name, title, schema, readOnlyHint, action) {
    registerAppTool(server, name, {
      title,
      inputSchema: z.strictObject({ ...widgetAccess, ...schema }),
      outputSchema: snapshotSchema,
      annotations: { ...closedWorld, readOnlyHint, idempotentHint: true },
      _meta: appOnly,
    }, async (args) => toolResult(action(sessionGame(args, true), args)));
  }

  registerWidgetTool("casefile_view", "수사 노트 읽기", {}, true, (game) => game.view());
  registerWidgetTool("casefile_inspect", "출입 단말 조사", { targetId: gameId }, false,
    (game, { targetId }) => game.inspect(targetId));
  registerWidgetTool("casefile_select_evidence", "다음 질문에 제시할 증거 선택", { evidenceId: gameId.nullable() }, false,
    (game, { evidenceId }) => game.selectEvidence(evidenceId));

  server.registerTool("casefile_ask_minjae", {
    title: "민재에게 질문",
    description: "플레이어가 민재에게 자유 질문을 하면 메시지당 한 번만 호출하세요. 민재가 유일한 대화 상대이며 ‘그 시간에 들어갔어요?’처럼 주어가 생략된 후속 질문도 민재에게 한 말로 해석할 수 있습니다. 다른 인물에게 한 질문에는 이 도구를 쓰지 마세요. 증거 제시는 전시실 화면에서만 처리합니다. 화면 선택 상태를 모르더라도 질문의 의도와 주장만 해석하세요. ‘출입 기록에 18시 03분에 들어갔다고 나오는데요?’는 challenge_entry, C01_ENTERED, 18:03입니다. reply의 speaker와 text를 그대로 인용하세요. feedback이 있으면 인용문 다음 줄에 조사 안내로 그대로 표시하고, 도구 오류는 오류로 안내하세요. 새로운 사실이나 사건의 결론을 추가하지 마세요.",
    inputSchema: z.strictObject({
      sessionId: uuid.describe("가장 최근에 시작한 현재 플레이의 casefile_open 결과에 있는 sessionId."),
      targetId: z.literal("minjae").describe("질문의 상대를 민재로 확인한 경우에만 사용."),
      intent: z.enum(["ask_whereabouts", "challenge_entry", "ask_seal_during_visit", "review_evidence", "other"])
        .describe("민재가 전시실에 있었을 때 인장이 있었는지나 봤는지를 물으면 ask_seal_during_visit. ‘너가 입실했을 때, 기념인장이 있었어?’와 ‘들어갔을 때 인장 봤어요?’가 여기에 해당합니다. 입실을 전제하는 표현이 있어도 질문의 초점이 인장이라면 이 의도를 쓰세요. ‘기록에 18시 03분에 들어갔다고 나오는데요?’처럼 기록을 근거로 입실 자체를 따지면 challenge_entry. 행적·입실 여부를 묻는 일반 질문은 ask_whereabouts, 자료를 읽거나 확인해 달라는 요청은 review_evidence, 나머지는 other."),
      claimId: z.literal("C01_ENTERED").nullable()
        .describe("challenge_entry에서 플레이어가 민재의 전시실 입실을 명시적으로 주장하거나 그 입실 기록을 제시하며 따지는 경우 C01_ENTERED. 일반 질문, 인장 질문 속 입실 전제, 자료 열람은 null."),
      claimedEntryTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable()
        .describe("플레이어가 그 입실 주장에 직접 명시한 시각만 HH:mm으로 정규화합니다. 시각을 생략하면 null이며 다른 자료의 시각을 보충하지 마세요."),
    }),
    outputSchema: z.object({ sessionId: uuid, reply: replySchema, feedback: z.string().optional() }),
    annotations: { ...closedWorld, readOnlyHint: false, idempotentHint: false },
  }, async (args) => {
    const { feedback, ...reply } = sessionGame(args, false).ask(args);
    const result = toolResult({ sessionId: args.sessionId, reply }, `${reply.speaker}: “${reply.text}”`);
    if (feedback) {
      result.structuredContent.feedback = feedback;
      result.content.push({ type: "text", text: feedback });
    }
    return result;
  });

  return server;
}
