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
} = require('./services/voicePlayer');

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const OWNER_ID = process.env.OWNER_ID;

if (!DISCORD_TOKEN || !OWNER_ID) {
  console.error('[JARVIS] Missing Discord configuration.');
  process.exit(1);
}

const busyUsers = new Set();
const voiceBusyGuilds = new Set();

const voiceConnections = new Map();
const voiceListeningSessions = new Map();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
  ],
});

function stopVoiceListening(guildId) {
  const session = voiceListeningSessions.get(guildId);

  if (!session) return false;

  voiceListeningSessions.delete(guildId);
  session.stop();

  return true;
}

// Converts AI responses into cleaner text for Kokoro TTS.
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
  console.log('[JARVIS] Owner-only mode: Enabled');
  console.log('================================');
});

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

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;
  if (message.author.id !== OWNER_ID) return;
  if (!client.user) return;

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

    const existingConnection = voiceConnections.get(
      message.guild.id
    );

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

      stopVoiceListening(message.guild.id);
      existingConnection.destroy();
      voiceConnections.delete(message.guild.id);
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
        guildId: message.guild.id,
        adapterCreator: message.guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false,
      });

      voiceConnections.set(message.guild.id, connection);

      connection.on('error', (error) => {
        console.error(
          '[JARVIS] Voice connection error:',
          error.message
        );
      });

      connection.on(
        VoiceConnectionStatus.Destroyed,
        () => {
          stopVoiceListening(message.guild.id);

          if (
            voiceConnections.get(message.guild.id) === connection
          ) {
            voiceConnections.delete(message.guild.id);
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
        connection.destroy();
      }

      voiceConnections.delete(message.guild.id);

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
    const connection = voiceConnections.get(message.guild.id);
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

    if (voiceListeningSessions.has(message.guild.id)) {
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

        onTranscript: async (transcript) => {
          // Make sure this is still the active listening session.
          if (
            voiceListeningSessions.get(message.guild.id) !== listeningSession
          ) {
            return;
          }

          if (voiceBusyGuilds.has(message.guild.id)) {
            return;
          }

          voiceBusyGuilds.add(message.guild.id);

          const recognized = safeMessageText(transcript, 1700);

          try {
            await message.channel.send({
              content: `**Recognized speech:**\n${recognized}`,
              allowedMentions: {
                parse: [],
              },
            });

            if (busyUsers.has(OWNER_ID)) {
              await message.channel.send(
                'I am still processing your previous request. Please try again shortly.'
              );

              return;
            }

            busyUsers.add(OWNER_ID);

            try {
              console.log('[JARVIS] Processing owner speech.');

              await message.channel.sendTyping();

              const response = await askJarvis(
                OWNER_ID,
                transcript
              );

              const safeResponse = safeMessageText(response);

              // Show the AI response in the text channel too.
              await message.channel.send({
                content: `**JARVIS:**\n${safeResponse}`,
                allowedMentions: {
                  parse: [],
                },
              });

              // The owner may have stopped listening while AI was responding.
              if (
                voiceListeningSessions.get(message.guild.id) !== listeningSession
              ) {
                return;
              }

              const activeConnection = voiceConnections.get(
                message.guild.id
              );

              if (
                activeConnection !== connection ||
                connection.state.status !== VoiceConnectionStatus.Ready
              ) {
                return;
              }

              const speechText = prepareSpeechText(response);

              if (!speechText) {
                console.log('[JARVIS] No text available for speech.');
                return;
              }

              console.log('[JARVIS] Generating Adam voice.');

              const audio = await synthesizeSpeech(speechText);

              // Check again in case the connection or listening session changed.
              if (
                voiceListeningSessions.get(message.guild.id) !== listeningSession ||
                voiceConnections.get(message.guild.id) !== connection ||
                connection.state.status !== VoiceConnectionStatus.Ready
              ) {
                return;
              }

              console.log('[JARVIS] Playing Adam voice in Discord.');

              await playWav(connection, audio.buffer);

            } finally {
              busyUsers.delete(OWNER_ID);
            }

          } catch (error) {
            console.error(
              '[JARVIS] Voice response error:',
              error.message
            );

            await message.channel.send({
              content: 'I encountered an issue generating or playing my voice response. Please check my PM2 logs.',
              allowedMentions: {
                parse: [],
              },
            }).catch(() => {});

          } finally {
            voiceBusyGuilds.delete(message.guild.id);
          }
        },

        onError: (error) => {
          console.error(
            '[JARVIS] Voice transcription error:',
            error.message
          );
        },
      });

      voiceListeningSessions.set(
        message.guild.id,
        listeningSession
      );

      await message.reply({
        content: 'Voice recognition is active. I process only your audio. Speak naturally and I will respond through Adam. Use **@JARVIS stop listening** when you are done.',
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
    const stopped = stopVoiceListening(message.guild.id);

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
    const connection = voiceConnections.get(message.guild.id);

    if (!connection) {
      await message.reply({
        content: 'I am not connected to a voice channel.',
        allowedMentions: {
          repliedUser: false,
        },
      });

      return;
    }

    stopVoiceListening(message.guild.id);
    connection.destroy();
    voiceConnections.delete(message.guild.id);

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

client.login(DISCORD_TOKEN).catch((error) => {
  console.error('[JARVIS] Discord login failed:', error.message);
  process.exit(1);
});