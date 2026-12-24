
'use strict';

const API_BASE = 'https://api.tts.ai';

const API_KEY = process.env.TTS_API_KEY;
const MODEL = process.env.TTS_MODEL || 'kokoro';
const VOICE = process.env.TTS_VOICE || 'am_adam';

const MAX_CHARACTERS = 500;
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
      `TTS.ai returned an invalid response (${response.status}).`
    );
  }

  if (!response.ok) {
    throw new Error(
      data.error ||
      data.message ||
      `TTS.ai API error: ${response.status}`
    );
  }

  return data;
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
      `Text exceeds the ${MAX_CHARACTERS}-character test limit.`
    );
  }

  // Submit speech generation job.
  const job = await requestJson(
    `${API_BASE}/v1/tts/`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        voice: VOICE,
        text,
      }),
    }
  );

  if (!job.uuid) {
    throw new Error('TTS.ai did not return a job UUID.');
  }

  const startedAt = Date.now();

  // Wait for generation.
  while (Date.now() - startedAt < MAX_WAIT_MS) {
    await sleep(POLL_INTERVAL_MS);

    const result = await requestJson(
      `${API_BASE}/v1/speech/results/?uuid=${encodeURIComponent(job.uuid)}`,
      {
        headers: {
          'Authorization': `Bearer ${API_KEY}`,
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
      throw new Error('TTS.ai completed without an audio URL.');
    }

    // Only download audio from the official TTS.ai host.
    const audioUrl = new URL(result.result_url);

    if (
      audioUrl.protocol !== 'https:' ||
      audioUrl.hostname !== 'api.tts.ai'
    ) {
      throw new Error('TTS.ai returned an unexpected audio URL.');
    }

    const audioResponse = await fetch(audioUrl, {
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });

    if (!audioResponse.ok) {
      throw new Error(
        `Audio download failed: ${audioResponse.status}`
      );
    }

    const contentType =
      audioResponse.headers.get('content-type') || '';

    if (
      !contentType.includes('audio/') &&
      !contentType.includes('application/octet-stream')
    ) {
      throw new Error('TTS.ai did not return an audio file.');
    }

    const audioBuffer = Buffer.from(
      await audioResponse.arrayBuffer()
    );

    if (!audioBuffer.length) {
      throw new Error('The generated audio is empty.');
    }

    return {
      buffer: audioBuffer,
      contentType,
    };
  }

  throw new Error('Adam speech generation timed out.');
}

module.exports = {
  synthesizeSpeech,
};
