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

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const OWNER_ID = process.env.OWNER_ID;

if (!DISCORD_TOKEN || !OWNER_ID) {
  console.error('[JARVIS] Missing Discord configuration.');
  process.exit(1);
}

const busyUsers = new Set();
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

client.once(Events.ClientReady, (readyClient) => {
  console.log('================================');
  console.log('[JARVIS] Successfully connected!');
  console.log(`[JARVIS] Logged in as ${readyClient.user.tag}`);
  console.log('[JARVIS] AI core: Online');
  console.log('[JARVIS] Persistent memory: Online');
  console.log('[JARVIS] Voice connection: Ready');
  console.log('[JARVIS] Owner-only mode: Enabled');
  console.log('================================');
});

// Automatically stop speech reception if the owner leaves
// or changes voice channels.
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
      await message.channel.sendTyping();

      connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: message.guild.id,
        adapterCreator: message.guild.voiceAdapterCreator,

        // Required to receive voice packets.
        // No user audio is subscribed to until @JARVIS listen.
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
        content: `Connected to **${voiceChannel.name}**. Voice connection established. Use **@JARVIS listen** when you are ready for speech recognition.`,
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
        content: 'My voice connection is not ready yet. Please try again in a moment.',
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
          // Ignore results if listening was stopped during processing.
          if (
            voiceListeningSessions.get(message.guild.id) !== listeningSession
          ) {
            return;
          }

          const safeTranscript = transcript.length > 1700
            ? transcript.slice(0, 1680) + '… [shortened]'
            : transcript;

          await message.channel.send({
            content: `**Recognized speech:**\n${safeTranscript}`,
            allowedMentions: {
              parse: [],
            },
          });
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
        content: 'Voice recognition is now active. I will process only your audio; other members’ speech will be ignored. Use **@JARVIS stop listening** when you are done.',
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
  // AI CONVERSATION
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

    const safeResponse = response.length > 1900
      ? response.slice(0, 1890) + '\n\n[Response shortened]'
      : response;

    await message.reply({
      content: safeResponse,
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