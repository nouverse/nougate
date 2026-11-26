/**
 * A client's protocol and an upstream's dialect, translated both ways in one place.
 *
 * A client calls Nougate in OpenAI's or Anthropic's shape; an upstream answers in one of three: OpenAI Chat
 * Completions, Anthropic Messages, or OpenAI's Responses API. Every pair is a request mapped on the way out and an
 * answer mapped on the way back, and each provider that wrote its own pairs wrote the same branches again. A custom
 * provider and every account provider (`core/account-provider`) go through here, so a fix to one pair is a fix to all.
 */

import { getCavemanPrompt } from '@/core/caveman';
import {
  createOpenAIToAnthropicStreamTransformer,
  finalizeOpenAIToAnthropicResponse,
  mapAnthropicToOpenAI,
} from '@/core/mappers/anthropic-to-openai';
import { createOpenAIStreamTransformer, finalizeOpenAIResponse, sanitizeOpenAIBody } from '@/core/mappers/openai-passthrough';
import {
  createAnthropicToOpenAIStreamTransformer,
  finalizeAnthropicToOpenAIResponse,
  mapOpenAIToAnthropic,
} from '@/core/mappers/openai-to-anthropic';
import {
  createResponsesToOpenAIStreamTransformer,
  finalizeResponsesToOpenAIResponse,
  mapOpenAIToResponses,
} from '@/core/mappers/openai-to-responses';

/** What a client speaks. */
export type ClientProtocol = 'openai' | 'anthropic';

/** What an upstream speaks: Chat Completions, Messages, or the Responses API. */
export type UpstreamDialect = 'openai' | 'anthropic' | 'openai-responses';

/**
 * Anthropic in, Anthropic upstream: the body passes through untouched apart
 * from the model swap. Caveman mode is still applied here so the feature
 * behaves the same on every protocol/style combination.
 */
function passthroughAnthropicBody(body: any, upstreamModelId: string): any {
  const passthrough = { ...body, model: upstreamModelId };
  const cavemanPrefix = getCavemanPrompt();

  if (!cavemanPrefix) {
    return passthrough;
  }

  if (typeof passthrough.system === 'string') {
    passthrough.system = `${cavemanPrefix}\n\n${passthrough.system}`;
  } else if (Array.isArray(passthrough.system)) {
    passthrough.system = [{ type: 'text', text: cavemanPrefix }, ...passthrough.system];
  } else {
    passthrough.system = cavemanPrefix;
  }

  return passthrough;
}

/** The client's request, in the upstream's dialect. */
export function bodyForUpstream(
  protocol: ClientProtocol,
  dialect: UpstreamDialect,
  body: any,
  upstreamModelId: string,
  maxOutputTokens: number,
  providerId: string,
): any {
  if (dialect === 'openai-responses') {
    const chat = protocol === 'anthropic' ? mapAnthropicToOpenAI(body, upstreamModelId) : body;
    return mapOpenAIToResponses(chat, upstreamModelId);
  }
  if (dialect === 'anthropic') {
    return protocol === 'anthropic'
      ? passthroughAnthropicBody(body, upstreamModelId)
      : mapOpenAIToAnthropic(body, upstreamModelId, maxOutputTokens, providerId);
  }
  return protocol === 'anthropic' ? mapAnthropicToOpenAI(body, upstreamModelId) : sanitizeOpenAIBody(body, upstreamModelId);
}

/** Restore the public `provider:model` name on an Anthropic response. */
async function rewriteAnthropicModel(response: Response, publicModelId: string): Promise<Response> {
  try {
    const data = await response.json();
    data.model = publicModelId;
    return new Response(JSON.stringify(data), {
      status: response.status,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch {
    return response;
  }
}

/**
 * An upstream's successful answer, in the client's protocol, under the public model name.
 *
 * `label` names the upstream when it answered a stream with no body ("custom provider \"x\"").
 */
export async function answerForClient(
  protocol: ClientProtocol,
  dialect: UpstreamDialect,
  response: Response,
  publicModelId: string,
  isStreaming: boolean,
  streamHeaders: Record<string, string>,
  label: string,
): Promise<Response> {
  const body = (): ReadableStream<Uint8Array> => {
    if (!response.body) throw new Error(`No response body from ${label}`);
    return response.body;
  };
  const stream = (readable: ReadableStream<Uint8Array>) => new Response(readable, { status: 200, headers: streamHeaders });
  const messageId = () => `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;

  if (dialect === 'openai-responses') {
    if (protocol === 'openai') {
      return isStreaming
        ? stream(body().pipeThrough(createResponsesToOpenAIStreamTransformer(publicModelId)))
        : await finalizeResponsesToOpenAIResponse(response, publicModelId);
    }
    const id = messageId();
    if (!isStreaming) {
      const asChat = await finalizeResponsesToOpenAIResponse(response, publicModelId);
      return await finalizeOpenAIToAnthropicResponse(asChat, publicModelId, id);
    }
    return stream(
      body()
        .pipeThrough(createResponsesToOpenAIStreamTransformer(publicModelId))
        .pipeThrough(createOpenAIToAnthropicStreamTransformer(publicModelId, id)),
    );
  }

  // Same dialect on both sides: only the public model name needs restoring.
  if (dialect === protocol) {
    if (!isStreaming) {
      return protocol === 'anthropic'
        ? await rewriteAnthropicModel(response, publicModelId)
        : await finalizeOpenAIResponse(response, publicModelId);
    }
    // Anthropic streams carry the model only in message_start; passing the
    // bytes through untouched is both correct and cheapest.
    if (protocol === 'anthropic') return stream(body());
    return stream(body().pipeThrough(createOpenAIStreamTransformer(publicModelId)));
  }

  // Client spoke Anthropic, upstream speaks OpenAI.
  if (protocol === 'anthropic') {
    const id = messageId();
    if (!isStreaming) return await finalizeOpenAIToAnthropicResponse(response, publicModelId, id);
    return stream(body().pipeThrough(createOpenAIToAnthropicStreamTransformer(publicModelId, id)));
  }

  // Client spoke OpenAI, upstream speaks Anthropic.
  if (!isStreaming) return await finalizeAnthropicToOpenAIResponse(response, publicModelId);
  return stream(body().pipeThrough(createAnthropicToOpenAIStreamTransformer(publicModelId)));
}
