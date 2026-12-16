"""MCP server for the casefile-ai ChatGPT app: tools, the widget resource and the /mcp Streamable HTTP endpoint."""

from __future__ import annotations

import copy
import json
import os
import re
import socket
import sqlite3
import sys
import uuid
from pathlib import Path
from typing import Any

import mcp_types as types
import uvicorn
from jsonschema import Draft7Validator
from mcp.server.lowlevel import Server
from mcp.server.transport_security import TransportSecuritySettings
from starlette.responses import Response

from .dialogue import DialogueStore, topic_tags
from .investigation import CASE, SCENE, GameError, Investigation

ROOT = Path(__file__).resolve().parents[2]
WIDGET_PATH = ROOT / "dist" / "exhibition-room.html"
RESOURCE_URI = "ui://casefile-ai/exhibition-room-v3.html"
RESOURCE_MIME_TYPE = "text/html;profile=mcp-app"
ALLOWED_ORIGINS = ("https://chatgpt.com", "https://chat.openai.com")
LOCAL_HOSTS = ["127.0.0.1", "127.0.0.1:*", "localhost", "localhost:*", "[::1]", "[::1]:*"]

APP_ONLY = {"ui": {"visibility": ["app"]}, "openai/visibility": "private", "openai/widgetAccessible": True}
MODEL_UI = {"ui": {"resourceUri": RESOURCE_URI, "visibility": ["model"]}, "ui/resourceUri": RESOURCE_URI}
CLOSED_WORLD = {"openWorldHint": False, "destructiveHint": False}

# JSON Schemas mirror the previous zod definitions so ChatGPT and the widget see the same tool contracts.
UUID = {
    "type": "string", "format": "uuid",
    "pattern": "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
               "|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$",
}
GAME_ID = {"type": "string", "minLength": 1, "maxLength": 64}
CLOCK = {"type": "string", "pattern": r"^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$"}
STRING = {"type": "string"}
NULLABLE_STRING = {"anyOf": [STRING, {"type": "null"}]}


def strict(properties: dict, required: list[str] | None = None) -> dict:
    required = list(properties) if required is None else required
    return {
        "type": "object", "properties": properties, **({"required": required} if required else {}),
        "$schema": "http://json-schema.org/draft-07/schema#", "additionalProperties": False,
    }


def obj(properties: dict, optional: tuple[str, ...] = ()) -> dict:
    return {"type": "object", "properties": properties, "required": [key for key in properties if key not in optional]}


NAMED = obj({"id": GAME_ID, "name": STRING})
PERSON = obj({"id": GAME_ID, "name": STRING, "role": STRING})
SNAPSHOT_SCHEMA = obj({
    "scene": obj({
        "title": STRING, "briefing": STRING, "premises": {"type": "array", "items": STRING},
        "location": NAMED, "terminal": NAMED, "pedestal": NAMED, "videoPanel": NAMED,
        "npc": PERSON, "suspects": {"type": "array", "items": PERSON}, "conclusionQuestion": STRING,
    }),
    "revision": {"type": "integer", "minimum": 0},
    "notebook": {"type": "array", "items": obj({
        "id": GAME_ID, "kind": {"type": "string", "enum": ["observation", "statement"]},
        "title": STRING, "source": STRING, "text": STRING, "acquiredBy": STRING,
    })},
    "selectedEvidenceId": {"anyOf": [GAME_ID, {"type": "null"}]},
    "referencedTurnId": {"anyOf": [STRING, {"type": "null"}]},
    "dialogueTurns": {"type": "object", "additionalProperties": {"type": "integer", "minimum": 0}},
    "guidance": NULLABLE_STRING,
    "footageTimes": {"type": "array", "items": STRING},
    "footage": {"anyOf": [obj({
        "time": STRING,
        "frames": {"type": "array", "items": obj({
            "time": STRING, "pose": {"type": "string", "enum": ["approach", "reach", "lift"]}, "caption": STRING,
        })},
    }), {"type": "null"}]},
    "verdict": {"anyOf": [obj({
        "solved": {"type": "boolean"},
        "checks": obj({"claim": {"anyOf": [{"type": "boolean"}, {"type": "null"}]},
                       "sufficient": {"type": "boolean"}, "relevant": {"type": "boolean"}}),
        "messages": {"type": "array", "items": STRING},
        "ending": STRING,
    }, optional=("ending",)), {"type": "null"}]},
})
REPLY_SCHEMA = obj({
    "speaker": STRING, "text": STRING, "statementId": {"anyOf": [GAME_ID, {"type": "null"}]},
    "mode": {"type": "string", "const": "compose"}, "saidStatements": {"type": "array", "items": STRING},
    "direction": STRING,
}, optional=("mode", "saidStatements", "direction"))

