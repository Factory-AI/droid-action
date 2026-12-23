import {
  isCliVersionAtLeast,
  MIN_SDK_LAUNCHER_CLI_VERSION,
} from "../../src/utils/cli-version";
import { readDroidCliVersion } from "../../src/utils/droid-cli";

// REVIEW_TEST_DROID is the absolute path of an unreleased build to test. A
// droid found on PATH runs only when it meets the SDK launcher's floor.
const onPath = Bun.which("droid");
export const realDroid =
  process.env.REVIEW_TEST_DROID ||
  (onPath &&
  isCliVersionAtLeast(
    (await readDroidCliVersion(onPath)) ?? "",
    MIN_SDK_LAUNCHER_CLI_VERSION,
  )
    ? onPath
    : null);
if (!realDroid)
  console.log(
    `Skipping real-droid review tests: no droid at or above ${MIN_SDK_LAUNCHER_CLI_VERSION}.`,
  );

type ModelRequest = {
  model: string;
  tools: string[];
  reasoning?: { effort?: string; summary?: string };
};

/** The Responses stream of a turn that ends with one line of text. */
function answer(model: string) {
  const message = {
    type: "message",
    id: "msg_1",
    role: "assistant",
    phase: "final_answer",
    content: [{ type: "output_text", text: "REVIEW_COMPLETE" }],
  };
  const response = { id: "resp_1", type: "response", model };
  return [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [message],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
}
/** A local stand-in for the Factory API and the model behind it. */
export function startStandIn() {
  const requests: ModelRequest[] = [];
  const state: { refuseWith?: number } = {};
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/cli/whoami")
        return Response.json({ userId: "stand-in", orgId: "stand-in" });
      if (pathname.startsWith("/api/llm/")) {
        if (state.refuseWith)
          return Response.json(
            { detail: "Stand-in refusal" },
            { status: state.refuseWith },
          );
        if (server.upgrade(request)) return;
      }
      return Response.json({}, { status: 404 });
    },
    websocket: {
      message(socket, data) {
        const frame = JSON.parse(String(data));
        requests.push({
          model: frame.model,
          tools: (frame.tools ?? [])
            .map((tool: { name: string }) => tool.name)
            .sort(),
          reasoning: frame.reasoning,
        });
        for (const event of answer(frame.model))
          socket.send(JSON.stringify(event));
      },
    },
  });
  const env = {
    FACTORY_API_KEY: "fk-stand-in",
    FACTORY_API_BASE_URL: `http://127.0.0.1:${server.port}`,
    FACTORY_DISABLE_KEYRING: "true",
  };
  return { requests, state, server, env };
}
