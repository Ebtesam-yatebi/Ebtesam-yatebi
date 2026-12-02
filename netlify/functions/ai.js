const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BASE64_LENGTH = 4 * 1024 * 1024;
const MAX_PROMPT_LENGTH = 50_000;

function requestError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    },
    body: JSON.stringify(body)
  };
}

function readRequest(event) {
  const rawBody = event.body || '';
  if (event.isBase64Encoded && rawBody.length > Math.ceil(MAX_BODY_BYTES * 4 / 3)) {
    throw requestError(413, 'payload_too_large', 'Request is too large');
  }

  const body = event.isBase64Encoded
    ? Buffer.from(rawBody, 'base64').toString('utf8')
    : rawBody;
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    throw requestError(413, 'payload_too_large', 'Request is too large');
  }

  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw requestError(400, 'bad_request', 'Invalid JSON body');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw requestError(400, 'bad_request', 'Request body must be an object');
  }

  if (typeof data.prompt !== 'string' || !data.prompt.trim()) {
    throw requestError(400, 'bad_request', 'empty prompt');
  }
  if (data.prompt.length > MAX_PROMPT_LENGTH) {
    throw requestError(413, 'payload_too_large', 'Prompt is too long');
  }
  if (data.images !== undefined && !Array.isArray(data.images)) {
    throw requestError(400, 'bad_request', 'Images must be an array');
  }

  const images = data.images || [];
  if (images.length > 1) {
    throw requestError(400, 'bad_request', 'Only one image is supported per request');
  }
  for (const image of images) {
    if (typeof image !== 'string' || !image || image.length > MAX_IMAGE_BASE64_LENGTH ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image)) {
      throw requestError(400, 'bad_request', 'Invalid image data');
    }
  }

  return { prompt: data.prompt, images };
}

exports.handler = async event => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { code: 'bad_request', message: 'POST only' });
  }

  let request;
  try {
    request = readRequest(event);
  } catch (error) {
    return jsonResponse(error.statusCode || 400, {
      code: error.code || 'bad_request',
      message: error.message || 'Invalid request'
    });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return jsonResponse(503, {
      code: 'not_configured',
      message: 'GEMINI_API_KEY is not configured'
    });
  }

  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const parts = [{ text: request.prompt }];
  for (const data of request.images) {
    parts.push({ inlineData: { mimeType: 'image/jpeg', data } });
  }

  let response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { maxOutputTokens: 8192 }
        }),
        signal: AbortSignal.timeout(55_000)
      }
    );
  } catch (error) {
    const timedOut = error && error.name === 'TimeoutError';
    return jsonResponse(timedOut ? 504 : 502, {
      code: timedOut ? 'upstream_timeout' : 'upstream_unavailable',
      message: timedOut ? 'Gemini request timed out' : 'Could not reach Gemini'
    });
  }

  let result;
  try {
    result = await response.json();
  } catch {
    return jsonResponse(502, { code: 'upstream_error', message: 'Gemini returned an invalid response' });
  }

  if (!response.ok) {
    if (response.status === 429 || response.status === 503) {
      return jsonResponse(429, { code: 'rate_limited', message: 'Gemini is busy or rate limited' });
    }
    if (response.status === 401 || response.status === 403) {
      return jsonResponse(502, { code: 'provider_auth_failed', message: 'Gemini rejected the configured API key' });
    }
    return jsonResponse(502, {
      code: 'upstream_error',
      message: `Gemini request failed (HTTP ${response.status})`
    });
  }

  const text = (result.candidates?.[0]?.content?.parts || [])
    .map(part => part.text || '')
    .join('');
  if (!text) {
    return jsonResponse(502, { code: 'empty_response', message: 'Gemini returned no text' });
  }

  return jsonResponse(200, { text });
};