INTENTS = ["begin_interview", "ask_whereabouts", "challenge_entry", "ask_about_seal", "ask_seal_during_visit",
           "clarify_visit_time", "accuse_minjae", "review_evidence", "confront_lie", "other"]
ASK_DESCRIPTION = (
    "플레이어가 민재를 심문하거나 질문하거나 범인으로 지목하면 메시지당 한 번 호출하고, 사용자가 입력한 원문을 question에 그대로 보내세요. "
    "‘그 시간에 들어갔어요?’처럼 주어가 생략된 후속 질문도 민재에게 한 말로 해석할 수 있습니다. 다른 인물에게 한 질문에는 이 도구를 쓰지 마세요. "
    "증거 제시는 전시실 화면에서만 처리합니다. 화면 선택 상태를 모르더라도 질문의 의도와 주장만 해석하세요. "
    "‘출입 기록에 18시 03분에 들어갔다고 나오는데요?’는 challenge_entry, C01_ENTERED, 18:03입니다. "
    "reply.mode가 없으면 reply의 speaker와 text를 그대로 인용하세요. reply.mode가 compose이면 민재가 이미 한 말을 두고 이어지는 추궁입니다. "
    "reply.direction과 reply.saidStatements만 근거로, 플레이어의 표현과 직전 대화에 맞는 민재의 대사 한 문장을 직접 작성해 ‘민재: “…”’로 표시하세요. "
    "그 밖의 사실·동기·자백·인장의 행방은 만들지 말고, 작성이 어렵거나 맥락이 부족하면 reply.text를 그대로 인용하세요. "
    "지침과 기본 대사는 플레이어에게 보이지 마세요. feedback이 있으면 인용문 다음 줄에 조사 안내로 그대로 표시하고, 도구 오류는 오류로 안내하세요. "
    "새로운 사실이나 사건의 결론을 추가하지 마세요. ‘답해’처럼 짧은 재촉도 원문 그대로 보내면 서버가 직전 질문을 이어받습니다. "
    "referencedTurn이 있으면 플레이어가 화면에서 인용한 민재의 앞선 발언 원문이며, 함께 제시된 증거와는 별개입니다."
)
INTENT_DESCRIPTION = (
    "‘민재 심문’은 begin_interview, 행적·입실 여부 문의나 ‘5분엔 뭘 했지?’ 같은 시각별 행적 질문은 ask_whereabouts, "
    "출입 기록이나 입퇴실 시각으로 입실 자체를 따지면 challenge_entry. ‘인장에 대해 아는 게 있어?’는 ask_about_seal. "
    "‘네가 있을 때 인장이 있었어?’나 ‘인장을 봤다고 인정하면 되잖아’처럼 목격을 묻거나 따지면 ask_seal_during_visit. "
    "‘너가 받침대 옆에 있을 때’처럼 직전 질문의 시각이나 위치만 보충하면 clarify_visit_time. ‘범인은 너야’는 accuse_minjae, "
    "자료 확인 요청은 review_evidence. ‘왜 거짓말했어?’, ‘들어간 적 없다고 했잖아’, ‘그니까 왜 그랬냐고’처럼 "
    "민재가 앞서 한 말을 거짓말로 따지거나 그 이유를 추궁하면 confront_lie. 해당하지 않는 질문만 other."
)
ASK_INPUT = strict({
    "sessionId": {**UUID, "description": "가장 최근에 시작한 현재 플레이의 casefile_open 결과에 있는 sessionId."},
    "targetId": {"type": "string", "const": "minjae", "description": "질문의 상대를 민재로 확인한 경우에만 사용."},
    # Installed clients may still use the tool definition from before question was added.
    "question": {"description": "현재 사용자의 발언 원문. ‘받침대 옆에 있을 때’ 같은 짧은 보충도 그대로 보내세요.",
                 "type": "string", "minLength": 1, "maxLength": 1000},
    "intent": {"type": "string", "enum": INTENTS, "description": INTENT_DESCRIPTION},
    "claimId": {"anyOf": [{"type": "string", "const": "C01_ENTERED"}, {"type": "null"}],
                "description": "challenge_entry나 confront_lie에서 플레이어가 민재의 전시실 입실을 명시적으로 주장하거나 그 입실 기록을 제시하며 따지는 경우 C01_ENTERED. 일반 질문, 인장 질문 속 입실 전제, 자료 열람은 null."},
    "claimedEntryTime": {"anyOf": [{"type": "string", "pattern": r"^(?:[01]\d|2[0-3]):[0-5]\d$"}, {"type": "null"}],
                         "description": "플레이어가 그 입실 주장에 직접 명시한 시각만 HH:mm으로 정규화합니다. 시각을 생략하면 null이며 다른 자료의 시각을 보충하지 마세요."},
}, required=["sessionId", "targetId", "intent", "claimId", "claimedEntryTime"])

