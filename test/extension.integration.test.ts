import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOtariExtension } from "../src/index.js";

async function body(
  request: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
    string,
    unknown
  >;
}

function sse(
  response: ServerResponse,
  chunks: unknown[],
  headers: Record<string, string> = {},
): void {
  response.writeHead(200, { "content-type": "text/event-stream", ...headers });
  for (const chunk of chunks)
    response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end("data: [DONE]\n\n");
}

function toolChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

describe("Pi–Otari integration", () => {
  // These runs use the real environment; keep a developer's own `otari` and
  // `~/.otari` rules out of them.
  beforeEach(() => vi.stubEnv("OTARI_GUARDRAILS", "off"));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { efforts: ["low", "high"], fromMedium: "high" },
    { efforts: ["low", "high", "xhigh", "max"], fromMedium: "high" },
    { efforts: ["high"], fromMedium: "high" },
    { efforts: ["low"], fromMedium: "low" },
    { efforts: ["xhigh", "max"], fromMedium: "xhigh" },
  ] as const)(
    "offers declared levels $efforts and sends clamped selections and off correctly",
    async ({ efforts, fromMedium }) => {
      const sent = new Map<string, unknown>();
      const server = createServer(async (request, response) => {
        if (request.method === "GET" && request.url === "/api/v1/models") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              data: [
                {
                  id: "x/switchable",
                  supported_parameters: ["reasoning"],
                  reasoning: { supported_efforts: ["none", ...efforts] },
                },
                {
                  id: "x/always",
                  supported_parameters: ["reasoning"],
                  reasoning: { supported_efforts: efforts },
                },
              ],
            }),
          );
          return;
        }
        if (
          request.method === "POST" &&
          request.url === "/api/v1/chat/completions"
        ) {
          const payload = await body(request);
          sent.set(
            payload.model as string,
            "reasoning_effort" in payload
              ? payload.reasoning_effort
              : "(omitted)",
          );
          sse(response, [
            toolChunk({ role: "assistant", content: "done" }),
            toolChunk({}, "stop"),
          ]);
          return;
        }
        response.writeHead(404).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Expected TCP server");

      vi.stubEnv("OTARI_API_KEY", "tk_integration");
      vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
      const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-integration-"));
      const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        extensionFactories: [createOtariExtension()],
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader,
        sessionManager: SessionManager.inMemory(cwd),
      });
      try {
        await session.modelRuntime.refresh({ allowNetwork: true });
        for (const id of ["x/switchable", "x/always"]) {
          const model = session.modelRuntime.getModel("otari", id);
          if (!model) throw new Error(`Expected Otari model ${id}`);
          await session.setModel(model);
          expect(session.getAvailableThinkingLevels()).toEqual(
            id === "x/switchable" ? ["off", ...efforts] : [...efforts],
          );
          session.setThinkingLevel("off");
          expect(session.thinkingLevel).toBe(
            id === "x/switchable" ? "off" : efforts[0],
          );
          await session.prompt("Reply with done.");
          expect(sent.get(id)).toBe(
            id === "x/switchable" ? "none" : efforts[0],
          );

          // A stale unsupported selection becomes an actual declared level,
          // not an alias that remains labelled medium in the picker.
          session.setThinkingLevel("medium");
          expect(session.thinkingLevel).toBe(fromMedium);
          await session.prompt("Reply with done again.");
          expect(sent.get(id)).toBe(fromMedium);

          for (const effort of efforts) {
            session.setThinkingLevel(effort);
            expect(session.thinkingLevel).toBe(effort);
            await session.prompt("Reply with done at this effort.");
            expect(sent.get(id)).toBe(effort);
          }
        }
      } finally {
        session.dispose();
        server.close();
      }
    },
  );

  it("preserves the selected reasoning level and reports a rejected level without retrying", async () => {
    let completionCount = 0;
    let completionPayload: Record<string, unknown> | undefined;
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ data: [{ id: "test-model", reasoning: true }] }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        completionCount += 1;
        completionPayload = await body(request);
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: {
              message:
                "reasoning_effort 'medium' is unsupported; available values: low, high",
              type: "invalid_request_error",
            },
          }),
        );
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-integration-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [createOtariExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      const model = session.modelRuntime.getModel("otari", "test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected Otari model");
      await session.setModel(model);
      // The session starts without a model, so its level is "off", and Pi
      // keeps the current level on a model switch unless settings say
      // otherwise. Select the level explicitly so the test does not depend on
      // ambient provider keys giving the session an initial model.
      session.setThinkingLevel("medium");
      await session.prompt("Reply with done.");

      expect(completionPayload?.reasoning_effort).toBe("medium");
      expect(
        (
          completionPayload?.messages as Array<{ role: string }> | undefined
        )?.[0]?.role,
      ).toBe("system");
      // Pi does not retry the turn. The other two requests are the
      // extension's one check per refresh that the error is not about its
      // web fetch or web search declaration.
      expect(completionCount).toBe(3);
      expect(session.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "error",
        errorMessage: expect.stringContaining(
          'Otari model "test-model" rejected reasoning level "medium".',
        ),
      });
      expect(
        (session.state.messages.at(-1) as { errorMessage?: string })
          .errorMessage,
      ).toContain("available values: low, high");
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it("explains a gateway rejection of a selector that discovery no longer lists", async () => {
    let completionCount = 0;
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "nebius:test-model" }] }));
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        completionCount += 1;
        expect((await body(request)).model).toBe("mzai:test-model");
        response.writeHead(400, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            detail: "No credential is configured for 'mzai' on this deployment",
          }),
        );
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    vi.stubEnv("OTARI_MODELS", "mzai:test-model");
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-integration-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [createOtariExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      // OTARI_MODELS keeps the selector registered even though discovery
      // lists the model under another provider now.
      const model = session.modelRuntime.getModel("otari", "mzai:test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected the OTARI_MODELS selector");
      await session.setModel(model);
      await session.prompt("Reply with done.");

      // Pi retries a turn whose error text looks transient, so the
      // explanation must not read as one (it carries no URL or port). The
      // other two requests are the extension's one check per refresh that the
      // error is not about its web fetch or web search declaration.
      expect(completionCount).toBe(3);
      const last = session.state.messages.at(-1) as {
        stopReason?: string;
        errorMessage?: string;
      };
      expect(last.stopReason).toBe("error");
      expect(last.errorMessage).not.toContain("127.0.0.1");
      expect(last.errorMessage).toContain('does not list "mzai:test-model"');
      expect(last.errorMessage).toContain('listed as "nebius:test-model"');
      // The gateway's own reason follows the explanation.
      expect(last.errorMessage).toMatch(
        /\n\n400 \{"detail":"No credential is configured for 'mzai' on this deployment"\}$/,
      );
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it("routes the selected model through Otari and continues after a tool call", async () => {
    let completionCount = 0;
    const conversationIds: unknown[] = [];
    const server = createServer(async (request, response) => {
      expect(request.headers.authorization).toBe("Bearer tk_integration");
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        completionCount += 1;
        conversationIds.push(request.headers["otari-conversation-id"]);
        const payload = await body(request);
        expect(payload.model).toBe("test-model");
        if (completionCount === 1) {
          sse(response, [
            toolChunk({
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "echo", arguments: '{"text":"hello"}' },
                },
              ],
            }),
            toolChunk({}, "tool_calls"),
          ]);
        } else {
          expect(JSON.stringify(payload.messages)).toContain("hello");
          sse(response, [
            toolChunk({ role: "assistant", content: "done" }),
            toolChunk({}, "stop"),
          ]);
        }
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-integration-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [
        createOtariExtension(),
        (pi: ExtensionAPI) =>
          pi.registerTool({
            name: "echo",
            label: "Echo",
            description: "Return the supplied text",
            parameters: Type.Object({ text: Type.String() }),
            async execute(_id, params) {
              return {
                content: [{ type: "text", text: params.text }],
                details: {},
              };
            },
          }),
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      const model = session.modelRuntime.getModel("otari", "test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected Otari model");
      await session.setModel(model);
      await session.prompt("Use echo, then finish.");
      expect(completionCount).toBe(2);
      // Both requests of the turn carry Pi's session id, so Otari keeps them
      // in one trace.
      expect(conversationIds).toEqual([session.sessionId, session.sessionId]);
      expect(session.state.messages.at(-1)?.role).toBe("assistant");
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it("reports Otari's settled cost instead of Pi's catalog estimate", async () => {
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            data: [
              {
                id: "test-model",
                pricing: {
                  input_price_per_million: 3,
                  output_price_per_million: 15,
                },
              },
            ],
          }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        await body(request);
        sse(
          response,
          [
            toolChunk({ role: "assistant", content: "done" }),
            toolChunk({}, "stop"),
            // Otari's terminal usage-only chunk, with the settled cost.
            {
              id: "chatcmpl-test",
              choices: [],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 1000,
                cost_usd: "0.123456",
                pricing_source: "organization",
              },
            },
          ],
          {
            "otari-provider": "azure-eu",
            "otari-model": "gpt-5-mini",
            "otari-fallback": "true",
            "otari-attempt-count": "2",
          },
        );
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-integration-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [createOtariExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      const model = session.modelRuntime.getModel("otari", "test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected Otari model");
      await session.setModel(model);
      await session.prompt("Reply with done.");
      const answer = session.state.messages.at(-1);
      expect(answer?.role).toBe("assistant");
      if (!answer || !("usage" in answer) || !answer.usage)
        throw new Error("Expected an assistant message with usage");
      // The catalog rates would give 1000*3/1e6 + 1000*15/1e6 = 0.018.
      expect(answer.usage.cost.total).toBe(0.123456);
      expect(answer.usage.cost.totalFromProvider).toBe(true);
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it("starts a subagent on the model Otari recommends", async () => {
    let recommendBody: Record<string, unknown> | undefined;
    let spawnedModel: string | undefined;
    let completionCount = 0;
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            data: [
              { id: "anthropic:claude-opus-5-5" },
              { id: "openai:gpt-5-mini" },
            ],
          }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/routing/recommend"
      ) {
        expect(request.headers.authorization).toBe("Bearer tk_integration");
        recommendBody = await body(request);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            model: "openai:gpt-5-mini",
            reason: "jev chose openai:gpt-5-mini",
          }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        completionCount += 1;
        sse(
          response,
          completionCount === 1
            ? [
                toolChunk({
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_spawn",
                      type: "function",
                      function: {
                        name: "subagent",
                        arguments: JSON.stringify({
                          agent: "scout",
                          task: "Find the config loader",
                        }),
                      },
                    },
                  ],
                }),
                toolChunk({}, "tool_calls"),
              ]
            : [
                toolChunk({ role: "assistant", content: "done" }),
                toolChunk({}, "stop"),
              ],
        );
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-integration-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ otari: { subagentRouting: { enabled: true } } }),
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [
        createOtariExtension(),
        // Stands in for pi-subagents' tool, to see the input it receives.
        (pi: ExtensionAPI) =>
          pi.registerTool({
            name: "subagent",
            label: "Subagent",
            description: "Start a subagent",
            parameters: Type.Object({
              agent: Type.String(),
              task: Type.String(),
              model: Type.Optional(Type.String()),
            }),
            async execute(_id, params) {
              spawnedModel = params.model;
              return { content: [{ type: "text", text: "ok" }], details: {} };
            },
          }),
      ],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      const model = session.modelRuntime.getModel(
        "otari",
        "anthropic:claude-opus-5-5",
      );
      if (!model) throw new Error("Expected Otari model");
      await session.setModel(model);
      await session.prompt("Ask a scout to find the config loader.");

      expect(spawnedModel).toBe("otari/openai:gpt-5-mini");
      expect(recommendBody).toMatchObject({
        harness: "pi",
        tool_use_id: "call_spawn",
        agent_type: "scout",
        prompt: "Find the config loader",
        parent_model: "otari/anthropic:claude-opus-5-5",
      });
      expect(recommendBody).not.toHaveProperty("candidates");
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it.each([
    ["available", false],
    ["available", true],
    ["unavailable", false],
    ["missing", false],
    ["error", false],
  ] as const)(
    "recommends only confirmed web tools (tools catalog: %s, custom SYSTEM.md: %s)",
    async (catalog, customPrompt) => {
      let completionPayload: Record<string, unknown> | undefined;
      const server = createServer(async (request, response) => {
        expect(request.headers.authorization).toBe("Bearer tk_integration");
        if (request.method === "GET" && request.url === "/api/v1/models") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
          return;
        }
        if (
          catalog !== "missing" &&
          request.method === "GET" &&
          request.url === "/api/v1/tools"
        ) {
          response.writeHead(catalog === "error" ? 503 : 200, {
            "content-type": "application/json",
          });
          response.end(
            JSON.stringify({
              data: [
                { id: "otari_web_search", available: catalog === "available" },
                { id: "otari_web_fetch", available: catalog === "available" },
              ],
            }),
          );
          return;
        }
        if (
          request.method === "POST" &&
          request.url === "/api/v1/chat/completions"
        ) {
          completionPayload = await body(request);
          sse(response, [
            toolChunk({ role: "assistant", content: "done" }),
            toolChunk({}, "stop"),
          ]);
          return;
        }
        response.writeHead(404).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Expected TCP server");

      vi.stubEnv("OTARI_API_KEY", "tk_integration");
      vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
      const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-search-"));
      const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
      // A custom prompt replaces Pi's default rules, which must not take the
      // guidelines with them.
      if (customPrompt) {
        await writeFile(join(agentDir, "SYSTEM.md"), "You are a custom agent.");
      }
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        extensionFactories: [createOtariExtension()],
      });
      await resourceLoader.reload();
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader,
        sessionManager: SessionManager.inMemory(cwd),
      });
      try {
        await session.modelRuntime.refresh({ allowNetwork: true });
        const model = session.modelRuntime.getModel("otari", "test-model");
        expect(model).toBeDefined();
        if (!model) throw new Error("Expected Otari model");
        await session.setModel(model);
        await session.prompt("Reply with done.");

        // Unknown tools are still optimistically declared, but not recommended.
        if (catalog === "unavailable") {
          expect(JSON.stringify(completionPayload?.tools)).not.toContain(
            "otari_web_",
          );
        } else {
          expect(completionPayload?.tools).toEqual(
            expect.arrayContaining([
              { type: "otari_web_search" },
              { type: "otari_web_fetch" },
            ]),
          );
        }
        const tools = completionPayload?.tools as Array<{ type: string }>;
        expect(tools.some((tool) => tool.type === "function")).toBe(true);
        const messages = JSON.stringify(completionPayload?.messages);
        if (customPrompt) expect(messages).toContain("You are a custom agent.");
        for (const tool of ["web_search", "web_fetch"]) {
          if (catalog === "available") {
            expect(messages).toContain(`${tool} before curl, wget, or bash`);
          } else {
            expect(messages).not.toContain(
              `${tool} before curl, wget, or bash`,
            );
          }
        }
        expect(session.state.messages.at(-1)).toMatchObject({
          role: "assistant",
          stopReason: "stop",
        });
      } finally {
        session.dispose();
        server.close();
        await once(server, "close");
      }
    },
  );

  it("retries without the declaration when the gateway refuses web search", async () => {
    const completionTools: unknown[] = [];
    const completionMessages: string[] = [];
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      if (request.method === "GET" && request.url === "/api/v1/tools") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            data: [{ id: "otari_web_search", available: true }],
          }),
        );
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        const payload = await body(request);
        completionTools.push(payload.tools);
        completionMessages.push(JSON.stringify(payload.messages));
        if (completionTools.length === 1) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              detail: "web search is not enabled for this workspace",
            }),
          );
          return;
        }
        sse(response, [
          toolChunk({ role: "assistant", content: "done" }),
          toolChunk({}, "stop"),
        ]);
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-search-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [createOtariExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      const model = session.modelRuntime.getModel("otari", "test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected Otari model");
      await session.setModel(model);
      await session.prompt("Reply with done.");

      // The refusal never reaches the model: the same prompt is retried once
      // without the declaration and completes.
      expect(completionTools.length).toBe(2);
      expect(completionTools[0]).toEqual(
        expect.arrayContaining([{ type: "otari_web_search" }]),
      );
      expect(JSON.stringify(completionTools[1])).not.toContain(
        "otari_web_search",
      );
      // The catalog confirmed search, so the run's prompt recommends it, but
      // the retry no longer declares it and must not tell the model to use it.
      expect(completionMessages[0]).toContain("web_search before curl");
      expect(completionMessages[1]).not.toContain("web_search before curl");
      expect(session.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it("keeps web search when a gateway without a tools catalog refuses only web fetch", async () => {
    const completionTools: unknown[] = [];
    const server = createServer(async (request, response) => {
      if (request.method === "GET" && request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "test-model" }] }));
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        const tools = (await body(request)).tools;
        completionTools.push(tools);
        if (JSON.stringify(tools).includes("otari_web_fetch")) {
          response.writeHead(403, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              detail: "web fetch is not authorized for this workspace",
            }),
          );
          return;
        }
        sse(response, [
          toolChunk({ role: "assistant", content: "done" }),
          toolChunk({}, "stop"),
        ]);
        return;
      }
      // Like a hybrid gateway, this one serves no GET /tools.
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "tk_integration");
    vi.stubEnv("OTARI_BASE_URL", `http://127.0.0.1:${address.port}/api/v1`);
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-fetch-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [createOtariExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    try {
      await session.modelRuntime.refresh({ allowNetwork: true });
      const model = session.modelRuntime.getModel("otari", "test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected Otari model");
      await session.setModel(model);
      await session.prompt("Reply with done.");
      await session.prompt("Reply with done again.");

      // The first prompt is retried once without fetch; the second never
      // declares it, and search stays declared throughout.
      expect(completionTools.length).toBe(3);
      expect(JSON.stringify(completionTools[0])).toContain("otari_web_fetch");
      for (const tools of completionTools.slice(1)) {
        expect(JSON.stringify(tools)).not.toContain("otari_web_fetch");
        expect(tools).toEqual(
          expect.arrayContaining([{ type: "otari_web_search" }]),
        );
      }
      expect(session.state.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });
    } finally {
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });

  it("stores an API key through login without adding it to model context", async () => {
    let discoveryCount = 0;
    let completionCount = 0;
    const server = createServer(async (request, response) => {
      expect(request.headers.authorization).toBe("Bearer tk_login_integration");
      if (request.method === "GET" && request.url === "/api/v1/models") {
        discoveryCount += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "mzai:test-model" }] }));
        return;
      }
      if (
        request.method === "POST" &&
        request.url === "/api/v1/chat/completions"
      ) {
        completionCount += 1;
        sse(response, [
          toolChunk({ role: "assistant", content: "done" }),
          toolChunk({}, "stop"),
        ]);
        return;
      }
      response.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP server");

    vi.stubEnv("OTARI_API_KEY", "");
    // The gateway comes from the login, not the environment.
    vi.stubEnv("OTARI_BASE_URL", "");
    const agentDir = await mkdtemp(join(tmpdir(), "pi-otari-login-"));
    const cwd = await mkdtemp(join(tmpdir(), "pi-otari-cwd-"));
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      extensionFactories: [createOtariExtension()],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    let resumedSession:
      | Awaited<ReturnType<typeof createAgentSession>>["session"]
      | undefined;

    try {
      const gatewayUrl = `http://127.0.0.1:${address.port}`;
      await session.modelRuntime.login("otari", "api_key", {
        prompt: async (prompt) =>
          prompt.type === "select"
            ? "custom"
            : prompt.type === "text"
              ? gatewayUrl
              : "tk_login_integration",
        notify: () => {},
      });
      // Since Pi 0.86 login only stores the credential; the /login command
      // then refreshes the provider's catalog as a separate step.
      await session.modelRuntime.refresh({
        providers: ["otari"],
        allowNetwork: true,
      });
      expect(discoveryCount).toBeGreaterThan(0);
      expect(JSON.stringify(session.state.messages)).not.toContain(
        "tk_login_integration",
      );

      const model = session.modelRuntime.getModel("otari", "mzai:test-model");
      expect(model).toBeDefined();
      if (!model) throw new Error("Expected Otari model after login");
      await session.setModel(model);
      await session.prompt("Reply with done.");

      expect(completionCount).toBe(1);
      expect(JSON.stringify(session.state.messages)).not.toContain(
        "tk_login_integration",
      );

      const resumedLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        extensionFactories: [createOtariExtension()],
      });
      await resumedLoader.reload();
      resumedSession = (
        await createAgentSession({
          cwd,
          agentDir,
          resourceLoader: resumedLoader,
          sessionManager: SessionManager.inMemory(cwd),
        })
      ).session;
      await resumedSession.modelRuntime.refresh({ allowNetwork: false });
      expect(await resumedSession.modelRuntime.getAuth("otari")).toMatchObject({
        auth: {
          apiKey: "tk_login_integration",
          baseUrl: `${gatewayUrl}/api/v1`,
        },
        source: "stored credential",
      });
      const resumedModel = resumedSession.modelRuntime.getModel(
        "otari",
        "mzai:test-model",
      );
      expect(resumedModel).toBeDefined();
      if (!resumedModel) throw new Error("Expected persisted Otari model");
      await resumedSession.setModel(resumedModel);
      await resumedSession.prompt("Reply with done again.");
      expect(completionCount).toBe(2);

      await resumedSession.modelRuntime.logout("otari");
      expect(
        await resumedSession.modelRuntime.getAuth("otari"),
      ).toBeUndefined();
    } finally {
      resumedSession?.dispose();
      session.dispose();
      server.close();
      await once(server, "close");
    }
  });
});
