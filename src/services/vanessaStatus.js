
'use strict';

const fs = require('node:fs');

const STATUS_FILE = '/var/lib/jarvis/vanessa-status.json';
const MAX_AGE_SECONDS = 180;

function getVanessaStatusData() {
  try {
    const raw = fs.readFileSync(STATUS_FILE, 'utf8');
    const status = JSON.parse(raw);

    const now = Math.floor(Date.now() / 1000);
    const checkedAt = Number(status.checked_at);

    if (
      !Number.isFinite(checkedAt) ||
      checkedAt <= 0 ||
      now - checkedAt > MAX_AGE_SECONDS ||
      checkedAt > now + 30
    ) {
      return {
        available: false,
        reason: 'stale',
      };
    }

    function safeNumber(value) {
      if (
        value === null ||
        value === undefined ||
        value === ''
      ) {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) && number >= 0
        ? number
        : null;
    }

    const uptimeSeconds = safeNumber(status.uptime_seconds);
    const memoryBytes = safeNumber(status.memory_bytes);
    const cpuPercent = safeNumber(status.cpu_percent);

    const ageSeconds = Math.max(
      0,
      now - checkedAt
    );

    return {
      available: true,

      status:
        typeof status.status === 'string'
          ? status.status
          : 'unknown',

      uptimeSeconds:
        uptimeSeconds !== null
          ? Math.floor(uptimeSeconds + ageSeconds)
          : null,

      memoryMiB:
        memoryBytes !== null
          ? Number((memoryBytes / 1048576).toFixed(2))
          : null,

      cpuPercent:
        cpuPercent !== null
          ? cpuPercent
          : null,

      restarts: safeNumber(status.restarts),

      unstableRestarts: safeNumber(
        status.unstable_restarts
      ),

      checkedAt,
      ageSeconds,
    };
  } catch {
    return {
      available: false,
      reason: 'unavailable',
    };
  }
}

function getVanessaStatusContext() {
  const data = getVanessaStatusData();

  if (!data.available) {
    return `
VANESSA RUNTIME DATA:
Unavailable. Current runtime information could not be verified.
Do not guess Vanessa's current status.
`;
  }

  const {
    available,
    checkedAt,
    ageSeconds,
    ...publicData
  } = data;

  return `
VANESSA RUNTIME DATA:
${JSON.stringify(publicData)}

RESPONSE INSTRUCTIONS:
- Use these values when answering questions about Vanessa.
- Convert uptimeSeconds into a natural duration.
- Use approximate wording for uptime.
- Omit unavailable values instead of inventing them.
- Speak naturally and conversationally.
- Never substitute JARVIS's own runtime.
- Never volunteer internal monitoring details.
`;
}

module.exports = {
  getVanessaStatusData,
  getVanessaStatusContext,
};
