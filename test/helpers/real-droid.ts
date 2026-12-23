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

/** One Responses stream: the given tool call, or one line of text. */
function answer(model: string, call?: object) {
  const item = call ?? {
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
    // The droid registers a tool call when its item is added.
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
}
/** A local stand-in for the Factory API and the model behind it. */
export function startStandIn() {
  const requests: ModelRequest[] = [];
  const state: { refuseWith?: number; command?: string } = {};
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
        // The model asks for one shell command, then answers its output.
        const ran = (frame.input ?? []).some(
          (item: { type?: string }) => item.type === "function_call_output",
        );
        const call =
          state.command && !ran
            ? {
                type: "function_call",
                id: "fc_1",
                call_id: "call_1",
                status: "completed",
                name: "Execute",
                arguments: JSON.stringify({
                  summary: "Run",
                  command: state.command,
                }),
              }
            : undefined;
        for (const event of answer(frame.model, call))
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
