import { App } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "전시실 조사", version: "0.1.0" }, { availableDisplayModes: ["inline", "pip"] });
const byId = (id) => document.getElementById(id);
const terminal = byId("terminal");
const evidence = byId("evidence");
const status = byId("status");
const connection = byId("connection");
const displayButton = byId("display-mode");
let displayMode = "inline";
let availableModes = [];
let access;
let snapshot;
let activeInterval;
let acting = false;
let refreshing = false;
let inViewport = true;

const viewport = new IntersectionObserver(([entry]) => {
  inViewport = entry.isIntersecting;
  if (inViewport) void refresh();
});

function nextDisplayMode() {
  return displayMode === "inline" ? "pip" : "inline";
}

function updateDisplayMode(context = {}) {
  displayMode = context.displayMode ?? displayMode;
  availableModes = context.availableDisplayModes ?? availableModes;
  document.documentElement.dataset.displayMode = displayMode;
  displayButton.hidden = !availableModes.includes(nextDisplayMode());
  displayButton.textContent = displayMode === "inline" ? "조사창 고정" : "고정 해제";
}

function evidenceRecord() {
  return snapshot?.notebook.find((entry) => entry.kind === "observation");
}

function setControls() {
  terminal.disabled = !snapshot || acting;
  evidence.disabled = !evidenceRecord() || acting;
}

function render(next) {
  if (snapshot && next.revision <= snapshot.revision) return;
  const wasSelected = snapshot?.selectedEvidenceId;
  snapshot = next;
  const { scene, notebook, selectedEvidenceId } = next;
  byId("case-title").textContent = scene.title;
  byId("briefing").textContent = scene.briefing;
  byId("location").textContent = scene.location.name;
  byId("terminal-name").textContent = scene.terminal.name;
  byId("npc-name").textContent = scene.npc.name;
  byId("npc-role").textContent = scene.npc.role;
  byId("note-count").textContent = notebook.length;
  byId("empty-notes").hidden = notebook.length > 0;
  byId("notebook").replaceChildren(...notebook.map((entry) => {
    const item = byId("note-template").content.cloneNode(true);
    item.querySelector(".note-id").textContent = entry.id;
    item.querySelector(".note-title").textContent = entry.title;
    item.querySelector(".note-source").textContent = `${entry.kind === "statement" ? "진술" : "관찰"} · ${entry.source}`;
    item.querySelector(".note-text").textContent = entry.text;
    return item;
  }));

  const record = evidenceRecord();
  const selected = Boolean(record && selectedEvidenceId === record.id);
  byId("terminal-state").textContent = record ? "기록 확보" : "조사하기";
  evidence.hidden = !record;
  evidence.setAttribute("aria-pressed", String(selected));
  evidence.textContent = record ? `${record.id} ${record.title}${selected ? " · 선택됨" : ""}` : "";
  byId("evidence-hint").textContent = record
    ? selected ? "선택한 자료를 다음 질문에 한 번 제시합니다." : "자료를 선택하면 다음 질문에 제시합니다."
    : "출입 단말에서 자료를 확보하세요.";
  if (wasSelected && !selectedEvidenceId) status.textContent = "채팅에서 민재에게 질문할 수 있습니다.";
  setControls();
}

async function call(name, args = {}) {
  const requestedSession = access;
  const result = await app.callServerTool({ name, arguments: { ...requestedSession, ...args } }, { timeout: 10_000 });
  if (result.isError || !result.structuredContent) {
    throw new Error(result.content.find((item) => item.type === "text")?.text ?? "서버 응답을 확인해 주세요.");
  }
  if (access === requestedSession) render(result.structuredContent);
}

async function act(name, args, message) {
  if (acting || !access) return;
  acting = true;
  setControls();
  try {
    await call(name, args);
    status.textContent = message();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    acting = false;
    setControls();
  }
}

async function refresh() {
  if (!access || document.hidden || (displayMode === "inline" && !inViewport) || refreshing || acting) return;
  refreshing = true;
  try {
    await call("casefile_view");
    connection.hidden = true;
  } catch {
    connection.textContent = "수사 노트를 새로 불러오지 못했습니다. 연결을 다시 확인하는 중입니다.";
    connection.hidden = false;
  } finally {
    refreshing = false;
  }
}

terminal.addEventListener("click", () => act("casefile_inspect", { targetId: snapshot.scene.terminal.id },
  () => "출입 기록을 확보했습니다. 채팅에서 민재에게 질문할 수 있습니다."));
evidence.addEventListener("click", () => act("casefile_select_evidence", {
  evidenceId: snapshot.selectedEvidenceId ? null : evidenceRecord().id,
}, () => snapshot.selectedEvidenceId ? "증거를 선택했습니다. 채팅에서 민재에게 질문하세요." : "제시할 증거가 선택되지 않았습니다."));

displayButton.addEventListener("click", async () => {
  const requestedMode = nextDisplayMode();
  displayButton.disabled = true;
  try {
    const { mode } = await app.requestDisplayMode({ mode: requestedMode }, { timeout: 5_000 });
    updateDisplayMode({ displayMode: mode });
    if (mode !== requestedMode && (requestedMode !== "pip" || mode !== "fullscreen")) {
      status.textContent = "조사창 표시 모드를 전환할 수 없습니다.";
    }
  } catch {
    status.textContent = "조사창 표시 모드를 전환할 수 없습니다.";
  } finally {
    displayButton.disabled = false;
  }
});

app.onhostcontextchanged = updateDisplayMode;
app.ontoolresult = ({ structuredContent, _meta }) => {
  if (!structuredContent?.sessionId || !_meta?.widgetKey || !_meta?.snapshot) return;
  if (access?.sessionId !== structuredContent.sessionId) snapshot = undefined;
  access = { sessionId: structuredContent.sessionId, widgetKey: _meta.widgetKey };
  document.documentElement.classList.toggle("dialogue-view", Boolean(structuredContent.reply));
  status.textContent = "채팅에서 민재에게 질문할 수 있습니다.";
  render(_meta.snapshot);
};
app.onteardown = async () => {
  clearInterval(activeInterval);
  viewport.disconnect();
  return {};
};

try {
  await app.connect(undefined, { timeout: 10_000 });
  updateDisplayMode(app.getHostContext());
  viewport.observe(document.querySelector("main"));
  activeInterval = setInterval(refresh, 2_500);
} catch {
  status.textContent = "전시실을 연결하지 못했습니다. 채팅에서 사건을 다시 열어 주세요.";
}
