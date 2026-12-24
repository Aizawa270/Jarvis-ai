
'use strict';

const { spawn } = require('node:child_process');

const {
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  StreamType,
  NoSubscriberBehavior,
  entersState,
} = require('@discordjs/voice');

const MAX_AUDIO_BYTES = 12 * 1024 * 1024;
const PLAYBACK_TIMEOUT_MS = 60000;

// Tracks the current playback for each Discord voice connection.
const activePlaybacks = new WeakMap();

function stopPlayback(connection) {
  if (!connection || typeof connection !== 'object') {
    return false;
  }

  const playback = activePlaybacks.get(connection);

  if (!playback) {
    return false;
  }

  playback.stop();
  return true;
}

async function playWav(connection, audioBuffer) {
  if (!connection) {
    throw new Error('A Discord voice connection is required.');
  }

  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw new Error('Invalid or empty audio buffer.');
  }

  if (audioBuffer.length > MAX_AUDIO_BYTES) {
    throw new Error('Audio exceeds the 12 MB playback limit.');
  }

  // Verify WAV headers.
  if (
    audioBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    audioBuffer.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('The supplied audio is not a valid WAV file.');
  }

  // Prevent overlapping playback on the same connection.
  stopPlayback(connection);

  await entersState(
    connection,
    VoiceConnectionStatus.Ready,
    10000
  );

  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    let ffmpegClosed = false;
    let stderr = '';
    let subscription = null;
    let control = null;

    const ffmpeg = spawn('ffmpeg', [
      '-hide_banner',
      '-loglevel', 'error',
      '-threads', '1',
      '-i', 'pipe:0',
      '-vn',
      '-acodec', 'pcm_s16le',
      '-ar', '48000',
      '-ac', '2',
      '-f', 's16le',
      'pipe:1',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Stop,
      },
    });

    const timeout = setTimeout(() => {
      finish(new Error('Discord audio playback timed out.'));
    }, PLAYBACK_TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timeout);

      player.removeAllListeners();

      if (player.state.status !== AudioPlayerStatus.Idle) {
        player.stop(true);
      }

      if (subscription) {
        subscription.unsubscribe();
        subscription = null;
      }

      if (!ffmpegClosed && !ffmpeg.killed) {
        ffmpeg.kill('SIGKILL');
      }
    }

    function finish(error = null, interrupted = false) {
      if (settled) return;

      settled = true;

      if (
        control &&
        activePlaybacks.get(connection) === control
      ) {
        activePlaybacks.delete(connection);
      }

      cleanup();

      if (error) {
        reject(error);
      } else {
        resolve(interrupted);
      }
    }

    // Register the playback so the receiver can interrupt it.
    control = {
      stop() {
        finish(null, true);
      },

      isPlaying() {
        return started && !settled;
      },
    };

    activePlaybacks.set(connection, control);

    ffmpeg.once('error', (error) => {
      finish(new Error(`FFmpeg error: ${error.message}`));
    });

    ffmpeg.stderr.on('data', (chunk) => {
      if (stderr.length < 3000) {
        stderr += chunk.toString('utf8').slice(
          0,
          3000 - stderr.length
        );
      }
    });

    ffmpeg.stdout.once('error', (error) => {
      finish(new Error(`FFmpeg audio stream error: ${error.message}`));
    });

    ffmpeg.stdin.once('error', (error) => {
      if (error.code !== 'EPIPE') {
        finish(new Error(`FFmpeg input error: ${error.message}`));
      }
    });

    ffmpeg.once('close', (code) => {
      ffmpegClosed = true;

      if (code !== 0 && !settled) {
        finish(
          new Error(
            `FFmpeg exited with code ${code}: ${stderr.trim()}`
          )
        );
      }
    });

    player.on('error', (error) => {
      finish(
        new Error(`Discord audio player error: ${error.message}`)
      );
    });

    player.on('stateChange', (oldState, newState) => {
      if (newState.status === AudioPlayerStatus.Playing) {
        started = true;
        console.log('[JARVIS] Voice playback started.');
      }

      if (
        started &&
        newState.status === AudioPlayerStatus.Idle
      ) {
        console.log('[JARVIS] Voice playback completed.');
        finish();
      }
    });

    try {
      const resource = createAudioResource(
        ffmpeg.stdout,
        {
          inputType: StreamType.Raw,
        }
      );

      subscription = connection.subscribe(player);

      if (!subscription) {
        throw new Error(
          'Could not subscribe the audio player to Discord.'
        );
      }

      player.play(resource);

      // Process audio in memory. No WAV file is saved.
      ffmpeg.stdin.end(audioBuffer);

    } catch (error) {
      finish(error);
    }
  });
}

module.exports = {
  playWav,
  stopPlayback,
};
