import { z } from "zod/v4";
import type {
  LLMGenerateParams,
  LLMGenerateResult,
  LLMImageContent,
  LLMMessage,
  LLMUsage,
  Variables,
} from "@browserbasehq/stagehand-protocol/types";
import {
  buildActSystemPrompt,
  buildExtractSystemPrompt,
  buildExtractUserPrompt,
  buildObserveSystemPrompt,
  buildObserveUserMessage,
} from "./prompt.js";
import { shortenTreeIds } from "./understudy/a11y/snapshot/treeFormatUtils.js";
import { SupportedUnderstudyAction } from "./types/private/handlers.js";

type GenerateLlm = (params: LLMGenerateParams) => Promise<LLMGenerateResult>;

/**
 * Runaway guards, not budgets: generous enough that a reasoning model can still think
 * its way to the answer, tight enough that a model that never stops gets cut off.
 */
const ACT_MAX_OUTPUT_TOKENS = 4000;
const OBSERVE_MAX_OUTPUT_TOKENS = 8000;

/**
 * The prompt shows short element IDs (1, 2, 3) because the model only has to copy them
 * back; everything outside the prompt keeps the encoded `frameOrdinal-backendNodeId`.
 * An encoded ID the model echoed anyway still resolves.
 */
function restoreElementId(
  elementId: string,
  encodedById: Map<string, string>,
): string | undefined {
  return encodedById.get(elementId) ?? (/^\d+-\d+$/.test(elementId) ? elementId : undefined);
}

/** Naming an element the tree never offered is malformed output, not "no match". */
function requireElementId(elementId: string, encodedById: Map<string, string>): string {
  const encoded = restoreElementId(elementId, encodedById);
  if (encoded === undefined) {
    throw new TypeError(`Unknown element ID "${elementId}" in model output`);
  }
  return encoded;
}

function restoreEncodedIds(
  arguments_: string[],
  method: string | undefined,
  encodedById: Map<string, string>,
): string[] {
  // Only a drag-and-drop target is an element ID; other arguments are free text.
  if (method !== SupportedUnderstudyAction.DRAG_AND_DROP) return arguments_;
  if (arguments_.length === 0) return arguments_;
  const target = restoreElementId(arguments_[0]!, encodedById);
  return target === undefined ? arguments_ : [target, ...arguments_.slice(1)];
}

const ObservationSchema = z
  .object({
    elements: z.array(
      z
        .object({
          elementId: z
            .string()
            .regex(/^\d+(?:-\d+)?$/)
            .describe(
              "The element ID copied from the accessibility tree, without square brackets.",
            ),
          description: z
            .string()
            .describe("A description of the accessible element and its purpose."),
          method: z
            .enum(SupportedUnderstudyAction)
            .describe("The supported browser interaction method for this element."),
          arguments: z
            .array(z.string())
            .describe("The arguments to pass to the selected interaction method."),
        })
        .strict(),
    ),
  })
  .strict();

const ActInferenceSchema = z
  .object({
    action: z
      .object({
        elementId: z
          .string()
          .regex(/^\d+(?:-\d+)?$/)
          .describe("The element ID copied from the accessibility tree, without square brackets."),
        description: z.string().describe("A description of the element and its purpose."),
        method: z
          .enum(SupportedUnderstudyAction)
          .describe("The supported browser interaction method to execute."),
        arguments: z
          .array(z.string())
          .describe("The arguments to pass to the selected interaction method."),
      })
      .strict()
      .nullable()
      .describe("The element to act on, or null when no matching element exists."),
    twoStep: z
      .boolean()
      .describe("Whether the selected interaction requires a second action to finish the request."),
  })
  .strict();

function promptText(prompt: { content: unknown }): string {
  if (typeof prompt.content !== "string") {
    throw new TypeError("Structured LLM prompts must contain text");
  }
  return prompt.content;
}

async function generateStructured<Schema extends z.ZodType>(
  generate: GenerateLlm,
  name: string,
  schema: Schema,
  systemPrompt: string,
  userPrompt: string | LLMMessage,
  maxOutputTokens?: number,
): Promise<{ data: z.output<Schema>; usage?: LLMUsage; durationMs: number }> {
  const startedAt = Date.now();
  const response = await generate({
    systemPrompt,
    messages: [
      typeof userPrompt === "string"
        ? { role: "user", content: { type: "text", text: userPrompt } }
        : userPrompt,
    ],
    // ponytail: bounding the structured replies keeps a model that starts rambling
    // from billing for it; the limits are generous for the shapes they cover.
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    responseFormat: {
      type: "json_schema",
      name,
      schema: z.json().parse(z.toJSONSchema(schema)),
    },
  });

  if (response.outputFormat !== "json_schema") {
    throw new TypeError(`${name} generation returned text instead of structured content`);
  }

  return {
    data: schema.parse(response.structuredContent),
    usage: response.usage,
    durationMs: Date.now() - startedAt,
  };
}

