import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestEnv } from './helpers/testEnv';
import { groqChatCompletion, GroqError, getGroqModel, extractAnswerText, KNOWN_DEPRECATED_GROQ_MODELS } from '../src/lib/groq';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const messages = [{ role: 'user' as const, content: 'How do I record a payment?' }];

describe('getGroqModel', () => {
  it('uses the built-in default when GROQ_MODEL is unset', () => {
    const env = createTestEnv({ GROQ_MODEL: undefined });
    expect(getGroqModel(env)).toBe('openai/gpt-oss-120b');
  });

  it('uses env.GROQ_MODEL when configured', () => {
    const env = createTestEnv({ GROQ_MODEL: 'qwen/qwen3.6-27b' });
    expect(getGroqModel(env)).toBe('qwen/qwen3.6-27b');
  });

  it('trims whitespace around a configured GROQ_MODEL', () => {
    const env = createTestEnv({ GROQ_MODEL: '  openai/gpt-oss-120b  ' });
    expect(getGroqModel(env)).toBe('openai/gpt-oss-120b');
  });

  it('falls back to the default when GROQ_MODEL is an empty or whitespace-only string', () => {
    expect(getGroqModel(createTestEnv({ GROQ_MODEL: '' }))).toBe('openai/gpt-oss-120b');
    expect(getGroqModel(createTestEnv({ GROQ_MODEL: '   ' }))).toBe('openai/gpt-oss-120b');
  });

  it('never resolves to a known-deprecated model when GROQ_MODEL is unset, regardless of what the default constant could ever be', () => {
    const env = createTestEnv({ GROQ_MODEL: undefined });
    expect(KNOWN_DEPRECATED_GROQ_MODELS).not.toContain(getGroqModel(env));
    expect(getGroqModel(env)).not.toBe('llama-3.3-70b-versatile');
  });

  it('KNOWN_DEPRECATED_GROQ_MODELS includes the retired model, for Integration Health\'s deprecation check', () => {
    expect(KNOWN_DEPRECATED_GROQ_MODELS).toContain('llama-3.3-70b-versatile');
  });

  it('logs the resolved model, never the API key', () => {
    const env = createTestEnv({ GROQ_MODEL: 'openai/gpt-oss-120b' });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    getGroqModel(env);
    expect(logSpy).toHaveBeenCalledTimes(1);
    const loggedText = logSpy.mock.calls[0]!.join(' ');
    expect(loggedText).toContain('openai/gpt-oss-120b');
    expect(loggedText).not.toContain(env.GROQ_API_KEY);
    logSpy.mockRestore();
  });

  it('does not log when told not to (second read within the same request)', () => {
    const env = createTestEnv();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    getGroqModel(env, false);
    expect(logSpy).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });
});

describe('extractAnswerText', () => {
  it('passes plain text through trimmed', () => {
    expect(extractAnswerText('  Go to Sales > Invoices.  ')).toBe('Go to Sales > Invoices.');
  });

  it('unwraps a plain answer wrapped in a markdown code fence', () => {
    expect(extractAnswerText('```\nGo to Sales > Invoices.\n```')).toBe('Go to Sales > Invoices.');
  });

  it('unwraps JSON surrounded by a ```json fence and extracts the answer field', () => {
    expect(extractAnswerText('```json\n{"answer": "Two invoices are overdue."}\n```')).toBe('Two invoices are overdue.');
  });

  it('extracts a bare (unfenced) JSON object\'s answer/text/message/content field', () => {
    expect(extractAnswerText('{"answer": "ok"}')).toBe('ok');
    expect(extractAnswerText('{"text": "ok"}')).toBe('ok');
    expect(extractAnswerText('{"message": "ok"}')).toBe('ok');
    expect(extractAnswerText('{"content": "ok"}')).toBe('ok');
  });

  it('extracts a bare JSON string', () => {
    expect(extractAnswerText('"Two invoices are overdue."')).toBe('Two invoices are overdue.');
  });

  it('handles missing optional fields — only the recognized text field matters', () => {
    expect(extractAnswerText('{"answer": "ok", "confidence": 0.9, "sources": []}')).toBe('ok');
  });

  it('handles extra surrounding whitespace and newlines', () => {
    expect(extractAnswerText('\n\n   Go to Sales.   \n\n')).toBe('Go to Sales.');
  });

  it('returns null (never raw JSON) for a JSON object with no recognizable text field', () => {
    expect(extractAnswerText('{"unexpected": "shape"}')).toBeNull();
  });

  it('returns null (never raw JSON) for a JSON array', () => {
    expect(extractAnswerText('[1, 2, 3]')).toBeNull();
  });

  it('returns null for an empty or whitespace-only response', () => {
    expect(extractAnswerText('')).toBeNull();
    expect(extractAnswerText('   ')).toBeNull();
    expect(extractAnswerText('```\n\n```')).toBeNull();
  });

  it('falls back to the raw text for something that merely looks JSON-ish but does not parse', () => {
    expect(extractAnswerText('{not actually json}')).toBe('{not actually json}');
  });

  it('leaves a code fence embedded partway through a longer answer alone (only a whole-message fence is unwrapped)', () => {
    const text = 'Here is the query:\n```sql\nSELECT * FROM invoices\n```\nRun that in QuickBooks.';
    expect(extractAnswerText(text)).toBe(text);
  });
});

