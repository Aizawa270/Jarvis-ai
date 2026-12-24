
'use strict';

const Groq = require('groq-sdk');
const prism = require('prism-media');
const { spawn } = require('node:child_process');
const { EndBehaviorType } = require('@discordjs/voice');

const MAX_SPEECH_MS = 12000;
const SILENCE_MS = 800;
const MAX_WAV_BYTES = 2 * 1024 * 1024;

const MIN_AUDIO_SECONDS = 0.35;
const MIN_AUDIO_RMS = 120;
const MAX_NO_SPEECH_PROBABILITY = 0.65;
const MIN_AVERAGE_LOG_PROBABILITY = -1.0;
const DUPLICATE_WINDOW_MS = 2000;

function getWavStats(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
    return null;
  }

  if (
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    return null;
  }

  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  let byteRate = 32000;

  while (offset + 8 <= buffer.length) {
    const chunkName = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;

    if (chunkName === 'fmt ' && chunkSize >= 16) {
      byteRate = buffer.readUInt32LE(chunkStart + 8);
    }

    if (chunkName === 'data') {
      dataOffset = chunkStart;
      dataSize = Math.min(chunkSize, buffer.length - chunkStart);
      break;
    }

    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataSize < 2 || byteRate <= 0) {
    return null;
  }

  const duration = dataSize / byteRate;
  const sampleCount = Math.floor(dataSize / 2);

  if (sampleCount < 1) {
    return null;
  }

  let sumSquares = 0;

  for (let i = 0; i < sampleCount; i++) {
    const sample = buffer.readInt16LE(dataOffset + i * 2);
    sumSquares += sample * sample;
  }

  const rms = Math.sqrt(sumSquares / sampleCount);

  return { duration, rms };
}

function isReliableTranscription(result) {
  const segments = Array.isArray(result?.segments)
    ? result.segments
    : [];

  if (segments.length === 0) {
    return true;
  }

  const noSpeechValues = segments
    .map(segment => Number(segment.no_speech_prob))
    .filter(Number.isFinite);

  if (
    noSpeechValues.length > 0 &&
    noSpeechValues.every(
      value => value >= MAX_NO_SPEECH_PROBABILITY
    )
  ) {
    return false;
  }

  const logProbValues = segments
    .map(segment => Number(segment.avg_logprob))
    .filter(Number.isFinite);

  if (
    logProbValues.length > 0 &&
    logProbValues.every(
      value => value < MIN_AVERAGE_LOG_PROBABILITY
    )
  ) {
    return false;
  }

  return true;
}

function captureWav(opusStream, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = '';
    let maxTimer = null;
    let totalBytes = 0;

    const chunks = [];

    const decoder = new prism.opus.Decoder({
      frameSize: 960,
      channels: 2,
      rate: 48000,
    });

    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel', 'error',
      '-threads', '1',
      '-f', 's16le',
      '-ar', '48000',
      '-ac', '2',
      '-i', 'pipe:0',
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-c:a', 'pcm_s16le',
      '-f', 'wav',
      'pipe:1',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    function removeAbortListener() {
      signal.removeEventListener('abort', onAbort);
    }

    function clearTimer() {
      if (maxTimer) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
    }

    function fail(error) {
      if (settled) return;

      settled = true;

      clearTimer();
      removeAbortListener();

      opusStream.unpipe(decoder);

      if (!opusStream.destroyed) {
        opusStream.destroy();
      }

      if (!decoder.destroyed) {
        decoder.destroy();
      }

      if (!ffmpeg.killed) {
        ffmpeg.kill('SIGKILL');
      }

      reject(error);
    }

    function onAbort() {
      const error = new Error('Voice capture was cancelled.');
      error.name = 'AbortError';
      fail(error);
    }

    signal.addEventListener('abort', onAbort, { once: true });

    ffmpeg.once('error', fail);
    opusStream.once('error', fail);
    decoder.once('error', fail);
    ffmpeg.stdout.once('error', fail);

    ffmpeg.stdin.on('error', error => {
      if (error.code !== 'EPIPE') {
        fail(error);
      }
    });

    ffmpeg.stderr.on('data', chunk => {
      if (stderr.length < 3000) {
        stderr += chunk.toString('utf8').slice(
          0,
          3000 - stderr.length
        );
      }
    });

    ffmpeg.stdout.on('data', chunk => {
      if (settled) return;

      totalBytes += chunk.length;

      if (totalBytes > MAX_WAV_BYTES) {
        fail(new Error('Captured audio exceeded the size limit.'));
        return;
      }

      chunks.push(chunk);
    });

    ffmpeg.once('close', code => {
      if (settled) return;

      settled = true;

      clearTimer();
      removeAbortListener();

      if (code !== 0) {
        reject(new Error(
          `FFmpeg exited with code ${code}: ${stderr.trim()}`
        ));
        return;
      }

      const wavBuffer = Buffer.concat(chunks);

      if (wavBuffer.length < 1000) {
        const error = new Error('No usable speech audio was captured.');
        error.code = 'NO_AUDIO';
        reject(error);
        return;
      }

      resolve(wavBuffer);
    });

    opusStream.once('end', clearTimer);

    opusStream.once('close', () => {
      if (
        !settled &&
        !decoder.destroyed &&
        !decoder.writableEnded
      ) {
        decoder.end();
      }
    });

    opusStream.pipe(decoder);
    decoder.pipe(ffmpeg.stdin);

    maxTimer = setTimeout(() => {
      if (settled) return;

      opusStream.unpipe(decoder);

      if (!opusStream.destroyed) {
        opusStream.destroy();
      }

      if (!decoder.destroyed && !decoder.writableEnded) {
        decoder.end();
      }
    }, MAX_SPEECH_MS);

    if (signal.aborted) {
      onAbort();
    }
  });
}

