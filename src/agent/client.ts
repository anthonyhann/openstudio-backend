import type { ResolvedAgentConfig } from './config.js';

export type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

type ChatResponse = {
  choices?: Array<{
    message?: {
      content?: string | Array<{ type?: string; text?: string }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
};

function contentText(value: unknown) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => (item && typeof item === 'object' && 'text' in item ? String(item.text ?? '') : ''))
      .join('');
  }
  return '';
}

export async function chatCompletion(
  config: ResolvedAgentConfig,
  messages: ChatMessage[],
) {
  if (!config.configured) {
    throw Object.assign(
      new Error('Agent model is not configured. Set a base URL and model in the Agent panel.'),
      { statusCode: 409 },
    );
  }
  let response: Response;
  try {
    response = await fetch(config.chatCompletionsUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature: 0.35,
        stream: false,
      }),
      signal: AbortSignal.timeout(180_000),
    });
  } catch (error) {
    throw Object.assign(
      new Error(`Agent provider request failed: ${error instanceof Error ? error.message : String(error)}`),
      { statusCode: 502 },
    );
  }
  const raw = await response.text();
  if (!response.ok) {
    throw Object.assign(
      new Error(`Agent provider returned ${response.status}: ${raw.slice(0, 1200)}`),
      { statusCode: 502 },
    );
  }
  let body: ChatResponse;
  try {
    body = JSON.parse(raw) as ChatResponse;
  } catch {
    throw Object.assign(new Error('Agent provider returned non-JSON response'), { statusCode: 502 });
  }
  const message = body.choices?.[0]?.message?.content;
  const content = contentText(message);
  if (!content.trim()) {
    throw Object.assign(new Error('Agent provider returned an empty message'), { statusCode: 502 });
  }
  return {
    content: content.trim(),
    usage: {
      promptTokens: body.usage?.prompt_tokens,
      completionTokens: body.usage?.completion_tokens,
      totalTokens: body.usage?.total_tokens,
    },
  };
}
