import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/server.mjs";

export const denial = "그 시간에는 전시실에 들어가지 않았어요";
export const admission = "18시 03분에 들어갔고, 18시 04분쯤 받침대 옆에 있었어요";
export const challenge = {
  question: "출입 기록에 18시 03분에 들어갔다고 나오는데요?",
  intent: "challenge_entry",
  claimId: "C01_ENTERED",
  claimedEntryTime: "18:03",
};

export async function createHarness(t) {
  const app = await createApp();
  const listener = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  await once(listener, "listening");
  const url = new URL(`http://127.0.0.1:${listener.address().port}/mcp`);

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
      inspect: () => call("casefile_inspect", { targetId: "access-terminal" }),
      select: (evidenceId = "E02") => call("casefile_select_evidence", { evidenceId }),
      ask: (args = {}) => model.callTool({
        name: "casefile_ask_minjae",
        arguments: {
          sessionId, targetId: "minjae", question: "그 시간에 전시실에 들어갔어요?",
          intent: "ask_whereabouts", claimId: null, claimedEntryTime: null, ...args,
        },
      }),
    };
  }

  return { open, model, widget };
}
