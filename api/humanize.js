'use strict';

// This handler is deployed as a Vercel serverless function and is also used by
// the local Node server. It never receives or returns the API key.
const DEFAULT_MODEL = 'nemotron-3-ultra-550b-a55b-uncensored:free';
const DEFAULT_BASE_URL = 'https://crowllm.com/v1';
const MAX_CUES = 12;
const MAX_TEXT_CHARS = 2000;
const MAX_BODY_BYTES = 32768;

const SYSTEM_PROMPT = `You are a subtitle humanization assistant. You receive only a small, explicitly selected batch of subtitle cues, never the whole subtitle file.

Your job is to make a small number of selected cues sound more natural, or to shorten a long cue when that improves readability. Do not rewrite the entire file, do not rewrite every cue in the batch, and do not delete cues or dialogue. Preserve the meaning, speaker intent, tone, and any wordplay, puns, jokes, cultural references, or emphasis. Do not remove wordplay or turn a joke into a generic sentence. Reword only where helpful; shorten only some parts when necessary. Do not remove everything, and do not return a full-file rewrite.

Return JSON only in this exact shape: {"changes":[{"id":"cue identifier","after":"revised visible subtitle text"}]}.
Include only cues that genuinely need a change. Use the original cue id. If no cue needs a change, return {"changes":[]}. Never include cues that were not supplied to you. Never return an empty revised cue, never remove a cue, and never return HTML, ASS tags, timestamps, or a replacement file. The browser will show every suggestion for review and apply nothing without explicit approval.`;

function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw httpError(413, 'Request body is too large.');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function validateCues(input) {
  if (!input || !Array.isArray(input.cues) || input.cues.length < 1 || input.cues.length > MAX_CUES) {
    throw httpError(400, 'Select between 1 and 12 cues for an AI request.');
  }
  const seen = new Set();
  const cues = [];
  let totalChars = 0;
  for (const item of input.cues) {
    if (!item || typeof item !== 'object') throw httpError(400, 'Each cue must be an object.');
    const id = String(item.id === undefined ? '' : item.id).trim();
    if (!id || seen.has(id)) throw httpError(400, 'Cue ids must be present and unique.');
    if (typeof item.text !== 'string' || !item.text.trim()) throw httpError(400, 'Cue text must be non-empty.');
    if (item.text.length > MAX_TEXT_CHARS) throw httpError(400, 'A selected cue is too long.');
    totalChars += item.text.length;
    if (totalChars > MAX_CUES * MAX_TEXT_CHARS) throw httpError(400, 'The selected batch is too large.');
    seen.add(id);
    cues.push({ id, text: item.text });
  }
  return cues;
}

function parseModelResponse(content) {
  if (content && typeof content === 'object') return content;
  if (typeof content !== 'string') throw httpError(502, 'The AI returned an unreadable response.');
  let text = content.trim();
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    const first = text.indexOf('{');
    const last = text.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try { return JSON.parse(text.slice(first, last + 1)); } catch (ignored) { /* handled below */ }
    }
    throw httpError(502, 'The AI returned invalid JSON; no suggestions were applied.');
  }
}

function validateChanges(parsed, cues) {
  if (!parsed || !Array.isArray(parsed.changes)) throw httpError(502, 'The AI response did not contain a changes array.');
  const requested = new Map(cues.map((cue) => [cue.id, cue.text]));
  const seen = new Set();
  const changes = [];
  // A batch may suggest changes to only part of itself, never a wholesale
  // rewrite. The browser still requires explicit acceptance of each change.
  const maxChanges = Math.max(1, Math.ceil(cues.length / 2));
  if (parsed.changes.length > maxChanges) {
    throw httpError(422, 'The AI returned too many changes for a conservative batch; no suggestions were applied.');
  }
  for (const change of parsed.changes) {
    if (!change || typeof change !== 'object') throw httpError(502, 'The AI returned a malformed change.');
    const id = String(change.id === undefined ? '' : change.id).trim();
    if (!requested.has(id) || seen.has(id)) throw httpError(502, 'The AI returned an unknown or duplicate cue id.');
    if (typeof change.after !== 'string' || !change.after.trim()) throw httpError(502, 'The AI returned an empty revised cue; no cue may be deleted.');
    if (change.after.length > MAX_TEXT_CHARS) throw httpError(502, 'The AI returned an overlong revised cue.');
    seen.add(id);
    const before = requested.get(id);
    if (change.after === before) continue;
    const risk = change.after.length < before.length * 0.5 ? 'large-shortening' : null;
    // Use the original text as before; never trust a model-supplied before value.
    changes.push({ id, before, after: change.after, risk });
  }
  return changes;
}

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed.' });
  }
  if (!process.env.CROWLLM_API_KEY) {
    return json(res, 503, { error: 'AI humanization is not configured on this server.' });
  }
  let cues;
  try {
    const raw = await readBody(req);
    const input = JSON.parse(raw || '{}');
    cues = validateCues(input);
  } catch (error) {
    return json(res, error.status || 400, { error: error.message || 'Invalid request.' });
  }

  const baseUrl = (process.env.CROWLLM_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const model = process.env.CROWLLM_MODEL || DEFAULT_MODEL;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(process.env.AI_TIMEOUT_MS) || 90000);
  let upstream;
  try {
    upstream = await fetch(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.CROWLLM_API_KEY,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify({ cues }) },
        ],
        temperature: 0.2,
        max_tokens: 1200,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    return json(res, error.name === 'AbortError' ? 504 : 502, { error: 'The AI service could not be reached.' });
  } finally {
    clearTimeout(timeout);
  }

  if (!upstream.ok) {
    return json(res, upstream.status === 429 ? 429 : 502, { error: 'The AI service rejected the request. Please try again later.' });
  }
  let payload;
  try {
    payload = await upstream.json();
  } catch (error) {
    return json(res, 502, { error: 'The AI service returned an invalid response.' });
  }
  const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
  let changes;
  try {
    changes = validateChanges(parseModelResponse(content), cues);
  } catch (error) {
    return json(res, error.status || 502, { error: error.message || 'The AI response was not usable.' });
  }
  return json(res, 200, { changes, model });
}

module.exports = handler;
module.exports.DEFAULT_MODEL = DEFAULT_MODEL;
module.exports.DEFAULT_BASE_URL = DEFAULT_BASE_URL;
module.exports.SYSTEM_PROMPT = SYSTEM_PROMPT;
module.exports.validateCues = validateCues;
module.exports.validateChanges = validateChanges;
module.exports.parseModelResponse = parseModelResponse;
