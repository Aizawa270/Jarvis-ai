'use strict';

require('dotenv').config();

const {
  Client,
  Events,
  GatewayIntentBits,
  PermissionsBitField,
} = require('discord.js');

const {
  joinVoiceChannel,
  entersState,
  VoiceConnectionStatus,
} = require('@discordjs/voice');

const {
  askJarvis,
  clearConversation,
} = require('./services/ai');

const {
  startOwnerListening,
} = require('./services/voiceReceiver');

const {
  synthesizeSpeech,
} = require('./services/tts');

const {
  playWav,
  stopPlayback,
} = require('./services/voicePlayer');

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const OWNER_ID = process.env.OWNER_ID;

if (!DISCORD_TOKEN || !OWNER_ID) {
  console.error('[JARVIS] Missing Discord configuration.');
  process.exit(1);
}

// ==========================================
// STATE
// ==========================================

const busyUsers = new Set();

const voiceBusyGuilds = new Set();
const voiceInterruptedGuilds = new Set();

const voiceResponseTokens = new Map();

const voiceConnections = new Map();
const voiceListeningSessions = new Map();

// ==========================================
// DISCORD CLIENT
// ==========================================

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

// ==========================================
// VOICE SESSION MANAGEMENT
// ==========================================

function stopVoiceListening(guildId) {
  const session = voiceListeningSessions.get(guildId);

  if (!session) return false;

  // Invalidate any response currently being generated.
  voiceListeningSessions.delete(guildId);
  voiceResponseTokens.delete(guildId);

  voiceBusyGuilds.delete(guildId);
  voiceInterruptedGuilds.delete(guildId);

  // Stop the receiver.
  session.stop();

  // Stop playback as well.
  const connection = voiceConnections.get(guildId);

  if (connection) {
    stopPlayback(connection);
  }

  return true;
}

// ==========================================
// SPEECH TEXT PREPARATION
// ==========================================

