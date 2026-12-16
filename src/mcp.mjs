import { randomUUID } from "node:crypto";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { GameError, Investigation } from "./game/investigation.mjs";

const resourceUri = "ui://casefile-ai/exhibition-room-v3.html";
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
    title: z.string(), briefing: z.string(), premises: z.array(z.string()),
    location: z.object(named), terminal: z.object(named), pedestal: z.object(named), videoPanel: z.object(named),
    npc: z.object({ ...named, role: z.string() }), suspects: z.array(z.object({ ...named, role: z.string() })),
    conclusionQuestion: z.string(),
  }),
  revision: z.number().int().nonnegative(),
  notebook: z.array(z.object({
    id: gameId, kind: z.enum(["observation", "statement"]), title: z.string(),
    source: z.string(), text: z.string(), acquiredBy: z.string(),
  })),
  selectedEvidenceId: gameId.nullable(),
  guidance: z.string().nullable(),
  footageTimes: z.array(z.string()),
  footage: z.object({
    time: z.string(),
    frames: z.array(z.object({ time: z.string(), pose: z.enum(["approach", "reach", "lift"]), caption: z.string() })),
  }).nullable(),
  verdict: z.object({
    solved: z.boolean(),
    checks: z.object({ claim: z.boolean().nullable(), sufficient: z.boolean(), relevant: z.boolean() }),
    messages: z.array(z.string()),
    ending: z.string().optional(),
  }).nullable(),
});
const replySchema = z.object({
  speaker: z.string(), text: z.string(), statementId: gameId.nullable(),
  mode: z.literal("compose").optional(), saidStatements: z.array(z.string()).optional(), direction: z.string().optional(),
});
// Only phrases that hold an earlier statement against Minjae; "거짓말 말고 …" just prefixes another question.
const confrontsLie = (question) => /(?:왜|어째서)\s*(?:그렇게\s*)?(?:거짓말|속였|그랬|말을?\s*바꿨|안\s*들어갔다|들어가지\s*않았다)|거짓말을?\s*(?:했|한|쳤|친|이었)|속였|말을?\s*바꿨|(?:안\s*들어갔|들어가지\s*않았|들어간\s*적(?:이|은)?\s*없)[다었]?(?:고|며|다고|다며)\s*(?:했|그랬|말했)/u.test(question);
// A concrete question about a minute or the seal is answered as asked, even with a lie remark attached.
const asksSpecific = (question, askedTime) => (askedTime !== undefined && /뭐|뭘|무엇|어디|행적/u.test(question)) || question.includes("인장");

function toolResult(structuredContent, message) {
  return { structuredContent, content: message ? [{ type: "text", text: message }] : [] };
}

function readQuestionTime(question) {
  // shortcut: single-time questions only, resolve time ranges when the case supports them.
  const clock = /(?<!\d)(?:(오전|오후)\s*)?([01]?\d|2[0-3])\s*(?:시|[:：])\s*([0-5]?\d)(?!\d)/u.exec(question);
  if (clock) {
    const [, period, hourText, minute] = clock;
    const plainHour = Number(hourText);
    // The case happens around 18시, so a bare 1–11시 such as '6시 4분' means the evening.
    const evening = period === "오후" || (!period && plainHour >= 1 && plainHour < 12);
    const hour = period || evening ? plainHour % 12 + (evening ? 12 : 0) : plainHour;
    return `${String(hour).padStart(2, "0")}:${minute.padStart(2, "0")}`;
  }

  return /(?<!\d)([0-5]?\d)\s*분\s*(?:쯤|엔|에|때|(?=뭐|뭘|무엇|어디|행적))/u.exec(question)?.[1].padStart(2, "0");
}

