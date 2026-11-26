import * as http from "node:http";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import {
  zodArgsToJsonSchema,
  type LLMAdapter,
  type LLMMessage,
  type LLMToolDeclaration,
} from "./llm/adapter.ts";
import { GeminiAdapter } from "./llm/gemini.ts";
import * as contratosTools from "./tools/contratos.ts";
import type { ToolContext } from "./tools/contratos.ts";

interface RegisteredTool {
  name: string;
  description: string;
  argsSchema: z.ZodObject<Record<string, z.ZodType>>;
  declaration: LLMToolDeclaration;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

export interface ToolCallTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  result: unknown;
}

interface PendingReviewItem {
  mensaje_id: string;
  campos: string[];
}

interface ChatHistoryEntry {
  role: "user" | "assistant";
  content: string;
  ts: string;
  toolCalls?: ToolCallTrace[];
  needsConfirmation?: boolean;
  pendingReviews?: PendingReviewItem[];
}

interface SessionState {
  sessionId: string;
  llmMessages: LLMMessage[];
  chatHistory: ChatHistoryEntry[];
  pendingReviews: PendingReviewItem[];
  totalTokens: number;
  createdAt: string;
  updatedAt: string;
}

const ROOT_DIR = process.cwd();
const PORT = Number(process.env.PORT ?? 3000) || 3000;
const MAX_ITERATIONS = Math.max(1, Number(process.env.MAX_ITERATIONS ?? 25) || 25);
const MAX_SESSION_TOKENS = Math.max(
  1000,
  Number(process.env.MAX_SESSION_TOKENS ?? 200000) || 200000,
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function buildToolRegistry(): Map<string, RegisteredTool> {
  const registry = new Map<string, RegisteredTool>();
  const exportsObj = contratosTools as Record<string, unknown>;

  for (const [exportName, value] of Object.entries(exportsObj)) {
    if (
      typeof value === "object" &&
      value !== null &&
      "description" in value &&
      "args" in value &&
      "execute" in value &&
      typeof (value as { execute: unknown }).execute === "function"
    ) {
      const toolDef = value as {
        description: string;
        args: Record<string, z.ZodType>;
        execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
      };
      const fullName = `contratos_${exportName}`;
      registry.set(fullName, {
        name: fullName,
        description: toolDef.description,
        argsSchema: z.object(toolDef.args),
        declaration: {
          name: fullName,
          description: toolDef.description,
          parameters: zodArgsToJsonSchema(toolDef.args),
        },
        execute: toolDef.execute,
      });
    }
  }
  return registry;
}

const TOOL_REGISTRY = buildToolRegistry();
const TOOL_DECLARATIONS: LLMToolDeclaration[] = Array.from(TOOL_REGISTRY.values()).map(
  (t) => t.declaration,
);

function stripYamlFrontmatter(markdown: string): string {
  return markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, "");
}

async function readSharedMarkdown(primaryRel: string, fallbackRel: string): Promise<string> {
  try {
    const raw = await fs.readFile(path.join(ROOT_DIR, primaryRel), "utf-8");
    return stripYamlFrontmatter(raw).trim();
  } catch {
    const raw = await fs.readFile(path.join(ROOT_DIR, fallbackRel), "utf-8");
    return stripYamlFrontmatter(raw).trim();
  }
}

async function loadSystemPrompt(): Promise<string> {
  const [promptMd, knowledgeMd] = await Promise.all([
    readSharedMarkdown(path.join("modulo", "agent.md"), path.join("agent", "prompt.md")),
    readSharedMarkdown(
      path.join("modulo", "skill", "registro-contratos", "SKILL.md"),
      path.join("src", "knowledge", "registro-contratos.md"),
    ),
  ]);
  return `${promptMd}\n\n---\n\n${knowledgeMd}`;
}

function sanitizeSessionId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned.slice(0, 64) || "default";
}

function sessionFilePath(sessionId: string): string {
  return path.join(ROOT_DIR, "out", "sessions", `${sanitizeSessionId(sessionId)}.json`);
}

async function loadSession(sessionId: string): Promise<SessionState> {
  const safeId = sanitizeSessionId(sessionId);
  const filePath = sessionFilePath(safeId);
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw) as SessionState;
  } catch {
    const now = new Date().toISOString();
    return {
      sessionId: safeId,
      llmMessages: [],
      chatHistory: [],
      pendingReviews: [],
      totalTokens: 0,
      createdAt: now,
      updatedAt: now,
    };
  }
}

async function saveSession(session: SessionState): Promise<void> {
  session.updatedAt = new Date().toISOString();
  const dir = path.join(ROOT_DIR, "out", "sessions");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    sessionFilePath(session.sessionId),
    JSON.stringify(session, null, 2) + "\n",
    "utf-8",
  );
}

