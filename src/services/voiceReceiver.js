
'use strict';

const Groq = require('groq-sdk');
const prism = require('prism-media');
const { spawn } = require('node:child_process');
const { EndBehaviorType } = require('@discordjs/voice');

const MAX_SPEECH_MS = 12000;
const SILENCE_MS = 800;
const MAX_WAV_BYTES = 2 * 1024 * 1024;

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

    ffmpeg.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') {
        fail(error);
      }
    });

    ffmpeg.stderr.on('data', (chunk) => {
      if (stderr.length < 3000) {
        stderr += chunk.toString('utf8').slice(
          0,
          3000 - stderr.length
        );
      }
    });

    ffmpeg.stdout.on('data', (chunk) => {
      if (settled) return;

      totalBytes += chunk.length;

      if (totalBytes > MAX_WAV_BYTES) {
        fail(
          new Error('The captured audio exceeded the size limit.')
        );
        return;
      }

      chunks.push(chunk);
    });

    ffmpeg.once('close', (code) => {
      if (settled) return;

      settled = true;

      clearTimer();
      removeAbortListener();

      if (code !== 0) {
        reject(
          new Error(
            `FFmpeg exited with code ${code}: ${stderr.trim()}`
          )
        );
        return;
      }

      const wavBuffer = Buffer.concat(chunks);

      if (wavBuffer.length < 1000) {
        const error = new Error(
          'No usable speech audio was captured.'
        );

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

    // Limit each utterance to 12 seconds.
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
    throw new Error('GROQ_API_KEY is missing from the environment.');
  }

  if (!process.env.GROQ_STT_MODEL) {
    throw new Error('GROQ_STT_MODEL is missing from the environment.');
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

    // This lock covers capture and transcription only.
    // It does NOT cover the AI response or TTS playback.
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

      if (!active || controller.signal.aborted) {
        return;
      }

      const file = new File(
        [wavBuffer],
        'jarvis-voice.wav',
        {
          type: 'audio/wav',
        }
      );

      const result = await groq.audio.transcriptions.create({
        file,
        model: process.env.GROQ_STT_MODEL,
        response_format: 'json',
        temperature: 0,
      }, {
        signal: controller.signal,
      });

      if (!active || controller.signal.aborted) {
        return;
      }

      transcript = String(result?.text || '').trim();

    } catch (error) {
      reportError(error);

    } finally {
      if (activeController === controller) {
        activeController = null;
      }

      activeOpusStream = null;
      processing = false;
    }

    // Deliver the transcript without holding the processing lock.
    // This lets the receiver capture an interruption during playback.
    if (active && transcript) {
      Promise.resolve()
        .then(() => onTranscript(transcript))
        .catch(reportError);
    }
  }

  function onSpeakingStart(speakingUserId) {
    // Only the configured owner can trigger this listener.
    if (!active || speakingUserId !== ownerId) {
      return;
    }

    // Stop current JARVIS audio immediately when the owner speaks.
    if (typeof onSpeechStart === 'function') {
      try {
        onSpeechStart();
      } catch (error) {
        reportError(error);
      }
    }

    if (processing) {
      return;
    }

    void processOwnerSpeech();
  }

  connection.receiver.speaking.on(
    'start',
    onSpeakingStart
  );

  return {
    stop() {
      if (!active) return;

      active = false;

      connection.receiver.speaking.off(
        'start',
        onSpeakingStart
      );

      if (activeController) {
        activeController.abort();
      }

      if (
        activeOpusStream &&
        !activeOpusStream.destroyed
      ) {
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
