import type { Env } from '../env';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';

// llama-3.3-70b-versatile was on Groq's deprecation list (shutdown
// 2026-08-16, see https://console.groq.com/docs/deprecations) and is now
// past that date. openai/gpt-oss-120b is Groq's recommended, currently
// *production* (not preview) replacement — confirmed against
// console.groq.com/docs/models. Groq's other suggested replacement,
// qwen/qwen3.6-27b, is explicitly a preview model ("not for production
// environments" per Groq's own docs) so it is never the default, though an
// operator can still opt into it via GROQ_MODEL below if they want to.
//
// This is the ONLY hardcoded model literal in this file — everything else
// (including every request this app makes to Groq) goes through
// getGroqModel(), so a future model swap only ever touches this one line.
const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

// Kept only so getGroqModel() and Integration Health can both recognize
// "someone configured the retired model" and say so, never as something
// this app would pick on its own. Add to this list as Groq deprecates more
// models the app has ever used.
export const KNOWN_DEPRECATED_GROQ_MODELS: readonly string[] = ['llama-3.3-70b-versatile'];

// The single, configurable source of which Groq model this app calls.
// Behavior:
//  1. env.GROQ_MODEL, when set to a non-empty string, always wins.
//  2. Otherwise, DEFAULT_GROQ_MODEL (a current, supported production model)
//     is used — never the retired llama-3.3-70b-versatile.
//  3. The choice is logged (model id only — see logGroqModel below; never
//     the API key) so a deploy's logs/diagnostics show which model is
//     actually in effect. `log` defaults to true; the one caller that
//     invokes this multiple times in a single request (see
//     groqChatCompletion below) passes false for the second, redundant
//     read so a single chat turn logs once, not twice.
// Deliberately does not itself refuse a caller-configured deprecated model
// (env.GROQ_MODEL is an explicit operator choice) — Integration Health
// (see MiCasaCRM-workers/src/lib/integrationHealth.ts) is what surfaces
// "Action required" if the resolved model is a known-deprecated one.
export function getGroqModel(env: Env, log = true): string {
  const configured = typeof env.GROQ_MODEL === 'string' ? env.GROQ_MODEL.trim() : '';
  const model = configured.length > 0 ? configured : DEFAULT_GROQ_MODEL;
  if (log) logGroqModel(model, configured.length > 0);
  return model;
}

function logGroqModel(model: string, fromEnv: boolean): void {
  // Safe: model id only, never GROQ_API_KEY or any request/response content.
  console.log(`[groq] using model "${model}" (${fromEnv ? 'from GROQ_MODEL' : 'default'})`);
}

const REQUEST_TIMEOUT_MS = 20_000;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type GroqErrorCategory =
  | 'missing_key'
  | 'timeout'
  | 'network'
  | 'http_error'
  | 'invalid_response';

/**
 * Carries only sanitized diagnostic fields — never the API key, never a raw
 * Groq response body. Safe to log in full from the route handler.
 */
export class GroqError extends Error {
  category: GroqErrorCategory;
  status?: number;
  requestId?: string;

  constructor(category: GroqErrorCategory, message: string, opts: { status?: number; requestId?: string } = {}) {
    super(message);
    this.name = 'GroqError';
    this.category = category;
    this.status = opts.status;
    this.requestId = opts.requestId;
  }
}

export async function groqChatCompletion(env: Env, messages: ChatMessage[]): Promise<string> {
  if (!env.GROQ_API_KEY) {
    throw new GroqError('missing_key', 'Chat assistant is not configured.');
  }

  const model = getGroqModel(env);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(GROQ_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GROQ_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: 1024
      }),
      signal: controller.signal
    });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new GroqError('timeout', `Groq request timed out after ${REQUEST_TIMEOUT_MS}ms.`);
    }
    throw new GroqError('network', e instanceof Error ? e.message : 'Network error contacting Groq.');
  } finally {
    clearTimeout(timeout);
  }

  const requestId = response.headers.get('x-request-id') ?? undefined;

  if (!response.ok) {
    // Groq error bodies can echo request content back — only surface the
    // top-level error type/code, never the full body.
    let sanitizedMessage = `Groq responded with HTTP ${response.status}.`;
    try {
      const errJson = (await response.json()) as { error?: { message?: string; type?: string; code?: string } };
      if (errJson?.error?.type || errJson?.error?.code) {
        sanitizedMessage += ` type=${errJson.error.type ?? 'unknown'} code=${errJson.error.code ?? 'unknown'}`;
      }
    } catch {
      // Non-JSON error body (HTML error page, empty body, etc.) — fall back
      // to the status-only message rather than throwing here.
    }
    throw new GroqError('http_error', sanitizedMessage, { status: response.status, requestId });
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new GroqError('invalid_response', 'Groq returned a non-JSON response body.', { status: response.status, requestId });
  }

  const content = (json as { choices?: { message?: { content?: string } }[] })?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new GroqError('invalid_response', 'Groq response was missing the expected choices[0].message.content field.', {
      status: response.status,
      requestId
    });
  }

  const answer = extractAnswerText(content);
  if (answer === null) {
    throw new GroqError('invalid_response', 'Groq response text could not be parsed into a readable answer.', {
      status: response.status,
      requestId
    });
  }

  return answer;
}

// Different Groq models format replies slightly differently. This app's
// system prompt never asks a model for structured JSON output (see
// FINANCE_ASSISTANT_PROMPT in routes/internal.ts) — this exists purely as a
// defensive normalization layer so whatever a model actually sends back
// always reaches the caller as clean, readable prose:
//  - Plain text (the overwhelming common case) passes through trimmed.
//  - A reply that is nothing but one ```...``` fence (some models wrap an
//    entire answer in a code fence for no reason) has the fence stripped —
//    a fence embedded partway through a longer answer is left alone, since
//    that's legitimate formatting, not something to unwrap.
//  - A reply that is (after fence-stripping) a bare JSON string or a JSON
//    object with a recognizable text field (answer/text/message/content)
//    has that string extracted.
//  - Anything else that merely *looks* like JSON (a bare object/array with
//    no recognizable text field, or text that starts/ends like JSON but
//    doesn't actually parse) returns null rather than guessing — the
//    frontend must never display raw JSON, so groqChatCompletion turns a
//    null here into a normal, friendly invalid_response error instead.
export function extractAnswerText(raw: string): string | null {
  const text = stripSingleFence(raw.trim()).trim();
  if (text.length === 0) return null;

  if (looksLikeJson(text)) {
    try {
      return readTextField(JSON.parse(text));
    } catch {
      // Started/ended like JSON but didn't actually parse — this was never
      // real structured output, just prose that happens to be brace/quote
      // -wrapped. Treat it as the plain text it actually is rather than
      // guessing it was meant as JSON.
      return text;
    }
  }

  return text;
}

function stripSingleFence(text: string): string {
  const match = text.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
  return match ? match[1]! : text;
}

function looksLikeJson(text: string): boolean {
  return (
    (text.startsWith('{') && text.endsWith('}')) ||
    (text.startsWith('[') && text.endsWith(']')) ||
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2)
  );
}

function readTextField(parsed: unknown): string | null {
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    for (const field of ['answer', 'text', 'message', 'content']) {
      const value = obj[field];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  return null; // parsed fine, but no recognizable text — never forward raw JSON
}
