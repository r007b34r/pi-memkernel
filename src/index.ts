// Pi extension entry: wraps the upstream MemKernel `memkernel serve` service. All memory work
// (store, trust ring, eviction, Qwen3 embedding/rerank, fact extraction) runs in upstream code.

import type { ChildProcess } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MemKernelClient, ensureService, projectId, serviceConfigFromEnv, type RecallItem, type RecallResponse } from "./service";

const MAX_TOOL_TEXT = 4000;

interface ToolDetails {
  error: string;
  items?: RecallItem[];
  profile?: string[];
  failing?: boolean;
  pending?: number;
}

export function formatRecall(res: RecallResponse): string {
  if (res.items.length === 0) return "";
  const lines = res.items.map((it) => `- [${it.src}] ${it.text}`);
  return `<memkernel>\n${lines.join("\n")}\n</memkernel>`;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n").trim().slice(0, MAX_TOOL_TEXT);
}

export default function piMemKernel(pi: ExtensionAPI): void {
  const config = serviceConfigFromEnv();
  let client: MemKernelClient | null = null;
  let project = projectId(process.cwd());
  let lastUser = "";
  let lastError = "";
  let startedChild: ChildProcess | null = null;

  const connect = async (cwd: string): Promise<void> => {
    project = projectId(cwd);
    try {
      const handle = await ensureService(config);
      startedChild = handle.startedChild;
      client = await MemKernelClient.connect(config);
      lastError = "";
    } catch (err) {
      client = null;
      lastError = err instanceof Error ? err.message : String(err);
    }
  };

  const statusText = async (): Promise<string> => {
    if (!client) return `memkernel unavailable: ${lastError || "not connected"}`;
    try {
      const state = await client.state(project);
      const keys = Object.entries(state)
        .filter(([k]) => ["items", "pressure", "capacity_kb", "turns", "pending", "write_errors"].includes(k))
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
      return [`memkernel upstream service: ${config.url}`, `project ${project}`, keys.join(" ") || JSON.stringify(state)].join(
        "\n",
      );
    } catch (err) {
      return `memkernel error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    await connect(ctx.cwd);
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user" || typeof event.prompt !== "string") return undefined;
    const prompt = event.prompt.trim();
    if (!prompt) return undefined;
    lastUser = prompt;
    if (!client) return undefined;
    try {
      const res = await client.recall(project, prompt);
      const injected = formatRecall(res);
      return injected ? { message: { customType: "memkernel", content: injected, display: false } } : undefined;
    } catch {
      return undefined;
    }
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName.startsWith("memkernel_") || event.isError || !client) return undefined;
    const text = contentText(event.content);
    if (!text) return undefined;
    try {
      await client.ingestReport(project, event.toolName, text);
    } catch {
      // Tool output is best-effort; never fail the tool call over memory availability.
    }
    return undefined;
  });

  pi.on("agent_end", async (event) => {
    if (!client) return;
    const assistant = event.messages
      .map((m) => (m && typeof m === "object" && m.role === "assistant" ? contentText(m.content) : ""))
      .filter(Boolean)
      .join("\n");
    if (!lastUser && !assistant) return;
    try {
      if (lastUser) {
        await client.ingestTurn(project, lastUser, assistant);
      } else if (assistant) {
        await client.ingestReport(project, "assistant", assistant);
      }
    } catch {
      // Ingestion is background work in upstream; a failed enqueue must not fail the turn.
    }
    lastUser = "";
  });

  pi.on("session_shutdown", async () => {
    if (startedChild && "kill" in startedChild) startedChild.kill("SIGTERM");
    startedChild = null;
  });

  pi.registerTool({
    name: "memkernel_recall",
    label: "MemKernel Recall",
    description: "Recall project memory through the upstream MemKernel service.",
    promptSnippet: "Recall project memory from MemKernel",
    promptGuidelines: [
      "Use memkernel_recall when a question depends on facts or decisions from earlier sessions.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "What to search memory for" }),
      max_items: Type.Optional(Type.Number({ description: "Maximum items to return, 1-100", minimum: 1, maximum: 100 })),
    }),
    async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: ToolDetails }> {
      if (!client) {
        return { content: [{ type: "text", text: `memkernel unavailable: ${lastError}` }], details: { error: lastError } };
      }
      const res = await client.recall(project, params.query, params.max_items ?? 8);
      const text = res.items.length === 0 ? "No memory matched." : res.items.map((it) => `[${it.src}] ${it.text}`).join("\n");
      return { content: [{ type: "text", text }], details: { error: "", items: res.items, profile: res.profile, failing: res.failing } };
    },
  });

  pi.registerTool({
    name: "memkernel_remember",
    label: "MemKernel Remember",
    description: "Record a user-asserted fact or preference in project memory (trust U via the upstream service).",
    promptSnippet: "Store a durable user fact or rule in project memory",
    promptGuidelines: [
      "Use memkernel_remember when the user states a durable preference, constraint or project fact that must survive compaction.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "The fact or rule to remember" }),
    }),
    async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: ToolDetails }> {
      if (!client) {
        return { content: [{ type: "text", text: `memkernel unavailable: ${lastError}` }], details: { error: lastError } };
      }
      const res = await client.ingestTurn(project, params.text, "用户要求记住这条事实。");
      return {
        content: [{ type: "text", text: `Queued for extraction (pending=${res.pending}).` }],
        details: { error: "", pending: res.pending },
      };
    },
  });

  pi.registerTool({
    name: "memkernel_report",
    label: "MemKernel Report",
    description: "Record tool or subagent output as untrusted evidence (trust T) through the upstream service.",
    promptSnippet: "Record tool or subagent findings as untrusted memory evidence",
    promptGuidelines: [
      "Use memkernel_report to keep a tool result or subagent finding for later without giving it user-level trust.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "The finding to record" }),
      task: Type.Optional(Type.String({ description: "What task produced it" })),
    }),
    async execute(_toolCallId, params): Promise<{ content: Array<{ type: "text"; text: string }>; details: ToolDetails }> {
      if (!client) {
        return { content: [{ type: "text", text: `memkernel unavailable: ${lastError}` }], details: { error: lastError } };
      }
      const res = await client.ingestReport(project, params.task ?? "agent-report", params.text);
      return {
        content: [{ type: "text", text: `Queued as trusted-lower evidence (pending=${res.pending}).` }],
        details: { error: "", pending: res.pending },
      };
    },
  });

  pi.registerTool({
    name: "memkernel_status",
    label: "MemKernel Status",
    description: "Show the upstream MemKernel service state for this project.",
    promptSnippet: "Inspect MemKernel memory state and service health",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: await statusText() }], details: { url: config.url, project } };
    },
  });

  pi.registerCommand("memkernel", {
    description: "Show MemKernel upstream service status for this project",
    handler: async (_args, ctx) => {
      ctx.ui.notify(await statusText(), "info");
    },
  });
}
