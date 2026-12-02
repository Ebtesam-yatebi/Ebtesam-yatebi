const { afterEach, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const { handler } = require('../netlify/functions/ai');

const originalFetch = global.fetch;
const originalApiKey = process.env.GEMINI_API_KEY;

beforeEach(() => {
  process.env.GEMINI_API_KEY = 'test-key';
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalApiKey;
});

test('only accepts POST requests', async () => {
  const response = await handler({ httpMethod: 'GET' });
  assert.equal(response.statusCode, 405);
});

test('rejects empty prompts without calling Gemini', async () => {
  global.fetch = () => assert.fail('Gemini should not be called');
  const response = await handler({ httpMethod: 'POST', body: JSON.stringify({ prompt: ' ' }) });
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).code, 'bad_request');
});

test('rejects a JSON null body', async () => {
  const response = await handler({ httpMethod: 'POST', body: 'null' });
  assert.equal(response.statusCode, 400);
});

test('sends the prompt and image to Gemini and returns its text', async () => {
  let requestOptions;
  global.fetch = async (_url, options) => {
    requestOptions = options;
    return {
      ok: true,
      status: 200,
      json: async () => ({ candidates: [{ content: { parts: [{ text: 'النص المستخرج' }] } }] })
    };
  };

  const response = await handler({
    httpMethod: 'POST',
    body: JSON.stringify({ prompt: 'اقرأ الصورة', images: ['aGVsbG8='] })
  });

  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).text, 'النص المستخرج');
  assert.equal(requestOptions.headers['x-goog-api-key'], 'test-key');
  assert.deepEqual(JSON.parse(requestOptions.body).contents[0].parts[1], {
    inlineData: { mimeType: 'image/jpeg', data: 'aGVsbG8=' }
  });
});

test('maps Gemini rate limits to the frontend rate_limited code', async () => {
  global.fetch = async () => ({ ok: false, status: 429, json: async () => ({}) });
  const response = await handler({
    httpMethod: 'POST',
    body: JSON.stringify({ prompt: 'Generate questions' })
  });
  assert.equal(response.statusCode, 429);
  assert.equal(JSON.parse(response.body).code, 'rate_limited');
});
