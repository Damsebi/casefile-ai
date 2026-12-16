import case01 from "./case-01.json" with { type: "json" };

const { scene, records, dialogue, rules, solution, guidance } = case01;

export class GameError extends Error {}

// Transport-independent session. Only snapshots and resolved replies go to clients.
export class Investigation {
  #notebook = new Map();
  #selectedEvidenceId = null;
  #admittedEntry = false;
  #discussingSeal = false;
  #verdict = null;
  #footage = null;
  #toldInChat = new Set();
  #revision = 0;

  view() {
    return {
      scene: structuredClone(scene),
      revision: this.#revision,
      notebook: [...this.#notebook.values()].map((record) => ({ ...record })),
      selectedEvidenceId: this.#selectedEvidenceId,
      guidance: this.#nextStep() ?? null,
      footageTimes: this.#footageTimes(),
      footage: structuredClone(this.#footage),
      verdict: structuredClone(this.#verdict),
    };
  }

  inspect(targetId) {
    const recordId = Object.hasOwn(rules.inspect, targetId) ? rules.inspect[targetId] : undefined;
    if (!recordId) throw new GameError("이곳은 조사할 수 없습니다.");
    this.#reveal(recordId);
    return this.view();
  }

  // The clip and E03 are released only for a time read from a record this session holds.
  reviewFootage(time) {
    const { clipTime, recordId, frames } = rules.footage;
    if (this.#footageTimes().length === 0) throw new GameError(guidance.noFootageTime);
    if (!this.#footageTimes().includes(time)) throw new GameError("확보한 기록에 나온 시각만 조회할 수 있습니다.");
    if (time !== clipTime) throw new GameError(`${time} 전후로 저장된 작업대 영상이 없습니다.`);
    if (!this.#footage) {
      this.#footage = { time, frames };
      this.#revision += 1;
    }
    this.#reveal(recordId);
    return this.view();
  }

  #footageTimes() {
    return Object.entries(rules.footage.timesByRecord).flatMap(([id, times]) => (this.#notebook.has(id) ? times : []));
  }

  // Judged only from this session's notebook; the ending is released only in a solved verdict.
  submitConclusion({ suspectId, removedAt, evidenceIds }) {
    if (this.#verdict?.solved) throw new GameError("이미 해결된 사건입니다.");
    if (!scene.suspects.some(({ id }) => id === suspectId)) throw new GameError("용의자를 선택해 주세요.");
    const ids = new Set(evidenceIds);
    if (ids.size === 0) throw new GameError("수사 노트에서 근거 자료를 하나 이상 선택해 주세요.");
    if ([...ids].some((id) => !this.#notebook.has(id))) throw new GameError("수사 노트에 확보한 자료만 근거로 제출할 수 있습니다.");

    const goal = rules.conclusion;
    const time = removedAt.length === 5 ? `${removedAt}:00` : removedAt;
    const checks = {
      claim: null,
      sufficient: ids.has(goal.timeRecordId) && goal.identifyingIds.some((id) => ids.has(id)),
      relevant: [...ids].every((id) => goal.relevantIds.includes(id)),
    };
    // Judging the claim on thin or irrelevant evidence would let players compare verdicts to find the culprit.
    if (checks.sufficient && checks.relevant) checks.claim = suspectId === goal.suspectId && time === goal.removedAt;
    const solved = checks.claim === true;
    const messages = [];
    if (checks.claim === false) messages.push("용의자나 인장을 들어낸 시각이 확보한 기록과 맞지 않습니다. 기록의 시각과 그때 전시실에 있던 사람을 다시 대조해 보세요.");
    if (!ids.has(goal.timeRecordId)) {
      const entryKnown = goal.entryIds.some((id) => ids.has(id));
      messages.push(`${entryKnown ? "입실 사실은 알 수 있지만, " : ""}인장이 받침대에서 제거된 시점을 뒷받침할 근거가 부족합니다.`);
    } else if (!checks.sufficient) {
      messages.push("인장이 사라진 시각은 확인했지만, 그 시각에 인장을 들어낸 사람을 특정할 근거가 부족합니다.");
    }
    if (!checks.relevant) messages.push("사건 시간대나 인장과 무관한 자료가 포함됐습니다.");
    if (solved) {
      messages.push("결론과 근거가 기록과 일치합니다. 사건이 해결됐습니다.");
      messages.push(...[...ids].filter((id) => solution.basisNotes[id]).map((id) => solution.basisNotes[id]));
    }
    this.#verdict = { solved, checks, messages, ...(solved && { ending: solution.ending }) };
    this.#revision += 1;
    return this.view();
  }

  selectEvidence(evidenceId) {
    if (evidenceId !== null && this.#notebook.get(evidenceId)?.kind !== "observation") {
      throw new GameError("증거로 제시할 수 있도록 확보한 자료가 아닙니다.");
    }
    this.#setSelection(evidenceId);
    return this.view();
  }

  ask({ targetId, intent, claimId, claimedEntryTime, askedTime, confrontsLie = false }) {
    if (targetId !== scene.npc.id) throw new GameError("지금은 민재에게 질문할 수 있습니다.");

    const presentedId = this.#selectedEvidenceId;
    if (presentedId !== null && !this.#notebook.has(presentedId)) {
      throw new GameError("확보한 자료만 제시할 수 있습니다.");
    }
    this.#setSelection(null);

    if (intent === "clarify_visit_time") {
      intent = this.#discussingSeal ? "ask_seal_during_visit" : "other";
    }
    // Before the admission a challenge with the log must stay a challenge so E05 can still be unlocked.
    if (confrontsLie && (this.#admittedEntry || intent !== "challenge_entry")) intent = "confront_lie";
    // Presenting the log before the admission is judged as a challenge first, so the chance to unlock E05 is not lost.
    if (intent === "confront_lie" && !this.#admittedEntry && presentedId === rules.challenge.evidenceId) intent = "challenge_entry";
    this.#discussingSeal = intent === "ask_about_seal" || intent === "ask_seal_during_visit";

    let shortReply;
    switch (intent) {
      case "confront_lie":
        return this.#confrontLie();
      case "begin_interview":
        shortReply = dialogue.interviewOpening;
        break;
      case "ask_about_seal":
        shortReply = dialogue.aboutSeal;
        break;
      case "accuse_minjae":
        shortReply = this.#admittedEntry ? dialogue.accusation.afterAdmission : dialogue.accusation.beforeAdmission;
        break;
      case "ask_seal_during_visit":
        if (this.#admittedEntry) shortReply = dialogue.sealDuringVisit.afterAdmission;
        break;
      case "review_evidence":
        shortReply = presentedId
          ? "기록은 봤어요. 이 기록에 대해 무엇을 묻고 싶은 건가요?"
          : "어떤 자료를 말씀하시는 건가요?";
        break;
      case "ask_whereabouts":
        if (this.#admittedEntry && askedTime) {
          const replies = dialogue.whereaboutsAfterAdmission;
          const times = Object.keys(replies).filter((time) => time === askedTime || time.endsWith(`:${askedTime}`));
          shortReply = times.length === 1 ? replies[times[0]] : dialogue.unknownWhereabouts;
        }
        break;
      case "challenge_entry":
        break;
      default:
        shortReply = "어느 시간에 있었던 일을 묻는 건지 조금 더 구체적으로 말씀해 주세요.";
    }
    if (shortReply !== undefined) {
      return { speaker: scene.npc.name, text: shortReply, statementId: null };
    }

    const challenge = rules.challenge;
    let feedback;
    if (!this.#admittedEntry && intent === "challenge_entry") {
      if (presentedId !== challenge.evidenceId) {
        feedback = this.#notebook.has(challenge.evidenceId)
          ? `이번 질문에 출입 기록이 제시되지 않았습니다. 화면에서 ${challenge.evidenceId}를 선택한 뒤 다시 물어보세요.`
          : "출입 단말을 조사해 출입 기록을 확보하고, 화면에서 선택한 뒤 다시 물어보세요.";
      } else if (claimId !== challenge.claimId || (claimedEntryTime != null && claimedEntryTime !== challenge.entryTime)) {
        feedback = "출입 기록은 제시됐습니다. 기록의 입실 시각을 확인한 뒤, 증거를 다시 선택하고 민재의 입실을 따져 보세요.";
      } else {
        this.#admittedEntry = true;
      }
    } else if (!this.#admittedEntry && intent === "ask_whereabouts" && presentedId === challenge.evidenceId) {
      feedback = "출입 기록은 제시됐습니다. 기록을 근거로 입실을 따지려면 증거를 다시 선택한 뒤 질문하세요.";
    }

    const statement = this.#reveal(this.#admittedEntry ? challenge.statementId : rules.initialStatementId);
    const text = intent === "ask_seal_during_visit" ? `${statement.text}. ${dialogue.sealDuringVisit.beforeAdmission}` : statement.text;
    return { speaker: statement.source, text, statementId: statement.id, feedback: feedback ?? this.#chatGuidance() };
  }

  // A follow-up on statements already made: the chat model may word the line, but only from what Minjae actually said.
  #confrontLie() {
    const { initialStatementId, challenge } = rules;
    const lines = dialogue.liedAboutEntry;
    const denied = this.#notebook.has(initialStatementId);
    const line = this.#admittedEntry ? (denied ? lines.afterDenial : lines.neverDenied) : denied ? lines.beforeAdmission : null;
    if (!line) return { speaker: scene.npc.name, text: lines.nothingSaid, statementId: null };
    const saidStatements = [initialStatementId, challenge.statementId]
      .filter((id) => this.#notebook.has(id)).map((id) => this.#notebook.get(id).text);
    return {
      speaker: scene.npc.name, text: line.fallback, statementId: null,
      compose: { saidStatements, direction: line.direction },
      feedback: this.#chatGuidance(),
    };
  }

  #nextStep() {
    const { nextAfterStatementId, timeRecordId } = rules.conclusion;
    if (!this.#notebook.has(nextAfterStatementId) || this.#verdict?.solved) return;
    if (!this.#notebook.has(timeRecordId)) return guidance.pedestalNext;
    if (!this.#notebook.has(rules.footage.recordId)) return guidance.footageNext;
  }

  // The widget always shows the current step; the chat gets each step's guidance only once.
  #chatGuidance() {
    const next = this.#nextStep();
    if (!next || this.#toldInChat.has(next)) return;
    this.#toldInChat.add(next);
    return next;
  }

  #setSelection(evidenceId) {
    if (this.#selectedEvidenceId === evidenceId) return;
    this.#selectedEvidenceId = evidenceId;
    this.#revision += 1;
  }

  #reveal(id) {
    if (!this.#notebook.has(id)) {
      this.#notebook.set(id, { id, ...records[id] });
      this.#revision += 1;
    }
    return this.#notebook.get(id);
  }
}
