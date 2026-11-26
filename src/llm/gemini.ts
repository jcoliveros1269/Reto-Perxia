import type {
  LLMAdapter,
  LLMMessage,
  LLMResponse,
  LLMToolCall,
  LLMToolDeclaration,
} from "./adapter.ts";

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiApiResponse {
  candidates?: Array<{
    content?: {
      role?: string;
      parts?: GeminiPart[];
    };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

export interface GeminiConfig {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
}

export class GeminiAdapter implements LLMAdapter {
  readonly providerName = "gemini";
  readonly modelName: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(config: GeminiConfig = {}) {
    this.apiKey = (config.apiKey ?? process.env.GEMINI_API_KEY ?? "").trim();
    this.modelName = (config.model ?? process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite").trim();
    const rawTimeout = Number(config.timeoutMs ?? process.env.LLM_TIMEOUT_MS ?? 45000);
    this.timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 45000;
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async enviar(
    mensajes: readonly LLMMessage[],
    herramientas: readonly LLMToolDeclaration[],
    systemPrompt: string,
  ): Promise<LLMResponse> {
    if (!this.isConfigured()) {
      throw new Error(
        "GEMINI_API_KEY no está configurada en el backend. Agrega tu clave en .env y reinicia el servidor.",
      );
    }

    const contents: GeminiContent[] = mensajes.map((msg) => {
      if (msg.role === "user") {
        return { role: "user", parts: [{ text: msg.content }] };
      }

      if (msg.role === "tool") {
        const toolParts: GeminiPart[] = (msg.toolResults ?? []).map((tr) => ({
          functionResponse: {
            name: tr.name,
            response:
              typeof tr.result === "object" && tr.result !== null
                ? (tr.result as Record<string, unknown>)
                : { output: tr.result },
          },
        }));
        return { role: "user", parts: toolParts };
      }

      if (Array.isArray(msg.providerMeta)) {
        return { role: "model", parts: msg.providerMeta as GeminiPart[] };
      }

      const assistantParts: GeminiPart[] = [];
      if (msg.content) {
        assistantParts.push({ text: msg.content });
      }
      if (msg.toolCalls) {
        for (const call of msg.toolCalls) {
          assistantParts.push({
            functionCall: {
              name: call.name,
              args: call.args,
            },
          });
        }
      }
      return { role: "model", parts: assistantParts };
    });

    const payload = {
      systemInstruction: {
        parts: [{ text: systemPrompt }],
      },
      contents,
      ...(herramientas.length > 0
        ? {
            tools: [
              {
                functionDeclarations: herramientas.map((h) => ({
                  name: h.name,
                  description: h.description,
                  parameters: h.parameters,
                })),
              },
            ],
          }
        : {}),
      generationConfig: {
        temperature: 0.1,
      },
    };

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      this.modelName,
    )}:generateContent`;

    const maxRetries = 2;
    let response: Response | undefined;
    let body: GeminiApiResponse | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.apiKey,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (err instanceof Error && err.name === "TimeoutError") {
          throw new Error(`Tiempo de espera agotado (${this.timeoutMs} ms) consultando Gemini.`);
        }
        const message = err instanceof Error ? err.message : "Error de red";
        throw new Error(`No fue posible conectar con Gemini: ${message}`);
      }

      try {
        body = (await response.json()) as GeminiApiResponse;
      } catch {
        throw new Error(`Respuesta inválida del proveedor Gemini (HTTP ${response.status}).`);
      }

      if ((response.status === 429 || response.status === 503) && attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, (attempt + 1) * 1000));
        continue;
      }
      break;
    }

    if (!response || !body) {
      throw new Error("Sin respuesta del proveedor Gemini.");
    }

    if (!response.ok || body.error) {
      const apiMsg = body.error?.message ?? `HTTP ${response.status}`;
      const safeMsg = apiMsg.replace(/AIza[0-9A-Za-z_-]+/g, "[REDACTED]");
      throw new Error(`Error del proveedor Gemini (${response.status}): ${safeMsg}`);
    }

    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const textChunks: string[] = [];
    const toolCalls: LLMToolCall[] = [];

    parts.forEach((part, idx) => {
      if (part.thought) return;
      if (typeof part.text === "string" && part.text.length > 0) {
        textChunks.push(part.text);
      }
      if (part.functionCall) {
        toolCalls.push({
          id: `call_${Date.now()}_${idx}`,
          name: part.functionCall.name,
          args: part.functionCall.args ?? {},
        });
      }
    });

    const usage = {
      promptTokens: body.usageMetadata?.promptTokenCount ?? 0,
      completionTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
      totalTokens: body.usageMetadata?.totalTokenCount ?? 0,
    };

    return {
      content: textChunks.join("\n").trim(),
      toolCalls,
      usage,
      providerMeta: parts,
    };
  }
}
