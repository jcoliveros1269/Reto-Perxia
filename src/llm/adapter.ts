import { z } from "zod";

export interface JsonSchemaProperty {
  type: "STRING" | "NUMBER" | "INTEGER" | "BOOLEAN" | "ARRAY" | "OBJECT";
  description?: string;
  enum?: string[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  nullable?: boolean;
}

export interface JsonSchemaObject {
  type: "OBJECT";
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface LLMToolDeclaration {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export interface LLMToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LLMToolResultItem {
  id: string;
  name: string;
  result: unknown;
}

export interface LLMMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  toolCalls?: LLMToolCall[];
  toolResults?: LLMToolResultItem[];
  providerMeta?: unknown;
}

export interface LLMUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LLMResponse {
  content: string;
  toolCalls: LLMToolCall[];
  usage: LLMUsage;
  providerMeta?: unknown;
}

export interface LLMAdapter {
  readonly providerName: string;
  readonly modelName: string;
  isConfigured(): boolean;
  enviar(
    mensajes: readonly LLMMessage[],
    herramientas: readonly LLMToolDeclaration[],
    systemPrompt: string,
  ): Promise<LLMResponse>;
}

function unwrapZodType(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
  nullable: boolean;
  description?: string;
} {
  let current: z.ZodTypeAny = schema;
  let optional = false;
  let nullable = false;
  let description = current.description;

  while (true) {
    if (current instanceof z.ZodOptional) {
      optional = true;
      current = current.unwrap();
      description = description ?? current.description;
      continue;
    }
    if (current instanceof z.ZodDefault) {
      optional = true;
      current = current._def.innerType;
      description = description ?? current.description;
      continue;
    }
    if (current instanceof z.ZodNullable) {
      nullable = true;
      current = current.unwrap();
      description = description ?? current.description;
      continue;
    }
    break;
  }

  return { inner: current, optional, nullable, description };
}

function zodNodeToJsonProperty(schema: z.ZodTypeAny): {
  prop: JsonSchemaProperty;
  optional: boolean;
} {
  const { inner, optional, nullable, description } = unwrapZodType(schema);
  const meta = {
    ...(description ? { description } : {}),
    ...(nullable ? { nullable: true } : {}),
  };

  if (inner instanceof z.ZodString) {
    return { prop: { type: "STRING", ...meta }, optional };
  }
  if (inner instanceof z.ZodNumber) {
    return { prop: { type: "NUMBER", ...meta }, optional };
  }
  if (inner instanceof z.ZodBoolean) {
    return { prop: { type: "BOOLEAN", ...meta }, optional };
  }
  if (inner instanceof z.ZodEnum) {
    return {
      prop: { type: "STRING", enum: [...(inner.options as string[])], ...meta },
      optional,
    };
  }
  if (inner instanceof z.ZodArray) {
    const itemConv = zodNodeToJsonProperty(inner.element);
    return { prop: { type: "ARRAY", items: itemConv.prop, ...meta }, optional };
  }
  if (inner instanceof z.ZodObject) {
    const shape = inner.shape as Record<string, z.ZodTypeAny>;
    const objSchema = zodArgsToJsonSchema(shape);
    return {
      prop: {
        type: "OBJECT",
        properties: objSchema.properties,
        ...(objSchema.required && objSchema.required.length > 0
          ? { required: objSchema.required }
          : {}),
        ...meta,
      },
      optional,
    };
  }

  return { prop: { type: "STRING", ...meta }, optional };
}

export function zodArgsToJsonSchema(shape: Record<string, z.ZodTypeAny>): JsonSchemaObject {
  const properties: Record<string, JsonSchemaProperty> = {};
  const required: string[] = [];

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const converted = zodNodeToJsonProperty(fieldSchema);
    properties[key] = converted.prop;
    if (!converted.optional) {
      required.push(key);
    }
  }

  return {
    type: "OBJECT",
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}
