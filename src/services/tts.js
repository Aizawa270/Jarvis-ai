
'use strict';

const API_BASE = 'https://api.tts.ai';

const API_KEY = process.env.TTS_API_KEY;
const MODEL = process.env.TTS_MODEL || 'kokoro';
const VOICE = process.env.TTS_VOICE || 'am_adam';

const MAX_CHARACTERS = 500;
const MAX_AUDIO_BYTES = 12 * 1024 * 1024;

const POLL_INTERVAL_MS = 1500;
const MAX_WAIT_MS = 90000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(20000),
  });

  const raw = await response.text();

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(
      `TTS.ai returned invalid JSON (HTTP ${response.status}).`
    );
  }

  if (!response.ok) {
    throw new Error(
      data.error ||
      data.message ||
      `TTS.ai API error: HTTP ${response.status}`
    );
  }

  return data;
}

function validateAudioUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error('TTS.ai returned an invalid audio URL.');
  }

  if (url.protocol !== 'https:') {
    throw new Error('TTS.ai audio URL must use HTTPS.');
  }

  if (url.username || url.password) {
    throw new Error('TTS.ai returned an unsafe audio URL.');
  }

  if (url.port && url.port !== '443') {
    throw new Error('TTS.ai returned an unexpected audio port.');
  }

  return url;
}

async function downloadAudio(audioUrl) {
  const response = await fetch(audioUrl, {
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });

  if (!response.ok) {
    throw new Error(
      `Audio download failed: HTTP ${response.status}`
    );
  }

  const contentType =
    response.headers.get('content-type') || '';

  if (
    !contentType.includes('audio/') &&
    !contentType.includes('application/octet-stream')
  ) {
    throw new Error(
      `Unexpected audio content type: ${contentType || 'unknown'}`
    );
  }

  const declaredSize = Number(
    response.headers.get('content-length') || 0
  );

  if (declaredSize > MAX_AUDIO_BYTES) {
    throw new Error('Generated audio exceeds the 12 MB limit.');
  }

  const chunks = [];
  let totalSize = 0;

  if (!response.body) {
    throw new Error('Audio response has no readable body.');
  }

  for await (const chunk of response.body) {
    totalSize += chunk.length;

    if (totalSize > MAX_AUDIO_BYTES) {
      throw new Error('Generated audio exceeds the 12 MB limit.');
    }

    chunks.push(Buffer.from(chunk));
  }

  if (!totalSize) {
    throw new Error('Generated audio is empty.');
  }

  return {
    buffer: Buffer.concat(chunks),
    contentType,
  };
}

async function synthesizeSpeech(text) {
  if (!API_KEY) {
    throw new Error('TTS_API_KEY is missing.');
  }

  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('No text was provided for speech generation.');
  }

  text = text.trim();

  if (text.length > MAX_CHARACTERS) {
    throw new Error(
      `Text exceeds the ${MAX_CHARACTERS}-character limit.`
    );
  }

  // 1. Submit the generation request.
  const job = await requestJson(
    `${API_BASE}/v1/tts/`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        voice: VOICE,
        language: 'en',
        text,
      }),
    }
  );

  if (!job.uuid) {
    throw new Error('TTS.ai did not return a job UUID.');
  }

  console.log('[TTS] Job submitted:', job.uuid);

  // 2. Poll until generation completes.
  const startedAt = Date.now();

  while (Date.now() - startedAt < MAX_WAIT_MS) {
    await sleep(POLL_INTERVAL_MS);

    const result = await requestJson(
      `${API_BASE}/v1/speech/results/?uuid=${encodeURIComponent(job.uuid)}`,
      {
        headers: {
          Authorization: `Bearer ${API_KEY}`,
        },
      }
    );

    if (result.status === 'failed') {
      throw new Error(
        result.error || 'Adam speech generation failed.'
      );
    }

    if (result.status !== 'completed') {
      continue;
    }

    if (!result.result_url) {
      throw new Error(
        'TTS.ai completed without returning an audio URL.'
      );
    }

    // 3. Validate and download the returned audio.
    const audioUrl = validateAudioUrl(result.result_url);

    console.log('[TTS] Audio host:', audioUrl.hostname);

    const audio = await downloadAudio(audioUrl);

    console.log(
      '[TTS] Audio downloaded:',
      audio.buffer.length,
      'bytes'
    );

    return audio;
  }

  throw new Error('Adam speech generation timed out.');
}

module.exports = {
  synthesizeSpeech,
};
