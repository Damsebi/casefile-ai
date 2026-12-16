"""Transport-independent investigation session for 「닫힌 전시실의 인장」.

Only snapshots and resolved replies leave this module; unreleased records stay in the case data.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

CASE = json.loads((Path(__file__).resolve().parents[1] / "game" / "case-01.json").read_text(encoding="utf-8"))
SCENE = CASE["scene"]
RECORDS = CASE["records"]
DIALOGUE = CASE["dialogue"]
RULES = CASE["rules"]
SOLUTION = CASE["solution"]
GUIDANCE = CASE["guidance"]


# General remarks that a presented record answers on its own; a concrete question is answered after the reaction.
REACTIVE_INTENTS = {"other", "review_evidence", "confront_lie", "accuse_minjae"}
CONFRONTING_TOPICS = {"lie_about_entry", "accusation"}
TOPICS = {
    "confront_lie": "lie_about_entry", "challenge_entry": "entry", "ask_about_seal": "seal",
    "ask_seal_during_visit": "seal", "accuse_minjae": "accusation", "review_evidence": "evidence",
    "begin_interview": "interview",
}


def topic_of(intent: str, asked_time: str | None) -> str | None:
    if intent == "ask_whereabouts":
        return f"whereabouts:{asked_time}" if asked_time else "whereabouts"
    return TOPICS.get(intent)


class GameError(Exception):
    """A player-facing refusal; the session state is unchanged."""


class Investigation:
    def __init__(self) -> None:
        self._notebook: dict[str, dict] = {}
        self._selected_evidence_id: str | None = None
        self._admitted_entry = False
        self._discussing_seal = False
        self._verdict: dict | None = None
        self._footage: dict | None = None
        self._told_in_chat: set[str] = set()
        self._revision = 0
        self._referenced_turn_id: str | None = None
        self._dialogue_turns: dict[str, int] = {}
        self._interrogation: dict[str, dict] = {}

    def view(self) -> dict:
        return {
            "scene": copy.deepcopy(SCENE),
            "revision": self._revision,
            "notebook": [dict(record) for record in self._notebook.values()],
            "selectedEvidenceId": self._selected_evidence_id,
            "guidance": self._next_step(),
            "footageTimes": self._footage_times(),
            "footage": copy.deepcopy(self._footage),
            "verdict": copy.deepcopy(self._verdict),
            "referencedTurnId": self._referenced_turn_id,
            "dialogueTurns": dict(self._dialogue_turns),
        }

    def inspect(self, target_id: str) -> dict:
        record_id = RULES["inspect"].get(target_id)
        if not record_id:
            raise GameError("이곳은 조사할 수 없습니다.")
        self._reveal(record_id)
        return self.view()

    # The clip and E03 are released only for a time read from a record this session holds.
    def review_footage(self, time: str) -> dict:
        footage = RULES["footage"]
        times = self._footage_times()
        if not times:
            raise GameError(GUIDANCE["noFootageTime"])
        if time not in times:
            raise GameError("확보한 기록에 나온 시각만 조회할 수 있습니다.")
        if time != footage["clipTime"]:
            raise GameError(f"{time} 전후로 저장된 작업대 영상이 없습니다.")
        if self._footage is None:
            self._footage = {"time": time, "frames": footage["frames"]}
            self._revision += 1
        self._reveal(footage["recordId"])
        return self.view()

    def _footage_times(self) -> list[str]:
        return [time for record_id, times in RULES["footage"]["timesByRecord"].items()
                if record_id in self._notebook for time in times]

    # Judged only from this session's notebook; the ending is released only in a solved verdict.
    def submit_conclusion(self, suspect_id: str, removed_at: str, evidence_ids: list[str]) -> dict:
        if self._verdict and self._verdict["solved"]:
            raise GameError("이미 해결된 사건입니다.")
        if not any(suspect["id"] == suspect_id for suspect in SCENE["suspects"]):
            raise GameError("용의자를 선택해 주세요.")
        ids = list(dict.fromkeys(evidence_ids))
        if not ids:
            raise GameError("수사 노트에서 근거 자료를 하나 이상 선택해 주세요.")
        if any(record_id not in self._notebook for record_id in ids):
            raise GameError("수사 노트에 확보한 자료만 근거로 제출할 수 있습니다.")

        goal = RULES["conclusion"]
        time = f"{removed_at}:00" if len(removed_at) == 5 else removed_at
        checks = {
            "claim": None,
            "sufficient": goal["timeRecordId"] in ids and any(record_id in ids for record_id in goal["identifyingIds"]),
            "relevant": all(record_id in goal["relevantIds"] for record_id in ids),
        }
        # Judging the claim on thin or irrelevant evidence would let players compare verdicts to find the culprit.
        if checks["sufficient"] and checks["relevant"]:
            checks["claim"] = suspect_id == goal["suspectId"] and time == goal["removedAt"]
        solved = checks["claim"] is True
        messages = []
        if checks["claim"] is False:
            messages.append("용의자나 인장을 들어낸 시각이 확보한 기록과 맞지 않습니다. 기록의 시각과 그때 전시실에 있던 사람을 다시 대조해 보세요.")
        if goal["timeRecordId"] not in ids:
            entry_known = any(record_id in ids for record_id in goal["entryIds"])
            messages.append(f"{'입실 사실은 알 수 있지만, ' if entry_known else ''}인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다.")
        elif not checks["sufficient"]:
            messages.append("인장이 사라진 시각은 확인했지만, 그 시각에 인장을 들어낸 사람을 특정할 근거가 부족합니다.")
        if not checks["relevant"]:
            messages.append("사건 시간대나 인장과 무관한 자료가 포함됐습니다.")
        if solved:
            messages.append("결론과 근거가 기록과 일치합니다. 사건이 해결됐습니다.")
            messages.extend(SOLUTION["basisNotes"][record_id] for record_id in ids if record_id in SOLUTION["basisNotes"])
        self._verdict = {"solved": solved, "checks": checks, "messages": messages}
        if solved:
            self._verdict["ending"] = SOLUTION["ending"]
        self._revision += 1
        return self.view()

    def select_evidence(self, evidence_id: str | None) -> dict:
        if evidence_id is not None and self._notebook.get(evidence_id, {}).get("kind") != "observation":
            raise GameError("증거로 제시할 수 있도록 확보한 자료가 아닙니다.")
        self._set_selection(evidence_id)
        return self.view()

    def select_turn(self, turn_id: str | None) -> dict:
        """Quote a past line in the next question; the server checks the turn belongs to this session and NPC."""
        self._set_reference(turn_id)
        return self.view()

    @property
    def referenced_turn_id(self) -> str | None:
        return self._referenced_turn_id

    def interrogation(self, npc_id: str) -> dict:
        state = self._interrogation.get(npc_id)
        if not state:
            return {"topic": None, "basis": None, "pressCount": 0, "lastTurnId": None}
        return {key: copy.deepcopy(state[key]) for key in ("topic", "basis", "pressCount", "lastTurnId")}

    # A confirmed line changes what the widget shows even when the notebook does not.
    def confirm_turn(self, npc_id: str, turn_id: str) -> int:
        self._dialogue_turns[npc_id] = self._dialogue_turns.get(npc_id, 0) + 1
        self._interrogation.setdefault(npc_id, self._new_interrogation())["lastTurnId"] = turn_id
        self._revision += 1
        return self._dialogue_turns[npc_id]

    def next_turn_seq(self, npc_id: str) -> int:
        return self._dialogue_turns.get(npc_id, 0) + 1

    @staticmethod
    def _new_interrogation() -> dict:
        return {"topic": None, "basis": None, "pressCount": 0, "lastTurnId": None, "question": None}

    def ask(self, *, target_id: str, intent: str, claim_id: str | None = None, claimed_entry_time: str | None = None,
            asked_time: str | None = None, confronts_lie: bool = False, press: bool = False,
            referenced_turn: dict | None = None) -> dict:
        if target_id != SCENE["npc"]["id"]:
            raise GameError("지금은 민재에게 질문할 수 있습니다.")

        presented_id = self._selected_evidence_id
        if presented_id is not None and presented_id not in self._notebook:
            raise GameError("확보한 자료만 제시할 수 있습니다.")
        if referenced_turn is not None and referenced_turn["npcId"] != target_id:
            raise GameError("이 인물과 나눈 대화만 인용할 수 있습니다.")
        self._set_selection(None)
        self._set_reference(None)
        state = self._interrogation.setdefault(target_id, self._new_interrogation())
        referenced_id = referenced_turn["id"] if referenced_turn else None

        # A bare "답해" carries the last question on; a newly presented record is answered on its own terms.
        continuing = False
        if press and presented_id is None:
            if state["question"] is None or state["topic"] is None:
                return self._turn_reply(DIALOGUE["pressing"]["noTopic"], None, state, topic=None, basis=None,
                                        importance=1, presented_id=None, referenced_id=referenced_id, same=False)
            intent, claim_id, claimed_entry_time, asked_time = (state["question"][key] for key in
                                                                ("intent", "claimId", "claimedEntryTime", "askedTime"))
            confronts_lie = False
            continuing = referenced_turn is None
        elif press:
            intent = "review_evidence"

        challenge = RULES["challenge"]
        if intent == "clarify_visit_time":
            intent = "ask_seal_during_visit" if self._discussing_seal else "other"
        # Before the admission a challenge with the log must stay a challenge so E05 can still be unlocked.
        if confronts_lie and (self._admitted_entry or intent != "challenge_entry"):
            intent = "confront_lie"
        # Presenting the log before the admission is judged as a challenge first, so the chance to unlock E05 is not lost.
        if intent == "confront_lie" and not self._admitted_entry and presented_id == challenge["evidenceId"]:
            intent = "challenge_entry"
        self._discussing_seal = intent in ("ask_about_seal", "ask_seal_during_visit")
        # Presented footage or the pedestal record always gets a reaction to what it shows, then the question
        # is answered as usual; the reversal still depends only on the access log (E02).
        reactions = DIALOGUE["evidenceReactions"].get(presented_id)
        reaction = reactions["afterAdmission" if self._admitted_entry else "beforeAdmission"] if reactions else None
        reacts_alone = reaction is not None and intent in REACTIVE_INTENTS

        topic = f"evidence:{presented_id}" if reacts_alone else topic_of(intent, asked_time)
        if presented_id:
            basis = {"kind": "evidence", "id": presented_id}
        elif referenced_id:
            basis = {"kind": "turn", "id": referenced_id}
        elif continuing:
            basis = state["basis"]
        elif topic in CONFRONTING_TOPICS:
            said = [record_id for record_id in (challenge["statementId"], RULES["initialStatementId"]) if record_id in self._notebook]
            basis = {"kind": "statement", "id": said[0]} if said else None
        else:
            basis = None
        same = continuing or (topic is not None and topic == state["topic"] and basis == state["basis"])
        if not continuing:
            state["question"] = {"intent": intent, "claimId": claim_id, "claimedEntryTime": claimed_entry_time,
                                 "askedTime": asked_time}
        turn = {"topic": topic, "basis": basis, "presented_id": presented_id, "referenced_id": referenced_id, "same": same}
        # Repeating a confrontation, or pressing with "답해", hardens the tone; the approved statements stay as they are.
        pressed = same and (continuing or topic in CONFRONTING_TOPICS)

        if reacts_alone:
            return self._turn_reply(self._pressed(reaction, pressed), None, state, importance=2, **turn)
        if intent == "confront_lie":
            return {**self._confront_lie(pressed), "turn": self._commit_topic(state, importance=2, **turn)}
        short_reply, importance = None, 2
        if intent == "begin_interview":
            short_reply, importance = DIALOGUE["interviewOpening"], 1
        elif intent == "ask_about_seal":
            short_reply = DIALOGUE["aboutSeal"]
        elif intent == "accuse_minjae":
            short_reply = DIALOGUE["accusation"]["afterAdmission" if self._admitted_entry else "beforeAdmission"]
        elif intent == "ask_seal_during_visit":
            if self._admitted_entry:
                short_reply = DIALOGUE["sealDuringVisit"]["afterAdmission"]
        elif intent == "review_evidence":
            short_reply = "기록은 봤어요. 이 기록에 대해 무엇을 묻고 싶은 건가요?" if presented_id else "어떤 자료를 말씀하시는 건가요?"
            importance = 2 if presented_id else 1
        elif intent == "ask_whereabouts":
            if self._admitted_entry and asked_time:
                replies = DIALOGUE["whereaboutsAfterAdmission"]
                times = [time for time in replies if time == asked_time or time.endswith(f":{asked_time}")]
                short_reply = replies[times[0]] if len(times) == 1 else DIALOGUE["unknownWhereabouts"]
        elif intent != "challenge_entry":
            short_reply, importance = "어느 시간에 있었던 일을 묻는 건지 조금 더 구체적으로 말씀해 주세요.", 1
        if short_reply is not None:
            return self._turn_reply(self._after(reaction, self._pressed(short_reply, pressed)), None, state,
                                    importance=max(importance, 2) if reaction else importance, **turn)

        feedback = None
        if not self._admitted_entry and intent == "challenge_entry":
            if presented_id != challenge["evidenceId"]:
                feedback = (f"이번 질문에 출입 기록이 제시되지 않았습니다. 화면에서 {challenge['evidenceId']}를 선택한 뒤 다시 물어보세요."
                            if challenge["evidenceId"] in self._notebook
                            else "출입 단말을 조사해 출입 기록을 확보하고, 화면에서 선택한 뒤 다시 물어보세요.")
            elif claim_id != challenge["claimId"] or (claimed_entry_time is not None and claimed_entry_time != challenge["entryTime"]):
                feedback = "출입 기록은 제시됐습니다. 기록의 입실 시각을 확인한 뒤, 증거를 다시 선택하고 민재의 입실을 따져 보세요."
            else:
                self._admitted_entry = True
        elif not self._admitted_entry and intent == "ask_whereabouts" and presented_id == challenge["evidenceId"]:
            feedback = "출입 기록은 제시됐습니다. 기록을 근거로 입실을 따지려면 증거를 다시 선택한 뒤 질문하세요."

        statement_id = challenge["statementId"] if self._admitted_entry else RULES["initialStatementId"]
        revealed = statement_id not in self._notebook
        statement = self._reveal(statement_id)
        text = (f"{statement['text']}. {DIALOGUE['sealDuringVisit']['beforeAdmission']}"
                if intent == "ask_seal_during_visit" else statement["text"])
        # A statement is first said in its approved wording; only a pressed repeat gets the harder tone.
        return {"speaker": statement["source"], "text": self._after(reaction, self._pressed(text, pressed and not revealed)),
                "statementId": statement["id"], "feedback": feedback or self._chat_guidance(),
                "turn": self._commit_topic(state, importance=3 if revealed else 2,
                                           revealed_id=statement["id"] if revealed else None, **turn)}

    @staticmethod
    def _after(reaction: str | None, text: str) -> str:
        return f"{reaction} {text}" if reaction else text

    @staticmethod
    def _pressed(text: str, pressed: bool) -> str:
        return DIALOGUE["pressing"]["prefix"] + text if pressed else text

    def _turn_reply(self, text: str, statement_id: str | None, state: dict, **turn) -> dict:
        return {"speaker": SCENE["npc"]["name"], "text": text, "statementId": statement_id,
                "turn": self._commit_topic(state, **turn)}

    @staticmethod
    def _commit_topic(state: dict, *, topic, basis, importance, presented_id, referenced_id, same, revealed_id=None) -> dict:
        state.update(topic=topic, basis=basis, pressCount=state["pressCount"] + 1 if same else 0)
        return {"topic": topic, "basis": copy.deepcopy(basis), "pressCount": state["pressCount"], "importance": importance,
                "presentedEvidenceId": presented_id, "referencedTurnId": referenced_id, "revealedStatementId": revealed_id}

    # A follow-up on statements already made: the chat model may word the line, but only from what Minjae actually said.
    def _confront_lie(self, pressed: bool = False) -> dict:
        initial_id, admission_id = RULES["initialStatementId"], RULES["challenge"]["statementId"]
        lines = DIALOGUE["liedAboutEntry"]
        denied = initial_id in self._notebook
        if self._admitted_entry:
            line = lines["afterDenial"] if denied else lines["neverDenied"]
        else:
            line = lines["beforeAdmission"] if denied else None
        if line is None:
            return {"speaker": SCENE["npc"]["name"], "text": self._pressed(lines["nothingSaid"], pressed), "statementId": None}
        said = [self._notebook[record_id]["text"] for record_id in (initial_id, admission_id) if record_id in self._notebook]
        direction = f"{line['direction']} {DIALOGUE['pressing']['direction']}" if pressed else line["direction"]
        return {
            "speaker": SCENE["npc"]["name"], "text": line["pressedFallback" if pressed else "fallback"], "statementId": None,
            "compose": {"saidStatements": said, "direction": direction},
            "feedback": self._chat_guidance(),
        }

    def _next_step(self) -> str | None:
        goal = RULES["conclusion"]
        if goal["nextAfterStatementId"] not in self._notebook or (self._verdict and self._verdict["solved"]):
            return None
        if goal["timeRecordId"] not in self._notebook:
            step = GUIDANCE["pedestalNext"]
        elif RULES["footage"]["recordId"] not in self._notebook:
            step = GUIDANCE["footageNext"]
        else:
            return None
        # A contradiction only if this session actually heard the denial before the admission, whatever the player claims.
        order = list(self._notebook)
        denial_id = RULES["initialStatementId"]
        denied_first = denial_id in self._notebook and order.index(denial_id) < order.index(goal["nextAfterStatementId"])
        return f"{GUIDANCE['entryConfirmed']['afterDenial' if denied_first else 'withoutDenial']} {step}"

    # The widget always shows the current step; the chat gets each step's guidance only once.
    def _chat_guidance(self) -> str | None:
        step = self._next_step()
        if not step or step in self._told_in_chat:
            return None
        self._told_in_chat.add(step)
        return step

    def _set_selection(self, evidence_id: str | None) -> None:
        if self._selected_evidence_id == evidence_id:
            return
        self._selected_evidence_id = evidence_id
        self._revision += 1

    def _set_reference(self, turn_id: str | None) -> None:
        if self._referenced_turn_id == turn_id:
            return
        self._referenced_turn_id = turn_id
        self._revision += 1

    def _reveal(self, record_id: str) -> dict:
        if record_id not in self._notebook:
            self._notebook[record_id] = {"id": record_id, **RECORDS[record_id]}
            self._revision += 1
        return self._notebook[record_id]