# A bare demand to answer carries on the last question instead of starting a new one.
PRESS_PATTERN = re.compile(
    r"^(?:거짓말\s*(?:말고|하지\s*말고)\s*)?(?:(?:빨리|어서|얼른|똑바로|제대로)\s*)?"
    r"(?:(?:대답|답|말)\s*(?:해|해요|해\s*봐|해\s*줘|해\s*주세요|하세요|해라|하라고|하라니까)"
    r"|왜\s*(?:대답|답|말)을?\s*안\s*해|그래서(?:요)?|그니까(?:요)?|그러니까(?:요)?)[\s.!?…~]*$")
STORE_FAILED = "대화를 저장하지 못했습니다. 수사 노트와 증거 선택은 그대로입니다. 잠시 후 같은 질문을 다시 보내 주세요."
REQUEST_ID_KEY = "casefile/requestId"


def presses(question: str) -> bool:
    return PRESS_PATTERN.match(question) is not None


# Only phrases that hold an earlier statement against Minjae; "거짓말 말고 …" just prefixes another question.
LIE_PATTERN = re.compile(
    r"(?:왜|어째서)\s*(?:그렇게\s*)?(?:거짓말|속였|그랬|말을?\s*바꿨|안\s*들어갔다|들어가지\s*않았다)"
    r"|거짓말을?\s*(?:했|한|쳤|친|이었)|속였|말을?\s*바꿨"
    r"|(?:안\s*들어갔|들어가지\s*않았|들어간\s*적(?:이|은)?\s*없)[다었]?(?:고|며|다고|다며)\s*(?:했|그랬|말했)")
WHAT_WHERE = re.compile(r"뭐|뭘|무엇|어디|행적")
CLOCK_IN_QUESTION = re.compile(r"(?<![0-9])(?:(오전|오후)\s*)?([01]?[0-9]|2[0-3])\s*(?:시|[:：])\s*([0-5]?[0-9])(?![0-9])")
MINUTE_IN_QUESTION = re.compile(r"(?<![0-9])([0-5]?[0-9])\s*분\s*(?:쯤|엔|에|때|(?=뭐|뭘|무엇|어디|행적))")
DESCRIBES_VISIT = re.compile(r"입실|들어[가갔오왔]|받침대\s*(?:옆|근처)|있(?:을|었을|던)\s*때")
SEES_SEAL = re.compile(r"인장(?:을|은|도)?\s*(?:직접\s*|못\s*)?(?:봤|보았|보셨|본\s*(?:적|걸|거|것|건)|목격)")
ENDS_WITH_WHEN = re.compile(r"(?:때|쯤)[.!?]*$")
BEGIN_INTERVIEW = re.compile(r"^민재\s*심문(?:\s*시작)?[.!]?$")
ACCUSES_MINJAE = re.compile(r"범인(?:은|이)\s*(?:너|당신|민재)|(?:너|당신|민재)(?:가|는)?\s+범인")


def confronts_lie(question: str) -> bool:
    return LIE_PATTERN.search(question) is not None


# A concrete question about a minute or the seal is answered as asked, even with a lie remark attached.
def asks_specific(question: str, asked_time: str | None) -> bool:
    return (asked_time is not None and WHAT_WHERE.search(question) is not None) or "인장" in question


