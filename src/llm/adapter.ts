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

interface RawJsonSchemaNode {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  items?: RawJsonSchemaNode;
  properties?: Record<string, RawJsonSchemaNode>;
  required?: string[];
  anyOf?: RawJsonSchemaNode[];
}

function mapPrimitiveType(rawType: string | undefined): JsonSchemaProperty["type"] {
  switch (rawType) {
    case "number":
      return "NUMBER";
    case "integer":
      return "INTEGER";
    case "boolean":
      return "BOOLEAN";
    case "array":
      return "ARRAY";
    case "object":
      return "OBJECT";
    default:
      return "STRING";
  }
}

function convertRawNode(node: RawJsonSchemaNode): JsonSchemaProperty {
  let effective = node;
  let nullable = false;

  if (Array.isArray(node.anyOf)) {
    const nonNull = node.anyOf.find((branch) => branch.type !== "null");
    if (node.anyOf.some((branch) => branch.type === "null")) {
      nullable = true;
    }
    if (nonNull) {
      effective = {
        ...nonNull,
        description: node.description ?? nonNull.description,
      };
    }
  }

  let primaryType: string | undefined;
  if (Array.isArray(effective.type)) {
    nullable = nullable || effective.type.includes("null");
    primaryType = effective.type.find((t) => t !== "null");
  } else {
    primaryType = effective.type;
  }

  const mappedType = mapPrimitiveType(primaryType);
  const result: JsonSchemaProperty = {
    type: mappedType,
    ...(effective.description ? { description: effective.description } : {}),
    ...(nullable ? { nullable: true } : {}),
  };

  if (Array.isArray(effective.enum)) {
    result.enum = effective.enum.map((v) => String(v));
  }

  if (mappedType === "ARRAY" && effective.items) {
    result.items = convertRawNode(effective.items);
  }

  if (mappedType === "OBJECT") {
    const subProps: Record<string, JsonSchemaProperty> = {};
    for (const [k, v] of Object.entries(effective.properties ?? {})) {
      subProps[k] = convertRawNode(v);
    }
    result.properties = subProps;
    if (Array.isArray(effective.required) && effective.required.length > 0) {
      result.required = [...effective.required];
    }
  }

  return result;
}

export function zodArgsToJsonSchema(shape: Record<string, z.ZodType>): JsonSchemaObject {
  const keys = Object.keys(shape);
  if (keys.length === 0) {
    return { type: "OBJECT", properties: {} };
  }

  const rawSchema = z.toJSONSchema(z.object(shape)) as RawJsonSchemaNode;
  const properties: Record<string, JsonSchemaProperty> = {};

  for (const [key, propNode] of Object.entries(rawSchema.properties ?? {})) {
    properties[key] = convertRawNode(propNode);
  }

  return {
    type: "OBJECT",
    properties,
    ...(Array.isArray(rawSchema.required) && rawSchema.required.length > 0
      ? { required: [...rawSchema.required] }
      : {}),
  };
}
