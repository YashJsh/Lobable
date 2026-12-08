import { Harness } from "../harness/harness";
import type { ToolImplementation, ToolOptions } from "../harness/harness.types";
import { SUB_AGENT_SYSTEM_PROMPT } from "../prompt/subAgentPrompt";
import { createProvider } from "../providers";
import { readCommand, subAgentToolsImplementation } from "./subAgentToolImplementation";
import { subAgentToolDefinition } from "./toolDefinition";
import { TODO_AGENT_SYSTEM_PROMPT } from "../prompt/todoAgentSystemPrompt";
import { waitForResponse } from "../../utils/pendingResponse";
import { getFiles } from "./fileTools";


const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const spwaningSubAgent = async (args: unknown, options?: ToolOptions) => {
  console.log(`[Spawning Sub Agent] : args are : `, args);
  try {
    const { task, description } = args as {
      task: string,
      description: string,
    }
    const provider = createProvider(options?.provider);
    const harness = new Harness(
      provider,
      subAgentToolDefinition,
      subAgentToolsImplementation,
      SUB_AGENT_SYSTEM_PROMPT.concat(`\nWORKSPACE_ROOT = ${options?.workspaceRoot || "/home/user/next-app"}`),
      {
        sandboxId: options?.sandboxId,
        provider: options?.provider,
        userId: options?.userId,
      }
    );
    const result = await harness.sendMessage(`\n${task}\n${description}`, options?.emit);
    return result || "";
  } catch (error) {
    // Report the real failure to the main agent so it can react to it.
    return `Sub-agent failed: ${errorMessage(error)}`;
  }
};

const create_task = async (args: unknown, options?: ToolOptions) => {
  try {
    const provider = createProvider(options?.provider);
    const { prompt } = args as {
      prompt: string
    }
    const result = await provider.chat(
      [{
        role: "system",
        content: TODO_AGENT_SYSTEM_PROMPT
      }, {
        role: "user",
        content: prompt
      }],
      [],
    );

    return result?.content || "NO TODO CREATED";
  }
  catch (error) {
    return `NO TODO CREATED: ${errorMessage(error)}`;
  }
}

const askQuestions = async (args: unknown, options?: ToolOptions) => {
  try {
    const { question, suggestions: questionOptions } = args as {
      question: string;
      suggestions: string[];
    }
    console.log("[askQuestions] question:", question, "options:", questionOptions);
    if (!options?.userId) {
      throw new Error("ask_questions requires an owning user");
    }
    const correlationId = crypto.randomUUID();
    if (options?.emit) {
      options.emit(
        `data: ${JSON.stringify({
          correlationId,
          question,
          suggestions: questionOptions,
        })}\n\n`,
      )
    }
    const response = await waitForResponse(correlationId, options.userId);
    console.log("Recieved response is : ", response);
    return response;
  } catch (error) {
    return `Failed to ask the user: ${errorMessage(error)}`;
  }
};

const mainAgentTools: ToolImplementation[] = [
  {
    name: "sub_agent",
    implementation: spwaningSubAgent,
  },
  {
    name: "create_task",
    implementation: create_task
  },
  {
    name: "ask_questions",
    implementation: askQuestions
  },
  {
    name: "get_files",
    implementation: getFiles
  },
  {
    name: "read_file",
    implementation: readCommand
  }
];
export {
  mainAgentTools,
};
