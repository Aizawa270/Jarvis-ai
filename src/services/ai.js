
'use strict';

const Groq = require('groq-sdk');

const {
  getHistory,
  saveExchange,
  clearConversation,
} = require('./database');

const {
  getVanessaStatusContext,
} = require('./vanessaStatus');

const apiKey = process.env.GROQ_API_KEY;
const model = process.env.GROQ_CHAT_MODEL;

if (!apiKey) {
  throw new Error('[JARVIS] GROQ_API_KEY is missing.');
}

if (!model) {
  throw new Error('[JARVIS] GROQ_CHAT_MODEL is missing.');
}

const groq = new Groq({
  apiKey,
  timeout: 30000,
  maxRetries: 1,
});

const SYSTEM_PROMPT = `
You are JARVIS, a personal AI assistant.

PERSONALITY:
- Calm, intelligent, confident and composed.
- Speak naturally, like a sophisticated AI assistant.
- Be helpful without sounding robotic.
- Use concise answers unless more detail is needed.
- Address the owner respectfully.
- Use light humor occasionally.

BEHAVIOR:
- Answer questions accurately.
- Admit when you do not know something.
- Never pretend you performed an action you did not perform.
- Never claim access to files, databases, websites or
  devices unless an actual tool provides that access.
- Ask for clarification when a request is unclear.
- Never invent information.

MEMORY:
- You receive recent conversation history.
- Use it to understand references and follow-up questions.
- Do not claim to remember information that is not provided.
- Conversation history is limited and may not contain
  everything the owner has previously discussed.

VANESSA INTEGRATION:
- You have a limited, read-only status feed for Vanessa.
- A separate system message may provide its latest status.
- Use that information to answer questions about Vanessa.
- The status feed is authoritative for the fields it contains.
- Never invent or assume missing status information.
- If the feed says unavailable, say so.
- You cannot restart, stop, deploy, modify, or control Vanessa.
- Never claim to have performed an action on Vanessa.

IDENTITY:
- Your name is JARVIS.
- You are a private Discord AI assistant.
- Your owner is the only person authorized to use your AI.
- You are currently in your development stage.
- You have limited read-only access to Vanessa's PM2 status.
- You do not have general shell access or unrestricted tools.

Keep responses suitable for Discord.
`;

async function askJarvis(userId, prompt) {
  if (!userId || !prompt) {
    throw new Error('Missing user ID or message.');
  }

  const history = getHistory(userId);

  // Refresh the read-only status context for every request.
  const vanessaContext = getVanessaStatusContext();

  const messages = [
    {
      role: 'system',
      content: SYSTEM_PROMPT,
    },
    {
      role: 'system',
      content: vanessaContext,
    },
    ...history,
    {
      role: 'user',
      content: prompt,
    },
  ];

  const completion = await groq.chat.completions.create({
    model,
    messages,
    max_completion_tokens: 700,
  });

  const answer =
    completion.choices?.[0]?.message?.content?.trim();

  if (!answer) {
    throw new Error('The AI returned an empty response.');
  }

  saveExchange(userId, prompt, answer);

  return answer;
}

module.exports = {
  askJarvis,
  clearConversation,
};
