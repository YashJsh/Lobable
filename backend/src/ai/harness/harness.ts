import type {
  AgentContext,
  Message,
  ModelProvider,
  ToolDefiniton,
  ToolImplementation,
} from "./harness.types";
import { returnedAssistantMessage, userMessage } from "../utils";

const WORKSPACE_ROOT = "/home/user/next-app";
const DEFAULT_MAX_TURNS = 50;

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

class Harness {
  private provider: ModelProvider;
  private transcript: Message[];
  private toolDefinition: ToolDefiniton[];
  private toolImplementation: ToolImplementation[];
  private context: AgentContext;
  private maxTurns: number;

  constructor(
    provider: ModelProvider,
    toolDefinition: ToolDefiniton[],
    toolImplementation: ToolImplementation[],
    prompt: string,
    context: AgentContext = {},
    maxTurns: number = DEFAULT_MAX_TURNS
  ) {
    this.provider = provider;
    this.toolDefinition = toolDefinition;
    this.transcript = [
      {
        role: "system",
        content: prompt,
      },
    ];
    this.toolImplementation = toolImplementation;
    this.context = context;
    this.maxTurns = maxTurns;
  }

  public async sendMessage(input: string, onEvent?: (event: string) => void) {
    this.transcript.push(userMessage(input));

    for (let turn = 1; turn <= this.maxTurns; turn++) {
      console.log(`[Harness] --- Turn ${turn} ---`);

      const result = await this.provider.chat(
        this.transcript,
        this.toolDefinition,
      );
      if (!result) {
        throw new Error("No response from the model provider");
      }

      if (onEvent) {
        onEvent(JSON.stringify(result));
      }

      this.transcript.push(returnedAssistantMessage(result.content, result.tool_call));

      const toolCalls = result.tool_call ?? [];

      // Any finish without tool calls ends the turn. Besides "stop", this
      // covers "length" and "content_filter", which previously fell through
      // and re-queried the model with an unchanged transcript forever.
      if (result.finishReason !== "tool_calls" || toolCalls.length === 0) {
        if (result.finishReason !== "stop") {
          console.warn(`[Harness] Turn ended with finishReason="${result.finishReason}"`);
        }
        await this.compactTranscript();
        return result.content || "";
      }

      console.log(`[Harness] Executing ${toolCalls.length} tool call(s) in parallel...`);
      const toolResults = await Promise.all(
        toolCalls.map(async (tool) => {
          const respond = (content: string) => ({
            role: "tool" as const,
            content,
            tool_call_id: tool.id,
          });

          const match = this.toolImplementation.find(
            (t) => t?.name === tool.function.name,
          );
          if (!match?.implementation) {
            return respond(`No such tool exists: ${tool.function.name}`);
          }

          let args: unknown;
          try {
            args = JSON.parse(tool.function.arguments || "{}");
          } catch (error) {
            return respond(
              `Invalid JSON arguments for ${tool.function.name}: ${errorMessage(error)}`,
            );
          }

          console.log("[Harness] Executing tool:", tool.function.name);
          try {
            const toolOutput = await match.implementation(args, {
              ...this.context,
              emit: onEvent,
              workspaceRoot: WORKSPACE_ROOT,
            });
            return respond(JSON.stringify(toolOutput));
          } catch (error) {
            return respond(
              `Tool ${tool.function.name} failed: ${errorMessage(error)}`,
            );
          }
        }),
      );

      this.transcript.push(...toolResults);
    }

    // Leave the transcript valid (it ends on tool results) so a later message
    // can continue from here.
    throw new Error(
      `Agent stopped after reaching the limit of ${this.maxTurns} turns`,
    );
  }


  private async compactTranscript() {
    if (this.transcript.length <= 100) return;

    // Keep the first messages (system prompt + initial context) and the most
    // recent messages, summarizing everything in between.
    const keepFirstCount = Math.min(10, this.transcript.length);
    const keepLastCount = 20;

    const savedMessages: Message[] = this.transcript.slice(0, keepFirstCount);
    const middleMessages = this.transcript.slice(keepFirstCount, -keepLastCount);
    const trailingMessages = this.transcript.slice(-keepLastCount);

    console.log(`[Harness] Compacting ${middleMessages.length} intermediate messages...`);

    let summary: string | null = null;
    try {
      summary = await this.summarize(middleMessages);
    } catch (error) {
      // Compaction must never break the turn; fall back to truncation below.
      console.error("[Harness] Compaction failed, truncating history instead:", error);
    }

    savedMessages.push({
      role: "system",
      content: summary
        ? `[System Update: The preceding conversation history has been compacted. Summary of progress and choices made during those steps:\n${summary}]`
        : "[System Update: Older conversation history was dropped to stay within context limits. Re-inspect the workspace before relying on prior details.]",
    });

    // Append the active trailing messages back
    savedMessages.push(...trailingMessages);

    // Replace the transcript with the compacted version
    this.transcript = savedMessages;
    console.log(`[Harness] Compacted transcript down to ${this.transcript.length} messages.`);
  }

  private async summarize(messages: Message[]): Promise<string | null> {
    // Serialize messages cleanly so the LLM doesn't just receive '[object Object]'
    const formattedHistory = messages
      .map((m) => {
        let text = `${m.role.toUpperCase()}: `;
        if (m.content) {
          text += m.content;
        } else if (m.role === "assistant" && m.tool_calls) {
          text += `Requested tools: ${JSON.stringify(m.tool_calls)}`;
        }
        return text;
      })
      .join("\n---\n");

    // Reuse the harness's own provider so compaction works regardless of which
    // provider is configured (previously this hardcoded OpenAI).
    const result = await this.provider.chat(
      [
        {
          role: "system",
          content:
            "You are a compaction agent. Your job is to take the messages given below and write a highly concise summary of what was accomplished, what files were created or modified, and any architectural decisions made. Keep the summary under 300 words.",
        },
        {
          role: "user",
          content: formattedHistory,
        },
      ],
      [],
    );

    return result?.content ?? null;
  }

}


export { Harness };


