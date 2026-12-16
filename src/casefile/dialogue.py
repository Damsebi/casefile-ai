"""SQLite record of what was actually said to each NPC, per investigation session."""

from __future__ import annotations

import json
import sqlite3
import time
from pathlib import Path

from .investigation import CASE

IMPORTANCE = {1: "low", 2: "normal", 3: "high"}
TOPIC_KEYWORDS: dict[str, list[str]] = CASE["memory"]["topicKeywords"]

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL,
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  npc_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  request_id TEXT,
  question TEXT NOT NULL,
  speaker TEXT NOT NULL,
  text TEXT NOT NULL,
  topic TEXT,
  tags TEXT NOT NULL,
  importance INTEGER NOT NULL CHECK (importance BETWEEN 1 AND 3),
  statement_id TEXT,
  revealed_statement_id TEXT,
  presented_evidence_id TEXT,
  referenced_turn_id TEXT REFERENCES turns(id),
  result TEXT NOT NULL,
  created_at REAL NOT NULL,
  UNIQUE (session_id, npc_id, seq),
  UNIQUE (session_id, request_id)
);
"""


def topic_tags(*texts: str) -> list[str]:
    joined = " ".join(texts)
    return [tag for tag, words in TOPIC_KEYWORDS.items() if any(word in joined for word in words)]


def public_turn(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"], "seq": row["seq"], "npcId": row["npc_id"], "question": row["question"],
        "speaker": row["speaker"], "text": row["text"], "topic": row["topic"], "tags": json.loads(row["tags"]),
        "importance": IMPORTANCE[row["importance"]], "statementId": row["statement_id"],
        "revealedStatementId": row["revealed_statement_id"], "presentedEvidenceId": row["presented_evidence_id"],
        "referencedTurnId": row["referenced_turn_id"],
    }


class DialogueStore:
    def __init__(self, path: str | Path, timeout: float = 2.0) -> None:
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        # Handlers run one at a time on the server's event loop, so one connection is enough.
        self._db = sqlite3.connect(path, timeout=timeout, isolation_level=None, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA foreign_keys = ON")
        self._db.executescript(SCHEMA)

    def open_session(self, session_id: str, case_id: str) -> None:
        self._db.execute("INSERT INTO sessions (id, case_id, created_at) VALUES (?, ?, ?)", (session_id, case_id, time.time()))

    def save_turn(self, turn: dict, result: dict) -> None:
        self._db.execute(
            "INSERT INTO turns (id, session_id, npc_id, seq, request_id, question, speaker, text, topic, tags, importance,"
            " statement_id, revealed_statement_id, presented_evidence_id, referenced_turn_id, result, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (turn["id"], turn["sessionId"], turn["npcId"], turn["seq"], turn["requestId"], turn["question"],
             turn["speaker"], turn["text"], turn["topic"], json.dumps(turn["tags"], ensure_ascii=False),
             turn["importance"], turn["statementId"], turn["revealedStatementId"], turn["presentedEvidenceId"],
             turn["referencedTurnId"], json.dumps(result, ensure_ascii=False), time.time()),
        )

    def get_turn(self, session_id: str, npc_id: str, turn_id: str) -> dict | None:
        row = self._db.execute("SELECT * FROM turns WHERE id = ? AND session_id = ? AND npc_id = ?",
                               (turn_id, session_id, npc_id)).fetchone()
        return public_turn(row) if row else None

    def turns(self, session_id: str, npc_id: str, after_seq: int = 0) -> list[dict]:
        rows = self._db.execute("SELECT * FROM turns WHERE session_id = ? AND npc_id = ? AND seq > ? ORDER BY seq",
                                (session_id, npc_id, after_seq))
        return [public_turn(row) for row in rows]

    def replayed_result(self, session_id: str, request_id: str) -> dict | None:
        row = self._db.execute("SELECT result FROM turns WHERE session_id = ? AND request_id = ?",
                               (session_id, request_id)).fetchone()
        return json.loads(row["result"]) if row else None

    # Baseline recall before a relevance model: topic overlap first, then importance, then recency.
    def search(self, session_id: str, npc_id: str, query: str, *, skip_recent: int = 4,
               exclude: tuple[str, ...] = (), limit: int = 3) -> list[dict]:
        wanted = set(topic_tags(query))
        if not wanted:
            return []
        turns = self.turns(session_id, npc_id)
        candidates = turns[:-skip_recent] if skip_recent else turns
        last = turns[-1]["seq"] if turns else 1
        scored = []
        for turn in candidates:
            overlap = len(wanted & set(turn["tags"]))
            if overlap and turn["id"] not in exclude:
                importance = next(level for level, label in IMPORTANCE.items() if label == turn["importance"])
                scored.append((overlap * 3 + importance + turn["seq"] / last, turn))
        scored.sort(key=lambda pair: pair[0], reverse=True)
        return [{**turn, "score": round(score, 3)} for score, turn in scored[:limit]]