function prepareSpeechText(text) {
  let speech = String(text || '')
    // Fix JARVIS pronunciation.
    .replace(/\bJ[\s.]*A[\s.]*R[\s.]*V[\s.]*I[\s.]*S\b/gi, 'Jarvis')
    .replace(/```[\s\S]*?```/g, 'Code omitted.')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~`>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const maxCharacters = 500;

  if (speech.length <= maxCharacters) {
    return speech;
  }

  const shortened = speech.slice(0, maxCharacters);

  // Prefer ending at a complete sentence.
  const lastSentence = Math.max(
    shortened.lastIndexOf('. '),
    shortened.lastIndexOf('! '),
    shortened.lastIndexOf('? ')
  );

  if (lastSentence >= 250) {
    return shortened.slice(0, lastSentence + 1).trim();
  }

  return shortened.slice(0, 497).trimEnd() + '...';
}

function safeMessageText(text, limit = 1900) {
  const value = String(text || '');

  return value.length > limit
    ? value.slice(0, limit - 20) + '\n\n[Response shortened]'
    : value;
}

// ==========================================
// CURRENT RESPONSE CHECK
// ==========================================

function isCurrentVoiceResponse(
  guildId,
  listeningSession,
  connection,
  responseToken
) {
  return (
    voiceListeningSessions.get(guildId) === listeningSession &&
    voiceConnections.get(guildId) === connection &&
    voiceResponseTokens.get(guildId) === responseToken &&
    connection.state.status === VoiceConnectionStatus.Ready
  );
}

// ==========================================
// BOT READY
// ==========================================

client.once(Events.ClientReady, (readyClient) => {
  console.log('================================');
  console.log('[JARVIS] Successfully connected!');
  console.log(`[JARVIS] Logged in as ${readyClient.user.tag}`);
  console.log('[JARVIS] AI core: Online');
  console.log('[JARVIS] Persistent memory: Online');
  console.log('[JARVIS] Voice connection: Ready');
  console.log('[JARVIS] Speech recognition: Groq Whisper');
  console.log('[JARVIS] Speech generation: Kokoro');
  console.log(`[JARVIS] TTS voice: ${process.env.TTS_VOICE || 'am_adam'}`);
  console.log('[JARVIS] Discord voice playback: Enabled');
  console.log('[JARVIS] Voice interruption: Enabled');
  console.log('[JARVIS] Owner-only mode: Enabled');
  console.log('================================');
});

// ==========================================
// OWNER VOICE STATE CHANGES
// ==========================================

// Stop recognition if the owner leaves or switches channels.
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  if (oldState.id !== OWNER_ID) return;

  if (
    !oldState.channelId ||
    oldState.channelId === newState.channelId
  ) {
    return;
  }

  const connection = voiceConnections.get(oldState.guild.id);

  if (connection?.joinConfig.channelId !== oldState.channelId) {
    return;
  }

  if (stopVoiceListening(oldState.guild.id)) {
    console.log(
      '[JARVIS] Voice recognition stopped because the owner left the channel.'
    );
  }
});

// ==========================================
// MESSAGE HANDLER
// ==========================================

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;
  if (message.author.id !== OWNER_ID) return;
  if (!client.user) return;

  // JARVIS only responds when mentioned.
  if (!message.mentions.users.has(client.user.id)) {
    return;
  }

  const prompt = message.content
    .replace(
      new RegExp(`<@!?${client.user.id}>`, 'g'),
      ''
    )
    .trim();

  if (!prompt) {
    await message.reply({
      content: 'At your service. What do you need?',
      allowedMentions: {
        repliedUser: false,
      },
    });

    return;
  }

  const command = prompt
    .toLowerCase()
    .trim()
    .replace(/[.!?]+$/g, '');

  const guildId = message.guild.id;

  // ==========================================
  // VOICE COMMAND: JOIN
  // ==========================================

  if (command === 'join') {
    const voiceChannel = message.member?.voice?.channel;

    if (!voiceChannel) {
      await message.reply({
        content: 'Please join a voice channel first.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    const existingConnection = voiceConnections.get(guildId);

    if (
      existingConnection &&
      existingConnection.state.status !== VoiceConnectionStatus.Destroyed
    ) {
      if (
        existingConnection.joinConfig.channelId === voiceChannel.id
      ) {
        await message.reply({
          content: 'I am already connected to your voice channel.',
          allowedMentions: {
            repliedUser: false,
          },
        });

        return;
      }

      stopVoiceListening(guildId);
      stopPlayback(existingConnection);

      existingConnection.destroy();
      voiceConnections.delete(guildId);
    }

    const permissions = voiceChannel.permissionsFor(client.user);

    if (
      !permissions ||
      !permissions.has([
        PermissionsBitField.Flags.Connect,
        PermissionsBitField.Flags.Speak,
      ])
    ) {
      await message.reply({
        content: 'I need Connect and Speak permissions in that voice channel.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    let connection;

    try {
      connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId,
        adapterCreator: message.guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false,
      });

      voiceConnections.set(guildId, connection);

      connection.on('error', (error) => {
        console.error(
          '[JARVIS] Voice connection error:',
          error.message
        );
      });

      connection.on(
        VoiceConnectionStatus.Destroyed,
        () => {
          stopVoiceListening(guildId);

          if (voiceConnections.get(guildId) === connection) {
            voiceConnections.delete(guildId);
          }
        }
      );

      await entersState(
        connection,
        VoiceConnectionStatus.Ready,
        15000
      );

      await message.reply({
        content: `Connected to **${voiceChannel.name}**. Use **@JARVIS listen** when you are ready.`,
        allowedMentions: {
          repliedUser: false,
        },
      });

      console.log(
        `[JARVIS] Joined voice channel: ${voiceChannel.name}`
      );

    } catch (error) {
      console.error(
        '[JARVIS] Failed to join voice:',
        error.message
      );

      if (connection) {
        stopVoiceListening(guildId);
        stopPlayback(connection);
        connection.destroy();
      }

      voiceConnections.delete(guildId);

      await message.reply({
        content: 'I could not connect to that voice channel. Please try again.',
        allowedMentions: {
          repliedUser: false,
        },
      }).catch(() => {});
    }

    return;
  }

  // ==========================================
  // VOICE COMMAND: START LISTENING
  // ==========================================

  if (
    command === 'listen' ||
    command === 'start listening'
  ) {
    const connection = voiceConnections.get(guildId);
    const ownerVoiceChannel = message.member?.voice?.channel;

    if (
      !connection ||
      connection.state.status === VoiceConnectionStatus.Destroyed
    ) {
      await message.reply({
        content: 'I am not connected to a voice channel. Use **@JARVIS join** first.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    if (
      !ownerVoiceChannel ||
      connection.joinConfig.channelId !== ownerVoiceChannel.id
    ) {
      await message.reply({
        content: 'Please join the same voice channel as me before activating listening.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    if (connection.state.status !== VoiceConnectionStatus.Ready) {
      await message.reply({
        content: 'My voice connection is not ready yet. Please try again.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    if (voiceListeningSessions.has(guildId)) {
      await message.reply({
        content: 'Voice recognition is already active. Use **@JARVIS stop listening** to turn it off.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    try {
      let listeningSession;

      listeningSession = startOwnerListening({
        connection,
        ownerId: OWNER_ID,

        // ======================================
        // OWNER SPEECH DETECTED
        // ======================================

        onSpeechStart: () => {
          if (
            voiceListeningSessions.get(guildId) !== listeningSession
          ) {
            return;
          }

          // Interrupt active JARVIS playback immediately.
          const stopped = stopPlayback(connection);

          if (stopped) {
            voiceInterruptedGuilds.add(guildId);

            console.log(
              '[JARVIS] Owner interrupted voice playback.'
            );
          }
        },

        // ======================================
        // OWNER SPEECH TRANSCRIBED
        // ======================================

        onTranscript: async (transcript) => {
          if (
            voiceListeningSessions.get(guildId) !== listeningSession
          ) {
            return;
          }

          // Check whether this transcript follows an interruption.
          const interrupted = voiceInterruptedGuilds.delete(guildId);

          if (
            voiceBusyGuilds.has(guildId) &&
            !interrupted
          ) {
            return;
          }

          // An interrupted response must not block the new request.
          if (interrupted) {
            voiceBusyGuilds.delete(guildId);
          }

          // Create a unique identity for this response.
          const responseToken = Symbol('voice-response');

          voiceResponseTokens.set(guildId, responseToken);
          voiceBusyGuilds.add(guildId);

          const isCurrentResponse = () => {
            return isCurrentVoiceResponse(
              guildId,
              listeningSession,
              connection,
              responseToken
            );
          };

          const recognized = safeMessageText(transcript, 1700);

          try {
            // Display recognized speech in the text channel.
            await message.channel.send({
              content: `**Recognized speech:**\n${recognized}`,
              allowedMentions: {
                parse: [],
              },
            });

            if (!isCurrentResponse()) {
              return;
            }

            if (busyUsers.has(OWNER_ID)) {
              await message.channel.send({
                content: 'I am still processing your previous request. Please try again shortly.',
                allowedMentions: {
                  parse: [],
                },
              });

              return;
            }

            // ==================================
            // AI RESPONSE
            // ==================================

            busyUsers.add(OWNER_ID);

            let response;

            try {
              console.log('[JARVIS] Processing owner speech.');

              await message.channel.sendTyping();

              response = await askJarvis(
                OWNER_ID,
                transcript
              );

            } finally {
              // Release the AI lock once generation completes.
              // Playback does not need to hold this lock.
              busyUsers.delete(OWNER_ID);
            }

            if (!isCurrentResponse()) {
              return;
            }

            const safeResponse = safeMessageText(response);

            // Display the AI response in the text channel.
            await message.channel.send({
              content: `**JARVIS:**\n${safeResponse}`,
              allowedMentions: {
                parse: [],
              },
            });

            if (!isCurrentResponse()) {
              return;
            }

            // ==================================
            // PREPARE SPEECH
            // ==================================

            const speechText = prepareSpeechText(response);

            if (!speechText) {
              console.log('[JARVIS] No text available for speech.');
              return;
            }

            console.log('[JARVIS] Generating Adam voice.');

            const audio = await synthesizeSpeech(speechText);

            // The owner may have stopped listening or disconnected.
            if (!isCurrentResponse()) {
              return;
            }

            // ==================================
            // PLAY VOICE
            // ==================================

            console.log('[JARVIS] Playing Adam voice in Discord.');

            await playWav(connection, audio.buffer);

            // If the owner interrupted playback, playWav resolves
            // immediately and the receiver can process the new request.

          } catch (error) {
            console.error(
              '[JARVIS] Voice response error:',
              error.message
            );

            if (isCurrentResponse()) {
              await message.channel.send({
                content: 'I encountered an issue generating or playing my voice response. Please check my PM2 logs.',
                allowedMentions: {
                  parse: [],
                },
              }).catch(() => {});
            }

          } finally {
            // Only the response that owns this token can clear the lock.
            // An older interrupted response cannot unlock a newer one.
            if (
              voiceResponseTokens.get(guildId) === responseToken
            ) {
              voiceResponseTokens.delete(guildId);
              voiceBusyGuilds.delete(guildId);
            }
          }
        },

        // ======================================
        // VOICE ERRORS
        // ======================================

        onError: (error) => {
          console.error(
            '[JARVIS] Voice transcription error:',
            error.message
          );
        },
      });

      voiceListeningSessions.set(
        guildId,
        listeningSession
      );

      await message.reply({
        content: 'Voice recognition is active. I process only your audio. Speak naturally and I will respond through Adam. You can interrupt me while I am speaking. Use **@JARVIS stop listening** when you are done.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      console.log('[JARVIS] Owner voice recognition activated.');

    } catch (error) {
      console.error(
        '[JARVIS] Could not activate voice recognition:',
        error.message
      );

      await message.reply({
        content: 'I could not start voice recognition. Check my configuration and PM2 logs.',
        allowedMentions: {
          repliedUser: false,
        },
      });
    }

    return;
  }

  // ==========================================
  // VOICE COMMAND: STOP LISTENING
  // ==========================================

  if (
    command === 'stop listening' ||
    command === 'stop voice recognition'
  ) {
    const stopped = stopVoiceListening(guildId);

    await message.reply({
      content: stopped
        ? 'Voice recognition stopped. I am no longer subscribing to your audio.'
        : 'Voice recognition is not active.',
      allowedMentions: {
        repliedUser: false,
      },
    });

    if (stopped) {
      console.log('[JARVIS] Owner voice recognition stopped.');
    }

    return;
  }

  // ==========================================
  // VOICE COMMAND: LEAVE
  // ==========================================

  if (command === 'leave') {
    const connection = voiceConnections.get(guildId);

    if (!connection) {
      await message.reply({
        content: 'I am not connected to a voice channel.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    stopVoiceListening(guildId);
    stopPlayback(connection);

    connection.destroy();
    voiceConnections.delete(guildId);

    await message.reply({
      content: 'Disconnected from the voice channel. Voice recognition has been stopped.',
      allowedMentions: {
        repliedUser: false,
      },
    });

    console.log('[JARVIS] Left voice channel.');

    return;
  }

  // ==========================================
  // MEMORY COMMAND: CLEAR CONVERSATION
  // ==========================================

  if (
    command === 'clear conversation' ||
    command === 'forget conversation' ||
    command === 'reset conversation' ||
    command === 'clear our chat' ||
    command === 'forget our chat'
  ) {
    if (busyUsers.has(message.author.id)) {
      await message.reply({
        content: 'Please wait until I finish processing your previous request.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    const deleted = clearConversation(message.author.id);

    await message.reply({
      content: deleted > 0
        ? 'Conversation history cleared.'
        : 'There was no saved conversation history to clear.',
      allowedMentions: {
        repliedUser: false,
      },
    });

    return;
  }

  // ==========================================
  // AI TEXT CONVERSATION
  // ==========================================

  if (busyUsers.has(message.author.id)) {
    await message.reply({
      content: 'One moment, please. I am processing your previous request.',
      allowedMentions: {
        repliedUser: false,
      },
    });

    return;
  }

  busyUsers.add(message.author.id);

  try {
    await message.channel.sendTyping();

    const response = await askJarvis(
      message.author.id,
      prompt
    );

    await message.reply({
      content: safeMessageText(response),
      allowedMentions: {
        repliedUser: false,
      },
    });

  } catch (error) {
    console.error('[JARVIS] Message error:', error.message);

    await message.reply({
      content: 'I encountered an issue processing that request. Please try again shortly.',
      allowedMentions: {
        repliedUser: false,
      },
    }).catch(() => {});

  } finally {
    busyUsers.delete(message.author.id);
  }
});

// ==========================================
// LOGIN
// ==========================================

client.login(DISCORD_TOKEN).catch((error) => {
  console.error('[JARVIS] Discord login failed:', error.message);
  process.exit(1);
});