function summarizeToolOutput(name: string, parsed: Record<string, unknown>): string {
  if (parsed.ok === false) {
    return `Error: ${String(parsed.error ?? "fallo desconocido")}`;
  }
  const data = (parsed.data ?? {}) as Record<string, unknown>;
  if (name === "contratos_leer_buzon") {
    return `${String(data.total_pendientes ?? 0)} mensaje(s) pendiente(s)`;
  }
  if (name === "contratos_extraer") {
    return `Extraído ${String(data.id_contrato ?? "sin-id")} · ${String(data.cliente ?? "sin-cliente")}`;
  }
  if (name === "contratos_validar") {
    const rev = Array.isArray(data.requiere_revision) ? data.requiere_revision : [];
    const revText = rev.length > 0 ? ` · revisión: ${rev.join(", ")}` : "";
    return `Clasificación: ${String(data.clasificacion ?? "?")}${revText}`;
  }
  if (name === "contratos_registrar") {
    return `${String(data.accion ?? "registrado")} ${String(data.id_contrato ?? "")} -> ${String(data.ruta_archivo ?? "")}`;
  }
  if (name === "contratos_alertas") {
    const vencen = Array.isArray(data.vencen) ? data.vencen.length : 0;
    const pol = Array.isArray(data.polizas_pendientes) ? data.polizas_pendientes.length : 0;
    return `Alertas: ${vencen} vencen <=60d, ${pol} pólizas pendientes`;
  }
  return "Ejecutado correctamente";
}

function extractMessageId(args: Record<string, unknown>): string | null {
  return typeof args.mensaje_id === "string" ? args.mensaje_id : null;
}

