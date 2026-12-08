import { Router } from "express";
import type { Request, Response } from "express";
import { resolveResponse } from "../utils/pendingResponse";
import { createProvider } from "../ai/providers";
import { Harness } from "../ai/harness/harness";
import { toolsDefinition } from "../ai/tools/toolDefinition";
import { mainAgentTools } from "../ai/tools/toolImplementation";
import { IGNORE } from "../ai/tools/fileTools";
import { MAIN_AGENT_SYSTEM_PROMPT } from "../ai/prompt/mainAgentPrompt";
import { getSandbox, createSandbox } from "../utils/e2b";
import { createProject, saveMessage } from "../utils/db";
import { prisma } from "../utils/prisma";
import { authMiddleware } from "../middleware/auth.middleware";
import { getProjectName } from "../utils/namingAgent";
import { getHarness, setHarness } from "../utils/harnessRegistry";

const router = Router();

const emitTo = (res: Response) => (event: string) => {
  if (typeof event === "string" && event.startsWith("data:")) {
    res.write(event);
  } else {
    res.write(`data: ${event}\n\n`);
  }
};

const finishStream = (res: Response) => {
  if (!res.writableEnded) {
    res.end();
  }
};

const writeStreamError = (res: Response, message: string) => {
  try {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify({ error: true, message })}\n\n`);
  } catch (err) {
    console.error("[Route] Failed to write stream error:", err);
  }
};

const getOwnedProject = (projectId: string, userId: string) =>
  prisma.project.findFirst({ where: { id: projectId, userId } });

router.post("/create", authMiddleware, async (req: Request, res: Response) => {
  console.log("****Request Recieved****");
  const body = req.body;
  if (!body.prompt) {
    return res.status(400).send("prompt is required");
  }

  const projectId = body.projectId;

  // Project ids are client-generated, so guard against a duplicate create
  // (e.g. two tabs racing) before spinning up a sandbox.
  const existingProject = await prisma.project.findUnique({
    where: { id: projectId },
  });
  if (existingProject) {
    return res.status(409).json({
      success: false,
      message: "A project with this id already exists",
    });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  const userId = req.userId!;

  try {
    console.log("Calling sandbox first time");
    const sandboxInstance = await createSandbox();
    const sandboxId = sandboxInstance.sandboxId;

    const projectName = await getProjectName(body.prompt, body.provider);

    try {
      await createProject(
        projectId,
        projectName,
        userId,
        sandboxId
      );
    } catch (error) {
      // Last-resort guard for a race between the check above and the insert.
      if ((error as { code?: string })?.code === "P2002") {
        writeStreamError(res, "A project with this id already exists");
        return;
      }
      throw error;
    }

    await saveMessage(projectId, "USER", body.prompt);
    console.log("Saved message Successfully");

    const provider = createProvider(body.provider);

    const harness = new Harness(
      provider,
      toolsDefinition,
      mainAgentTools,
      MAIN_AGENT_SYSTEM_PROMPT,
      { sandboxId, provider: body.provider, userId }
    );

    setHarness(projectId, harness);

    console.log("Sending to harness");

    const response = await harness.sendMessage(body.prompt, emitTo(res));
    if (response) {
      await saveMessage(projectId, "ASSISTANT", response);
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Agent execution failed";
    console.error(`[Route] POST /create | agent error:`, error);
    writeStreamError(res, message);
  } finally {
    console.log(`[Route] POST /create | complete`);
    finishStream(res);
  }
});

router.post("/update", authMiddleware, async (req: Request, res: Response) => {
  const body = req.body;
  const projectId = body.projectId;
  if (!projectId || !body.prompt) {
    return res.status(400).send("projectId and prompt are required");
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  try {
    const project = await getOwnedProject(projectId, req.userId!);
    if (!project) {
      return res.status(404).send("Project not found in database");
    }

    const sandboxId = project.sandboxId;
    let harness = getHarness(projectId);

    if (!harness) {
      const provider = createProvider(body.provider);

      harness = new Harness(
        provider,
        toolsDefinition,
        mainAgentTools,
        MAIN_AGENT_SYSTEM_PROMPT,
        {
          sandboxId,
          provider: body.provider,
          userId: req.userId!,
        }
      );
      setHarness(projectId, harness);
    }

    await saveMessage(projectId, "USER", body.prompt);

    const response = await harness.sendMessage(body.prompt, emitTo(res));

    if (response) {
      await saveMessage(projectId, "ASSISTANT", response);
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Agent execution failed";
    console.error(`[Route] POST /update | agent error:`, error);
    writeStreamError(res, message);
  } finally {
    console.log(`[Route] POST /update | complete`);
    finishStream(res);
  }
});

router.post("/answer", authMiddleware, async (req: Request, res: Response) => {
  const { correlationId, answer } = req.body;
  if (typeof correlationId !== "string" || typeof answer !== "string" || !answer.trim()) {
    return res.status(400).json({
      success: false,
      message: "correlationId and answer are required"
    });
  }

  const result = resolveResponse(correlationId, answer, req.userId!);
  if (result === "forbidden") {
    return res.status(403).json({
      success: false,
      message: "You cannot answer this question"
    });
  }
  if (result === "not_found") {
    return res.status(404).json({
      success: false,
      message: "Question not found or already answered (it may have timed out)"
    });
  }
  return res.status(200).json({
    success: true,
    message: "Answer recieved successfully"
  });
});

router.get("/sandbox-url", authMiddleware, async (req: Request, res: Response) => {
  try {
    const projectId = req.query.projectId as string;
    if (!projectId) {
      return res.status(400).json({ success: false, message: "projectId is required" });
    }
    const project = await getOwnedProject(projectId, req.userId!);
    if (!project) {
      return res.status(404).json({ success: false, message: "Project not found" });
    }
    const sandbox = await getSandbox(project.sandboxId);
    const url = sandbox.getHost(3000);
    return res.status(200).json({
      success: true,
      url: `https://${url}`
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message ?? "Failed to get sandbox URL"
    });
  }
});


router.get("/get_all_files", authMiddleware, async (req: Request, res: Response) => {
  try {
    const projectId = req.query.projectId as string;
    if (!projectId) {
      return res.status(400).json({ success: false, message: "projectId query param is required" });
    }
    const project = await getOwnedProject(projectId, req.userId!);
    if (!project) {
      return res.status(404).json({ success: false, message: "Project not found in database" });
    }
    const sandbox = await getSandbox(project.sandboxId);
    let all = await sandbox.files.list("/home/user/next-app", { depth: 99 });
    const filtered_files = all.filter(f => {
      return !f.path.replace('/home/user/next-app', '').split('/').some(p => IGNORE.includes(p));
    })
    return res.status(200).json({
      success: true,
      data: filtered_files
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message ?? "Unable to get the files."
    })
  }
});

router.get("/get_file", authMiddleware, async (req: Request, res: Response) => {
  try {
    const path = req.query.path as string;
    const projectId = req.query.projectId as string;
    if (!path || !projectId) {
      return res.status(400).json({
        success: false,
        message: "path and projectId query params are required"
      });
    }
    const project = await getOwnedProject(projectId, req.userId!);
    if (!project) {
      return res.status(404).json({ success: false, message: "Project not found in database" });
    }
    const sandbox = await getSandbox(project.sandboxId);
    const file_response = await sandbox.files.read(path);
    return res.status(200).json({
      success: true,
      data: file_response
    })
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error.message ?? "Internal Server Error"
    })
  }
})

export default router;