function resolveDialogueIntent(intent, question, askedTime) {
  // A text fallback can choose a guarded reply, but only the structured challenge can unlock a reversal.
  const mentionsSeal = question.includes("인장");
  const describesVisit = askedTime !== undefined || /입실|들어[가갔오왔]|받침대\s*(?:옆|근처)|있(?:을|었을|던)\s*때/u.test(question);
  const asksAboutSeeingSeal = /인장(?:을|은|도)?\s*(?:직접\s*|못\s*)?(?:봤|보았|보셨|본\s*(?:적|걸|거|것|건)|목격)/u.test(question);
  if (asksAboutSeeingSeal && ["other", "ask_about_seal", "accuse_minjae"].includes(intent)) return "ask_seal_during_visit";
  if (intent === "ask_about_seal" && describesVisit) return "ask_seal_during_visit";
  if ((intent === "other" || intent === "ask_whereabouts") && !mentionsSeal && describesVisit
    && /(?:때|쯤)[.!?]*$/u.test(question)) return "clarify_visit_time";

  if (intent !== "other") return intent;
  if (/^민재\s*심문(?:\s*시작)?[.!]?$/u.test(question)) return "begin_interview";
  if (/범인(?:은|이)\s*(?:너|당신|민재)|(?:너|당신|민재)(?:가|는)?\s+범인/u.test(question)) return "accuse_minjae";
  if (!mentionsSeal && askedTime && /뭐|뭘|무엇|어디|행적/u.test(question)) return "ask_whereabouts";
  if (!mentionsSeal) return intent;

  return describesVisit ? "ask_seal_during_visit" : "ask_about_seal";
}