async function runAgentTurn(
  adapter: LLMAdapter,
  session: SessionState,
  userMessage: string,
): Promise<{
  reply: string;
  toolCalls: ToolCallTrace[];
  needsConfirmation: boolean;
  pendingReviews: PendingReviewItem[];
  iterations: number;
  totalTokens: number;
  limitReached: boolean;
}> {
  const systemPrompt = await loadSystemPrompt();
  // Messages pending from previous turns may be confirmed by the user in this turn
  const previouslyPendingIds = session.pendingReviews.map((p) => p.mensaje_id);
  const turnPendingMap = new Map<string, string[]>(
    session.pendingReviews.map((p) => [p.mensaje_id, p.campos]),
  );

  session.llmMessages.push({ role: "user", content: userMessage });
  session.chatHistory.push({
    role: "user",
    content: userMessage,
    ts: new Date().toISOString(),
  });

  const turnToolTraces: ToolCallTrace[] = [];
  let iterations = 0;
  let finalReply = "";
  let limitReached = false;

  while (iterations < MAX_ITERATIONS) {
    if (session.totalTokens >= MAX_SESSION_TOKENS) {
      limitReached = true;
      finalReply =
        `Se alcanzó el tope de tokens configurado para la sesión (${session.totalTokens}/${MAX_SESSION_TOKENS}). ` +
        `Reinicia o inicia una nueva sesión para continuar.`;
      break;
    }

    iterations++;
    const response = await adapter.enviar(session.llmMessages, TOOL_DECLARATIONS, systemPrompt);
    session.totalTokens += response.usage.totalTokens;

    session.llmMessages.push({
      role: "assistant",
      content: response.content,
      ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
      providerMeta: response.providerMeta,
    });

    if (response.toolCalls.length === 0) {
      finalReply = response.content || "Proceso completado.";
      break;
    }

    const toolResults: Array<{ id: string; name: string; result: unknown }> = [];

    for (const call of response.toolCalls) {
      const registered = TOOL_REGISTRY.get(call.name);
      let parsedOutput: Record<string, unknown>;

      if (!registered) {
        parsedOutput = { ok: false, error: `Herramienta desconocida: ${call.name}` };
      } else {
        const validation = registered.argsSchema.safeParse(call.args);
        if (!validation.success) {
          parsedOutput = {
            ok: false,
            error: `Argumentos inválidos para ${call.name}: ${validation.error.issues
              .map((i) => `${i.path.join(".")}: ${i.message}`)
              .join("; ")}`,
          };
        } else {
          const ctx: ToolContext = {
            directory: ROOT_DIR,
            sessionId: session.sessionId,
            allowConfirmado: false,
            confirmedMessages: previouslyPendingIds,
          };
          const rawJson = await registered.execute(validation.data, ctx);
          try {
            parsedOutput = JSON.parse(rawJson) as Record<string, unknown>;
          } catch {
            parsedOutput = { ok: false, error: "La herramienta devolvió JSON malformado." };
          }
        }
      }

      const msgId = extractMessageId(call.args);
      if (call.name === "contratos_validar" && parsedOutput.ok === true && msgId) {
        const data = (parsedOutput.data ?? {}) as Record<string, unknown>;
        const rev = Array.isArray(data.requiere_revision)
          ? (data.requiere_revision as string[])
          : [];
        if (rev.length > 0) {
          turnPendingMap.set(msgId, rev);
        }
      } else if (call.name === "contratos_registrar" && parsedOutput.ok === true && msgId) {
        turnPendingMap.delete(msgId);
      }

      const summary = summarizeToolOutput(call.name, parsedOutput);
      turnToolTraces.push({
        name: call.name,
        args: call.args,
        ok: parsedOutput.ok !== false,
        summary,
        result: parsedOutput,
      });

      toolResults.push({
        id: call.id,
        name: call.name,
        result: parsedOutput,
      });
    }

    session.llmMessages.push({
      role: "tool",
      content: "",
      toolResults,
    });
  }

  if (!finalReply && iterations >= MAX_ITERATIONS) {
    limitReached = true;
    finalReply =
      `Se alcanzó el límite de ${MAX_ITERATIONS} iteraciones en este turno. ` +
      `Ejecuté ${turnToolTraces.length} llamada(s) a herramientas; revisa el detalle o pide continuar con lo pendiente.`;
  }

  const nextPendingReviews: PendingReviewItem[] = Array.from(turnPendingMap.entries()).map(
    ([mensaje_id, campos]) => ({ mensaje_id, campos }),
  );
  const needsConfirmation = nextPendingReviews.length > 0;
  session.pendingReviews = nextPendingReviews;

  session.chatHistory.push({
    role: "assistant",
    content: finalReply,
    ts: new Date().toISOString(),
    toolCalls: turnToolTraces,
    needsConfirmation,
    pendingReviews: nextPendingReviews,
  });

  await saveSession(session);

  return {
    reply: finalReply,
    toolCalls: turnToolTraces,
    needsConfirmation,
    pendingReviews: nextPendingReviews,
    iterations,
    totalTokens: session.totalTokens,
    limitReached,
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1_048_576) {
      throw new Error("Cuerpo de la solicitud demasiado grande.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

async function serveStatic(res: http.ServerResponse, urlPath: string): Promise<void> {
  const webRoot = path.join(ROOT_DIR, "web");
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const resolved = path.resolve(webRoot, rel);
  if (!resolved.startsWith(path.resolve(webRoot))) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  try {
    const content = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
    res.end(content);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

export function createAppServer(adapter: LLMAdapter = new GeminiAdapter()): http.Server {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          provider: adapter.providerName,
          model: adapter.modelName,
          configured: adapter.isConfigured(),
          maxIterations: MAX_ITERATIONS,
          maxSessionTokens: MAX_SESSION_TOKENS,
        });
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/api/sessions/")) {
        const rawId = decodeURIComponent(pathname.slice("/api/sessions/".length));
        const session = await loadSession(rawId);
        sendJson(res, 200, {
          ok: true,
          sessionId: session.sessionId,
          messages: session.chatHistory,
          pendingReviews: session.pendingReviews,
          totalTokens: session.totalTokens,
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/reset") {
        const body = await readJsonBody(req);
        const rawId = typeof body.sessionId === "string" ? body.sessionId : "default";
        const safeId = sanitizeSessionId(rawId);
        await fs.rm(path.join(ROOT_DIR, "out", "sharepoint"), { recursive: true, force: true });
        await fs.rm(path.join(ROOT_DIR, "out", "procesados.json"), { force: true });
        await fs.rm(path.join(ROOT_DIR, "out", "alertas.md"), { force: true });
        await fs.rm(sessionFilePath(safeId), { force: true });
        sendJson(res, 200, { ok: true, message: "Estado de out/ y sesión reiniciados." });
        return;
      }

      if (req.method === "POST" && pathname === "/api/chat") {
        const body = await readJsonBody(req);
        const sessionId =
          typeof body.sessionId === "string" && body.sessionId.trim()
            ? sanitizeSessionId(body.sessionId)
            : "default";
        const message = typeof body.message === "string" ? body.message.trim() : "";

        if (!message) {
          sendJson(res, 400, { ok: false, error: "El campo 'message' es obligatorio." });
          return;
        }

        const session = await loadSession(sessionId);
        try {
          const result = await runAgentTurn(adapter, session, message);
          sendJson(res, 200, { ok: true, sessionId: session.sessionId, ...result });
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : "Error inesperado en el agente.";
          session.chatHistory.push({
            role: "assistant",
            content: `No se pudo completar la consulta con el modelo: ${errorMsg}`,
            ts: new Date().toISOString(),
          });
          await saveSession(session);
          sendJson(res, 502, {
            ok: false,
            error: errorMsg,
            sessionId: session.sessionId,
            reply: `No se pudo completar la consulta con el modelo: ${errorMsg}`,
            toolCalls: [],
            needsConfirmation: session.pendingReviews.length > 0,
            pendingReviews: session.pendingReviews,
          });
        }
        return;
      }

      if (req.method === "GET") {
        await serveStatic(res, pathname);
        return;
      }

      sendJson(res, 405, { ok: false, error: "Método no permitido" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Error interno del servidor";
      sendJson(res, 500, { ok: false, error: msg });
    }
  });
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve("src", "server.ts");

if (isEntrypoint) {
  const server = createAppServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(
      `Servidor Registro de Contratos escuchando en http://localhost:${PORT} (modelo: ${
        process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite"
      })`,
    );
  });
}
