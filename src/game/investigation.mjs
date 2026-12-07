import case01 from "./case-01.json" with { type: "json" };

const { scene, records, dialogue, rules } = case01;

export class GameError extends Error {}

// Transport-independent session. Only snapshots and resolved replies go to clients.
export class Investigation {
  #notebook = new Map();
  #selectedEvidenceId = null;
  #admittedEntry = false;
  #discussingSeal = false;
  #revision = 0;

  view() {
    return {
      scene: structuredClone(scene),
      revision: this.#revision,
      notebook: [...this.#notebook.values()].map((record) => ({ ...record })),
      selectedEvidenceId: this.#selectedEvidenceId,
    };
  }

  inspect(targetId) {
    if (targetId !== scene.terminal.id) throw new GameError("이곳은 조사할 수 없습니다.");
    this.#reveal(rules.inspectRecordId);
    return this.view();
  }

  selectEvidence(evidenceId) {
    if (evidenceId !== null && this.#notebook.get(evidenceId)?.kind !== "observation") {
      throw new GameError("증거로 제시할 수 있도록 확보한 자료가 아닙니다.");
    }
    this.#setSelection(evidenceId);
    return this.view();
  }

  ask({ targetId, intent, claimId, claimedEntryTime, askedTime }) {
    if (targetId !== scene.npc.id) throw new GameError("지금은 민재에게 질문할 수 있습니다.");

    const presentedId = this.#selectedEvidenceId;
    if (presentedId !== null && !this.#notebook.has(presentedId)) {
      throw new GameError("확보한 자료만 제시할 수 있습니다.");
    }
    this.#setSelection(null);

    if (intent === "clarify_visit_time") {
      intent = this.#discussingSeal ? "ask_seal_during_visit" : "other";
    }
    this.#discussingSeal = intent === "ask_about_seal" || intent === "ask_seal_during_visit";

    let shortReply;
    switch (intent) {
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
    return { speaker: statement.source, text, statementId: statement.id, feedback };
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