def read_question_time(question: str) -> str | None:
    # shortcut: single-time questions only, resolve time ranges when the case supports them.
    clock = CLOCK_IN_QUESTION.search(question)
    if clock:
        period, hour_text, minute = clock.groups()
        plain_hour = int(hour_text)
        # The case happens around 18시, so a bare 1–11시 such as '6시 4분' means the evening.
        evening = period == "오후" or (not period and 1 <= plain_hour < 12)
        hour = plain_hour % 12 + (12 if evening else 0) if period or evening else plain_hour
        return f"{hour:02d}:{minute.zfill(2)}"
    minute = MINUTE_IN_QUESTION.search(question)
    return minute.group(1).zfill(2) if minute else None


def resolve_dialogue_intent(intent: str, question: str, asked_time: str | None) -> str:
    # A text fallback can choose a guarded reply, but only the structured challenge can unlock a reversal.
    mentions_seal = "인장" in question
    describes_visit = asked_time is not None or DESCRIBES_VISIT.search(question) is not None
    if SEES_SEAL.search(question) and intent in ("other", "ask_about_seal", "accuse_minjae"):
        return "ask_seal_during_visit"
    if intent == "ask_about_seal" and describes_visit:
        return "ask_seal_during_visit"
    if intent in ("other", "ask_whereabouts") and not mentions_seal and describes_visit and ENDS_WITH_WHEN.search(question):
        return "clarify_visit_time"
    if intent != "other":
        return intent
    if BEGIN_INTERVIEW.search(question):
        return "begin_interview"
    if ACCUSES_MINJAE.search(question):
        return "accuse_minjae"
    if not mentions_seal and asked_time and WHAT_WHERE.search(question):
        return "ask_whereabouts"
    if not mentions_seal:
        return intent
    return "ask_seal_during_visit" if describes_visit else "ask_about_seal"


class ToolResult(types.CallToolResult):
    # Successful results omit isError on the wire, as the previous server did.
    is_error: bool | None = None


def text(message: str) -> types.TextContent:
    return types.TextContent(type="text", text=message)


def tool_error(message: str) -> ToolResult:
    return ToolResult(content=[text(message)], is_error=True)


class SessionError(GameError):
    pass