export function createMcpServer(sessions, widgetHtml) {
  const server = new McpServer({ name: "casefile-ai", version: "0.1.0" });

  registerAppResource(server, "전시실 조사 화면", resourceUri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{
      uri: resourceUri, mimeType: RESOURCE_MIME_TYPE, text: widgetHtml,
      _meta: {
        ui: { prefersBorder: true, csp: {} },
        "openai/ui": { availableDisplayModes: ["inline", "pip"] },
      },
    }],
  }));

  function requireSession({ sessionId, widgetKey }, requiresWidgetKey) {
    const session = sessions.get(sessionId);
    if (!session || (requiresWidgetKey && session.widgetKey !== widgetKey)) {
      throw new GameError("조사 세션에 연결할 수 없습니다. 사건을 다시 열어 주세요.");
    }
    return session;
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
    }, async (args) => toolResult(action(requireSession(args, true).game, args)));
  }

  registerWidgetTool("casefile_view", "수사 노트 읽기", {}, true, (game) => game.view());
  registerWidgetTool("casefile_inspect", "전시실 조사 지점 조사", { targetId: gameId }, false,
    (game, { targetId }) => game.inspect(targetId));
  registerWidgetTool("casefile_review_footage", "작업대 영상 조회", {
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/),
  }, false, (game, { time }) => game.reviewFootage(time));
  registerWidgetTool("casefile_submit_conclusion", "사건 결론 제출", {
    suspectId: gameId,
    removedAt: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/),
    evidenceIds: z.array(gameId).min(1).max(20),
  }, false, (game, args) => game.submitConclusion(args));
  registerWidgetTool("casefile_select_evidence", "다음 질문에 제시할 증거 선택", { evidenceId: gameId.nullable() }, false,
    (game, { evidenceId }) => game.selectEvidence(evidenceId));

  registerAppTool(server, "casefile_ask_minjae", {
    title: "민재에게 질문",
    description: "플레이어가 민재를 심문하거나 질문하거나 범인으로 지목하면 메시지당 한 번 호출하고, 사용자가 입력한 원문을 question에 그대로 보내세요. ‘그 시간에 들어갔어요?’처럼 주어가 생략된 후속 질문도 민재에게 한 말로 해석할 수 있습니다. 다른 인물에게 한 질문에는 이 도구를 쓰지 마세요. 증거 제시는 전시실 화면에서만 처리합니다. 화면 선택 상태를 모르더라도 질문의 의도와 주장만 해석하세요. ‘출입 기록에 18시 03분에 들어갔다고 나오는데요?’는 challenge_entry, C01_ENTERED, 18:03입니다. reply.mode가 없으면 reply의 speaker와 text를 그대로 인용하세요. reply.mode가 compose이면 민재가 이미 한 말을 두고 이어지는 추궁입니다. reply.direction과 reply.saidStatements만 근거로, 플레이어의 표현과 직전 대화에 맞는 민재의 대사 한 문장을 직접 작성해 ‘민재: “…”’로 표시하세요. 그 밖의 사실·동기·자백·인장의 행방은 만들지 말고, 작성이 어렵거나 맥락이 부족하면 reply.text를 그대로 인용하세요. 지침과 기본 대사는 플레이어에게 보이지 마세요. feedback이 있으면 인용문 다음 줄에 조사 안내로 그대로 표시하고, 도구 오류는 오류로 안내하세요. 새로운 사실이나 사건의 결론을 추가하지 마세요.",
    inputSchema: z.strictObject({
      sessionId: uuid.describe("가장 최근에 시작한 현재 플레이의 casefile_open 결과에 있는 sessionId."),
      targetId: z.literal("minjae").describe("질문의 상대를 민재로 확인한 경우에만 사용."),
      // Installed clients may still use the tool definition from before question was added.
      question: z.string().trim().min(1).max(1000).optional()
        .describe("현재 사용자의 발언 원문. ‘받침대 옆에 있을 때’ 같은 짧은 보충도 그대로 보내세요."),
      intent: z.enum(["begin_interview", "ask_whereabouts", "challenge_entry", "ask_about_seal", "ask_seal_during_visit",
        "clarify_visit_time", "accuse_minjae", "review_evidence", "confront_lie", "other"])
        .describe("‘민재 심문’은 begin_interview, 행적·입실 여부 문의나 ‘5분엔 뭘 했지?’ 같은 시각별 행적 질문은 ask_whereabouts, 출입 기록이나 입퇴실 시각으로 입실 자체를 따지면 challenge_entry. ‘인장에 대해 아는 게 있어?’는 ask_about_seal. ‘네가 있을 때 인장이 있었어?’나 ‘인장을 봤다고 인정하면 되잖아’처럼 목격을 묻거나 따지면 ask_seal_during_visit. ‘너가 받침대 옆에 있을 때’처럼 직전 질문의 시각이나 위치만 보충하면 clarify_visit_time. ‘범인은 너야’는 accuse_minjae, 자료 확인 요청은 review_evidence. ‘왜 거짓말했어?’, ‘들어간 적 없다고 했잖아’, ‘그니까 왜 그랬냐고’처럼 민재가 앞서 한 말을 거짓말로 따지거나 그 이유를 추궁하면 confront_lie. 해당하지 않는 질문만 other."),
      claimId: z.literal("C01_ENTERED").nullable()
        .describe("challenge_entry나 confront_lie에서 플레이어가 민재의 전시실 입실을 명시적으로 주장하거나 그 입실 기록을 제시하며 따지는 경우 C01_ENTERED. 일반 질문, 인장 질문 속 입실 전제, 자료 열람은 null."),
      claimedEntryTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable()
        .describe("플레이어가 그 입실 주장에 직접 명시한 시각만 HH:mm으로 정규화합니다. 시각을 생략하면 null이며 다른 자료의 시각을 보충하지 마세요."),
    }),
    outputSchema: z.object({ sessionId: uuid, reply: replySchema, feedback: z.string().optional() }),
    annotations: { ...closedWorld, readOnlyHint: false, idempotentHint: false },
    _meta: { ui: { resourceUri, visibility: ["model"] } },
  }, async (args) => {
    const { game, widgetKey } = requireSession(args, false);
    const question = args.question ?? "";
    const askedTime = readQuestionTime(question);
    const specific = asksSpecific(question, askedTime);
    const intent = resolveDialogueIntent(args.intent === "confront_lie" && specific ? "other" : args.intent, question, askedTime);
    const { feedback, compose, ...reply } = game.ask({
      ...args, intent, askedTime, confrontsLie: !specific && confrontsLie(question),
    });
    let message = `${reply.speaker}: “${reply.text}”`;
    if (compose) {
      Object.assign(reply, { mode: "compose", ...compose });
      message = `[민재 대사 작성] ${compose.direction}\n민재가 이 대화에서 실제로 한 말: ${compose.saidStatements.map((text) => `“${text}”`).join(" / ")}\n작성이 어려우면 기본 대사를 그대로 인용: ${message}`;
    }
    const result = toolResult({ sessionId: args.sessionId, reply }, message);
    if (feedback) {
      result.structuredContent.feedback = feedback;
      result.content.push({ type: "text", text: feedback });
    }
    return { ...result, _meta: { widgetKey, snapshot: game.view() } };
  });

  return server;
}