describe('groqChatCompletion', () => {
  it('throws a missing_key GroqError and never calls fetch when GROQ_API_KEY is absent', async () => {
    const env = createTestEnv({ GROQ_API_KEY: undefined });
    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'missing_key' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the message content on a successful response', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'Go to Sales > Invoices.' } }] }), { status: 200 })
    );

    const result = await groqChatCompletion(env, messages);
    expect(result).toBe('Go to Sales > Invoices.');

    // The key must reach Groq via the Authorization header, never the body.
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers.Authorization).toBe(`Bearer ${env.GROQ_API_KEY}`);
    expect(init.body).not.toContain(env.GROQ_API_KEY);
  });

  it('categorizes invalid credentials (401) as http_error and surfaces the status', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Invalid API Key', type: 'invalid_request_error' } }), { status: 401 })
    );

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({
      name: 'GroqError',
      category: 'http_error',
      status: 401
    });
  });

  it('categorizes an unavailable/decommissioned model (404) as http_error', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'model not found', code: 'model_not_found' } }), { status: 404 })
    );

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'http_error', status: 404 });
  });

  it('categorizes a 429 rate-limit response as http_error with status 429', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 }));

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'http_error', status: 429 });
  });

  it('handles a non-JSON error body from Groq without throwing a secondary error', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response('<html>502 Bad Gateway</html>', { status: 502 }));

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'http_error', status: 502 });
  });

  it('categorizes a malformed (but 200 OK) response body as invalid_response', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ unexpected: 'shape' }), { status: 200 }));

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'invalid_response' });
  });

  it('categorizes a non-JSON 200 response as invalid_response', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'invalid_response' });
  });

  it('times out via AbortController and categorizes as timeout', async () => {
    vi.useFakeTimers();
    const env = createTestEnv();
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        })
    );

    const promise = groqChatCompletion(env, messages);
    const assertion = expect(promise).rejects.toMatchObject({ name: 'GroqError', category: 'timeout' });
    await vi.advanceTimersByTimeAsync(20_000);
    await assertion;
  });

  it('categorizes a plain network failure (not an abort) as network', async () => {
    const env = createTestEnv();
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'network' });
  });

  it('sends the model getGroqModel(env) resolves to, not a hardcoded literal', async () => {
    const env = createTestEnv({ GROQ_MODEL: 'qwen/qwen3.6-27b' });
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })
    );
    await groqChatCompletion(env, messages);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(init.body as string).model).toBe('qwen/qwen3.6-27b');
  });

  it('normalizes a markdown-fenced JSON reply into plain readable text', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"answer": "Go to Sales > Invoices."}\n```' } }] }), { status: 200 })
    );
    await expect(groqChatCompletion(env, messages)).resolves.toBe('Go to Sales > Invoices.');
  });

  it('rejects with invalid_response (never returns raw JSON) when the model content has no recognizable answer field', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: '{"unexpected": "shape"}' } }] }), { status: 200 })
    );
    await expect(groqChatCompletion(env, messages)).rejects.toMatchObject({ name: 'GroqError', category: 'invalid_response' });
  });

  it('never leaks the API key in a thrown error message', async () => {
    const env = createTestEnv();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: 'bad' } }), { status: 500 }));

    try {
      await groqChatCompletion(env, messages);
      throw new Error('expected groqChatCompletion to throw');
    } catch (e) {
      expect(e).toBeInstanceOf(GroqError);
      expect((e as Error).message).not.toContain(env.GROQ_API_KEY);
    }
  });
});