def create_mcp_server(sessions: dict[str, dict], widget_html: str, store: DialogueStore) -> Server:
    def require_session(args: dict, requires_widget_key: bool) -> dict:
        session = sessions.get(args["sessionId"])
        if not session or (requires_widget_key and session["widgetKey"] != args.get("widgetKey")):
            raise SessionError("조사 세션에 연결할 수 없습니다. 사건을 다시 열어 주세요.")
        return session

    def stored(action):
        try:
            return action()
        except sqlite3.Error as error:
            print(f"casefile-ai dialogue store error: {error}", file=sys.stderr, flush=True)
            raise GameError(STORE_FAILED) from error

    def require_npc(npc_id: str) -> None:
        if npc_id != SCENE["npc"]["id"]:
            raise GameError("이 인물과 나눈 대화가 없습니다.")

    def open_game(_args: dict, _call: dict) -> ToolResult:
        session_id, widget_key = str(uuid.uuid4()), str(uuid.uuid4())
        game = Investigation()
        stored(lambda: store.open_session(session_id, CASE["id"]))
        sessions[session_id] = {"game": game, "widgetKey": widget_key}
        return ToolResult(
            structured_content={"sessionId": session_id},
            content=[text("전시실을 열었습니다. 화면에서 조사하고 이 채팅에서 민재에게 질문할 수 있습니다.")],
            _meta={"widgetKey": widget_key, "snapshot": game.view()},
        )

    def ask_minjae(args: dict, call: dict) -> ToolResult:
        session = require_session(args, False)
        session_id, npc_id, request_id = args["sessionId"], args["targetId"], call["requestId"]
        # A resent request returns the turn it already confirmed instead of asking again.
        replayed = request_id and stored(lambda: store.replayed_result(session_id, request_id))
        if replayed:
            return ToolResult(structured_content=replayed["structuredContent"],
                              content=[text(message) for message in replayed["content"]],
                              _meta={"widgetKey": session["widgetKey"], "snapshot": session["game"].view(),
                                     "dialogue": {**replayed["dialogue"], "replayed": True}})

        # Work on a copy: the notebook, selections and interrogation state change only once the turn is stored.
        game = copy.deepcopy(session["game"])
        referenced = None
        if game.referenced_turn_id:
            referenced = stored(lambda: store.get_turn(session_id, npc_id, game.referenced_turn_id))
            if referenced is None:
                raise GameError("인용한 발언을 이 조사 세션의 기록에서 찾을 수 없습니다. 발언을 다시 선택해 주세요.")
        question = args.get("question") or ""
        asked_time = read_question_time(question)
        specific = asks_specific(question, asked_time)
        intent = resolve_dialogue_intent("other" if args["intent"] == "confront_lie" and specific else args["intent"],
                                         question, asked_time)
        reply = game.ask(target_id=npc_id, intent=intent, claim_id=args["claimId"],
                         claimed_entry_time=args["claimedEntryTime"], asked_time=asked_time,
                         confronts_lie=not specific and confronts_lie(question), press=presses(question),
                         referenced_turn=referenced)
        turn = reply.pop("turn")
        feedback, compose = reply.pop("feedback", None), reply.pop("compose", None)
        message = f"{reply['speaker']}: “{reply['text']}”"
        if compose:
            reply.update(mode="compose", **compose)
            said = " / ".join(f"“{line}”" for line in compose["saidStatements"])
            message = (f"[민재 대사 작성] {compose['direction']}\n민재가 이 대화에서 실제로 한 말: {said}\n"
                       f"작성이 어려우면 기본 대사를 그대로 인용: {message}")
        structured = {"sessionId": session_id, "reply": reply}
        if referenced:
            structured["referencedTurn"] = {"turnId": referenced["id"], "speaker": referenced["speaker"], "text": referenced["text"]}
            message = f"[플레이어가 인용한 {referenced['speaker']}의 앞선 발언] “{referenced['text']}”\n{message}"
        messages = [message] + ([feedback] if feedback else [])
        if feedback:
            structured["feedback"] = feedback

        turn_id = str(uuid.uuid4())
        seq = game.next_turn_seq(npc_id)
        exclude = (referenced["id"],) if referenced else ()
        recalled = stored(lambda: store.search(session_id, npc_id, question, exclude=exclude))
        game.confirm_turn(npc_id, turn_id)
        dialogue = {
            "turnId": turn_id, "seq": seq, "presentedEvidenceId": turn["presentedEvidenceId"],
            "referencedTurnId": turn["referencedTurnId"], "interrogation": game.interrogation(npc_id),
            "recalledTurns": [{key: found[key] for key in ("id", "seq", "speaker", "text", "topic", "importance", "score")}
                              for found in recalled],
        }
        raw_question = call["raw"].get("question")
        stored(lambda: store.save_turn({
            "id": turn_id, "sessionId": session_id, "npcId": npc_id, "seq": seq, "requestId": request_id,
            # The question as MCP delivered it, before trimming; an omitted question is kept empty.
            "question": raw_question if isinstance(raw_question, str) else "",
            "speaker": reply["speaker"], "text": reply["text"], "topic": turn["topic"],
            "tags": topic_tags(question, reply["text"]), "importance": turn["importance"],
            "statementId": reply["statementId"], "revealedStatementId": turn["revealedStatementId"],
            "presentedEvidenceId": turn["presentedEvidenceId"], "referencedTurnId": turn["referencedTurnId"],
        }, {"structuredContent": structured, "content": messages, "dialogue": dialogue}))
        session["game"] = game
        return ToolResult(structured_content=structured, content=[text(message) for message in messages],
                          _meta={"widgetKey": session["widgetKey"], "snapshot": game.view(), "dialogue": dialogue})

    def read_dialogue(args: dict, _call: dict) -> ToolResult:
        require_session(args, True)
        require_npc(args["npcId"])
        turns = stored(lambda: store.turns(args["sessionId"], args["npcId"], args.get("afterSeq", 0)))
        fields = ("id", "seq", "question", "speaker", "text", "statementId", "presentedEvidenceId", "referencedTurnId")
        return ToolResult(structured_content={"npcId": args["npcId"], "turns": [{key: turn[key] for key in fields} for turn in turns]},
                          content=[])

    def reference_turn(game: Investigation, args: dict) -> dict:
        require_npc(args["npcId"])
        turn_id = args["turnId"]
        if turn_id is not None and stored(lambda: store.get_turn(args["sessionId"], args["npcId"], turn_id)) is None:
            raise GameError("이 조사 세션에서 이 인물이 한 발언만 인용할 수 있습니다.")
        return game.select_turn(turn_id)

    def widget_tool(action):
        def handle(args: dict, _call: dict) -> ToolResult:
            return ToolResult(structured_content=action(require_session(args, True)["game"], args), content=[])
        return handle

    def tool(name, title, input_schema, output_schema, read_only, idempotent, meta, handler, description=None):
        definition = types.Tool(
            name=name, title=title, description=description, input_schema=input_schema, output_schema=output_schema,
            annotations=types.ToolAnnotations(read_only_hint=read_only, idempotent_hint=idempotent,
                                              destructive_hint=False, open_world_hint=False),
            execution=types.ToolExecution(task_support="forbidden"),
            _meta=meta,
        )
        # Python's \d also matches non-ASCII digits such as '３'; validate like the JavaScript regexes did.
        ascii_schema = json.loads(json.dumps(input_schema).replace(r"\\d", "[0-9]"))
        return name, (definition, Draft7Validator(ascii_schema), handler)

    def widget(name, title, properties, read_only, action):
        return tool(name, title, strict({"sessionId": UUID, "widgetKey": UUID, **properties}), SNAPSHOT_SCHEMA,
                    read_only, True, APP_ONLY, widget_tool(action))

    tools = dict([
        tool("casefile_open", "전시실 조사 시작", strict({}), obj({"sessionId": UUID}), False, False, MODEL_UI, open_game,
             "‘닫힌 전시실의 인장’의 새 플레이를 시작하고 전시실 위젯을 엽니다. 첫 시작 또는 명시적으로 새 세션을 요청한 경우 호출하세요. "
             "이어지는 민재 질문에는 이 결과의 sessionId를 그대로 쓰세요."),
        widget("casefile_view", "수사 노트 읽기", {}, True, lambda game, _args: game.view()),
        widget("casefile_inspect", "전시실 조사 지점 조사", {"targetId": GAME_ID}, False,
               lambda game, args: game.inspect(args["targetId"])),
        widget("casefile_review_footage", "작업대 영상 조회", {"time": CLOCK}, False,
               lambda game, args: game.review_footage(args["time"])),
        widget("casefile_submit_conclusion", "사건 결론 제출", {
            "suspectId": GAME_ID, "removedAt": CLOCK,
            "evidenceIds": {"minItems": 1, "maxItems": 20, "type": "array", "items": GAME_ID},
        }, False, lambda game, args: game.submit_conclusion(args["suspectId"], args["removedAt"], args["evidenceIds"])),
        widget("casefile_select_evidence", "다음 질문에 제시할 증거 선택", {"evidenceId": {"anyOf": [GAME_ID, {"type": "null"}]}},
               False, lambda game, args: game.select_evidence(args["evidenceId"])),
        widget("casefile_reference_turn", "다음 질문에 인용할 과거 발언 선택",
               {"npcId": GAME_ID, "turnId": {"anyOf": [UUID, {"type": "null"}]}}, False, reference_turn),
        tool("casefile_read_dialogue", "인물별 대화 기록 읽기",
             strict({"sessionId": UUID, "widgetKey": UUID, "npcId": GAME_ID, "afterSeq": {"type": "integer", "minimum": 0}},
                    required=["sessionId", "widgetKey", "npcId"]),
             obj({"npcId": GAME_ID, "turns": {"type": "array", "items": obj({
                 "id": UUID, "seq": {"type": "integer", "minimum": 1}, "question": STRING, "speaker": STRING, "text": STRING,
                 "statementId": {"anyOf": [GAME_ID, {"type": "null"}]},
                 "presentedEvidenceId": {"anyOf": [GAME_ID, {"type": "null"}]},
                 "referencedTurnId": {"anyOf": [UUID, {"type": "null"}]},
             })}}), True, True, APP_ONLY, read_dialogue),
        tool("casefile_ask_minjae", "민재에게 질문", ASK_INPUT,
             obj({"sessionId": UUID, "reply": REPLY_SCHEMA, "feedback": STRING,
                  "referencedTurn": obj({"turnId": UUID, "speaker": STRING, "text": STRING})},
                 optional=("feedback", "referencedTurn")),
             False, False, MODEL_UI, ask_minjae, ASK_DESCRIPTION),
    ])

    async def list_tools(_ctx, _params) -> types.ListToolsResult:
        return types.ListToolsResult(tools=[definition for definition, _, _ in tools.values()])

    async def call_tool(_ctx, params: types.CallToolRequestParams) -> ToolResult:
        if params.name not in tools:
            return tool_error(f"알 수 없는 도구입니다: {params.name}")
        _, validator, handler = tools[params.name]
        raw = params.arguments or {}
        args = raw
        request_id = (params.meta or {}).get(REQUEST_ID_KEY)
        if request_id is not None and not (isinstance(request_id, str) and 0 < len(request_id) <= 128):
            return tool_error(f"_meta.{REQUEST_ID_KEY}는 1~128자 문자열이어야 합니다.")
        if isinstance(args.get("question"), str):
            # Trimmed before the length check, as the previous zod schema did.
            args = {**args, "question": args["question"].strip()}
        problem = next(iter(sorted(validator.iter_errors(args), key=lambda error: list(error.path))), None)
        if problem:
            where = ".".join(str(part) for part in problem.path) or "입력"
            return tool_error(f"입력 형식이 올바르지 않습니다 ({where}): {problem.message}")
        try:
            return handler(args, {"raw": raw, "requestId": request_id})
        except GameError as error:
            return tool_error(str(error))

    async def list_resources(_ctx, _params) -> types.ListResourcesResult:
        return types.ListResourcesResult(resources=[
            types.Resource(name="전시실 조사 화면", uri=RESOURCE_URI, mime_type=RESOURCE_MIME_TYPE)])

    async def read_resource(_ctx, params: types.ReadResourceRequestParams) -> types.ReadResourceResult:
        if str(params.uri) != RESOURCE_URI:
            raise ValueError(f"Unknown resource: {params.uri}")
        return types.ReadResourceResult(contents=[types.TextResourceContents(
            uri=RESOURCE_URI, mime_type=RESOURCE_MIME_TYPE, text=widget_html,
            _meta={"ui": {"prefersBorder": True, "csp": {}}, "openai/ui": {"availableDisplayModes": ["inline", "pip"]}},
        )])

    async def list_resource_templates(_ctx, _params) -> types.ListResourceTemplatesResult:
        return types.ListResourceTemplatesResult(resource_templates=[])

    return Server("casefile-ai", version="0.1.0", on_list_tools=list_tools, on_call_tool=call_tool,
                  on_list_resources=list_resources, on_list_resource_templates=list_resource_templates,
                  on_read_resource=read_resource)