export async function extract<T extends z.ZodObject>(params: {
  instruction: string;
  domElements: string;
  schema: T;
  generate: GenerateLlm;
  userProvidedInstructions?: string;
  screenshot?: LLMImageContent;
}): Promise<
  z.infer<T> & {
    metadata: { progress: string; completed: boolean };
    prompt_tokens: number;
    completion_tokens: number;
    reasoning_tokens: number;
    cached_input_tokens: number;
    inference_time_ms: number;
  }
> {
  const { instruction, domElements, schema, generate, userProvidedInstructions, screenshot } =
    params;
  const extraction = await generateStructured(
    generate,
    "Extraction",
    schema,
    promptText(buildExtractSystemPrompt(userProvidedInstructions, Boolean(screenshot))),
    buildExtractUserPrompt(instruction, domElements, screenshot),
  );

  // ponytail: one extraction call is the whole task, so a separate completion-check
  // call only echoed the result back. If chunked extraction ever returns, reinstate
  // a metadata call that reads real chunk counters.
  return {
    ...extraction.data,
    metadata: { progress: "", completed: true },
    prompt_tokens: extraction.usage?.inputTokens ?? 0,
    completion_tokens: extraction.usage?.outputTokens ?? 0,
    reasoning_tokens: extraction.usage?.reasoningTokens ?? 0,
    cached_input_tokens: extraction.usage?.cachedInputTokens ?? 0,
    inference_time_ms: extraction.durationMs,
  };
}

export async function observe(params: {
  instruction: string;
  domElements: string;
  generate: GenerateLlm;
  userProvidedInstructions?: string;
  supportedActions?: string[];
  variables?: Variables;
}): Promise<{
  elements: z.output<typeof ObservationSchema>["elements"];
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cached_input_tokens: number;
  inference_time_ms: number;
}> {
  const {
    instruction,
    domElements,
    generate,
    userProvidedInstructions,
    supportedActions,
    variables,
  } = params;
  const { tree, encodedById } = shortenTreeIds(domElements);
  const observation = await generateStructured(
    generate,
    "Observation",
    ObservationSchema,
    promptText(buildObserveSystemPrompt(userProvidedInstructions, supportedActions)),
    promptText(buildObserveUserMessage(instruction, tree, variables)),
    OBSERVE_MAX_OUTPUT_TOKENS,
  );

  return {
    elements: observation.data.elements.map((element) => ({
      ...element,
      elementId: requireElementId(element.elementId, encodedById),
      arguments: restoreEncodedIds(element.arguments, element.method, encodedById),
    })),
    prompt_tokens: observation.usage?.inputTokens ?? 0,
    completion_tokens: observation.usage?.outputTokens ?? 0,
    reasoning_tokens: observation.usage?.reasoningTokens ?? 0,
    cached_input_tokens: observation.usage?.cachedInputTokens ?? 0,
    inference_time_ms: observation.durationMs,
  };
}

export async function act(params: {
  instruction: string;
  domElements: string;
  generate: GenerateLlm;
  userProvidedInstructions?: string;
}): Promise<{
  element: z.output<typeof ActInferenceSchema>["action"];
  twoStep: boolean;
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  cached_input_tokens: number;
  inference_time_ms: number;
}> {
  const { instruction, domElements, generate, userProvidedInstructions } = params;
  const { tree, encodedById } = shortenTreeIds(domElements);
  const result = await generateStructured(
    generate,
    "Act",
    ActInferenceSchema,
    promptText(buildActSystemPrompt(userProvidedInstructions)),
    promptText(buildObserveUserMessage(instruction, tree)),
    ACT_MAX_OUTPUT_TOKENS,
  );

  const action = result.data.action;

  return {
    element: action
      ? {
          ...action,
          elementId: requireElementId(action.elementId, encodedById),
          arguments: restoreEncodedIds(action.arguments, action.method, encodedById),
        }
      : null,
    twoStep: result.data.twoStep,
    prompt_tokens: result.usage?.inputTokens ?? 0,
    completion_tokens: result.usage?.outputTokens ?? 0,
    reasoning_tokens: result.usage?.reasoningTokens ?? 0,
    cached_input_tokens: result.usage?.cachedInputTokens ?? 0,
    inference_time_ms: result.durationMs,
  };
}