function startOwnerListening({
  connection,
  ownerId,
  onTranscript,
  onSpeechStart,
  onError,
}) {
  if (!connection) {
    throw new Error('A voice connection is required.');
  }

  if (!ownerId) {
    throw new Error('An owner ID is required.');
  }

  if (typeof onTranscript !== 'function') {
    throw new Error('A transcript callback is required.');
  }

  if (!process.env.GROQ_API_KEY) {
    throw new Error('GROQ_API_KEY is missing.');
  }

  if (!process.env.GROQ_STT_MODEL) {
    throw new Error('GROQ_STT_MODEL is missing.');
  }

  if (typeof File !== 'function') {
    throw new Error('This Node.js version does not provide the File API.');
  }

  const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY,
    timeout: 30000,
    maxRetries: 0,
  });

  let active = true;
  let processing = false;
  let activeController = null;
  let activeOpusStream = null;

  let lastTranscript = '';
  let lastTranscriptTime = 0;

  function reportError(error) {
    if (
      !active ||
      error?.name === 'AbortError' ||
      error?.code === 'NO_AUDIO'
    ) {
      return;
    }

    if (typeof onError === 'function') {
      try {
        onError(error);
      } catch (callbackError) {
        console.error(
          '[JARVIS] Voice error callback failed:',
          callbackError.message
        );
      }
    }
  }

  async function processOwnerSpeech() {
    if (!active || processing) return;

    processing = true;

    const controller = new AbortController();
    activeController = controller;

    let transcript = '';

    try {
      const opusStream = connection.receiver.subscribe(ownerId, {
        end: {
          behavior: EndBehaviorType.AfterSilence,
          duration: SILENCE_MS,
        },
      });

      activeOpusStream = opusStream;

      const wavBuffer = await captureWav(
        opusStream,
        controller.signal
      );

      if (!active || controller.signal.aborted) return;

      const audioStats = getWavStats(wavBuffer);

      if (
        !audioStats ||
        audioStats.duration < MIN_AUDIO_SECONDS ||
        audioStats.rms < MIN_AUDIO_RMS
      ) {
        console.log('[JARVIS] Ignored low-quality or very short audio.');
        return;
      }

      const file = new File(
        [wavBuffer],
        'jarvis-voice.wav',
        { type: 'audio/wav' }
      );

      const result = await groq.audio.transcriptions.create({
        file,
        model: process.env.GROQ_STT_MODEL,
        language: 'en',
        prompt: 'Transcribe spoken English only. Do not translate. Do not invent words. If there is no clear English speech, return an empty transcript.',
        response_format: 'verbose_json',
        temperature: 0,
      }, {
        signal: controller.signal,
      });

      if (!active || controller.signal.aborted) return;

      if (!isReliableTranscription(result)) {
        console.log('[JARVIS] Ignored an unreliable transcription.');
        return;
      }

      transcript = String(result?.text || '')
        .replace(/\s+/g, ' ')
        .trim();

      if (!transcript || !/[a-zA-Z]/.test(transcript)) {
        return;
      }

      const normalized = transcript.toLowerCase();
      const now = Date.now();

      if (
        normalized === lastTranscript &&
        now - lastTranscriptTime < DUPLICATE_WINDOW_MS
      ) {
        console.log('[JARVIS] Ignored duplicate transcription.');
        return;
      }

      lastTranscript = normalized;
      lastTranscriptTime = now;

    } catch (error) {
      reportError(error);

    } finally {
      if (activeController === controller) {
        activeController = null;
      }

      activeOpusStream = null;
      processing = false;
    }

    if (active && transcript) {
      Promise.resolve()
        .then(() => onTranscript(transcript))
        .catch(reportError);
    }
  }

  function onSpeakingStart(speakingUserId) {
    if (!active || speakingUserId !== ownerId) {
      return;
    }

    if (typeof onSpeechStart === 'function') {
      try {
        onSpeechStart();
      } catch (error) {
        reportError(error);
      }
    }

    if (processing) return;

    void processOwnerSpeech();
  }

  connection.receiver.speaking.on('start', onSpeakingStart);

  return {
    stop() {
      if (!active) return;

      active = false;

      connection.receiver.speaking.off('start', onSpeakingStart);

      if (activeController) {
        activeController.abort();
      }

      if (activeOpusStream && !activeOpusStream.destroyed) {
        activeOpusStream.destroy();
      }
    },

    isActive() {
      return active;
    },
  };
}

module.exports = {
  startOwnerListening,
};