def create_app():
    if not WIDGET_PATH.exists():
        raise SystemExit(f"위젯 빌드가 없습니다 ({WIDGET_PATH}). 먼저 npm.cmd run build를 실행하세요.")
    # shortcut: sessions are process-local for this playtest. Use a shared store for multi-instance hosting.
    sessions: dict[str, dict] = {}
    store = DialogueStore(os.environ.get("CASEFILE_DB") or ROOT / "data" / "casefile.sqlite3")
    server = create_mcp_server(sessions, WIDGET_PATH.read_text(encoding="utf-8"), store)
    mcp_app = server.streamable_http_app(
        json_response=True, stateless_http=True,
        transport_security=TransportSecuritySettings(
            enable_dns_rebinding_protection=True, allowed_hosts=LOCAL_HOSTS, allowed_origins=list(ALLOWED_ORIGINS)),
    )

    async def app(scope, receive, send):
        # Same gate as before: only ChatGPT origins (or none), and POST only on /mcp.
        if scope["type"] == "http" and scope["path"] == "/mcp":
            headers = dict(scope["headers"])
            origin = headers.get(b"origin", b"").decode("latin-1")
            if origin and origin not in ALLOWED_ORIGINS:
                return await Response(status_code=403)(scope, receive, send)
            if scope["method"] != "POST":
                return await Response(status_code=405, headers={"Allow": "POST"})(scope, receive, send)
        await mcp_app(scope, receive, send)

    return app


def main() -> None:
    port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("CASEFILE_PORT") or 8787)
    app = create_app()
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", port))
    except OSError:
        print(f"127.0.0.1:{port} 포트가 이미 사용 중입니다. 그 포트의 기존 casefile-ai 서버 또는 터널을 종료한 뒤 다시 실행하세요.",
              file=sys.stderr, flush=True)
        raise SystemExit(1)
    listener.listen(128)
    print(f"casefile-ai MCP at http://127.0.0.1:{listener.getsockname()[1]}/mcp", flush=True)
    config = uvicorn.Config(app, log_level="warning", lifespan="on")
    uvicorn.Server(config).run(sockets=[listener])
