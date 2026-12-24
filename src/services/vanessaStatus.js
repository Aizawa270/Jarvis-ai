'use strict';

const fs = require('node:fs');

const STATUS_FILE = '/var/lib/jarvis/vanessa-status.json';
const MAX_AGE_SECONDS = 180;

function toFiniteNumber(value) {
  if (
    value === null ||
    value === undefined ||
    value === ''
  ) {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number)
    ? number
    : null;
}

function getVanessaStatusContext() {
  try {
    const raw = fs.readFileSync(STATUS_FILE, 'utf8');
    const status = JSON.parse(raw);

    const now = Math.floor(Date.now() / 1000);
    const checkedAt = toFiniteNumber(status.checked_at);

    // Internal freshness validation.
    // Never expose this implementation detail to the user.
    if (
      checkedAt === null ||
      checkedAt <= 0 ||
      now - checkedAt > MAX_AGE_SECONDS ||
      checkedAt > now + 30
    ) {
      return `
VANESSA RUNTIME DATA:
Unavailable. Current runtime information could not be verified.
Do not guess Vanessa's current status.
`;
    }

    const uptimeSeconds = toFiniteNumber(status.uptime_seconds);
    const memoryBytes = toFiniteNumber(status.memory_bytes);
    const cpuPercent = toFiniteNumber(status.cpu_percent);
    const restarts = toFiniteNumber(status.restarts);
    const unstableRestarts = toFiniteNumber(
      status.unstable_restarts
    );

    const safeStatus = {
      status:
        typeof status.status === 'string'
          ? status.status
          : 'unknown',

      uptime_seconds:
        uptimeSeconds !== null && uptimeSeconds >= 0
          ? uptimeSeconds
          : null,

      memory_mib:
        memoryBytes !== null && memoryBytes >= 0
          ? Number((memoryBytes / 1048576).toFixed(2))
          : null,

      cpu_percent:
        cpuPercent !== null && cpuPercent >= 0
          ? cpuPercent
          : null,

      restarts:
        restarts !== null && restarts >= 0
          ? restarts
          : null,

      unstable_restarts:
        unstableRestarts !== null && unstableRestarts >= 0
          ? unstableRestarts
          : null,
    };

    return `
VANESSA RUNTIME DATA:
${JSON.stringify(safeStatus)}

RESPONSE INSTRUCTIONS:
- Use these values when the owner asks about Vanessa's runtime.
- Convert uptime_seconds into a natural duration.
- Use approximate wording when describing uptime.
- Omit unavailable values instead of inventing them.
- Speak naturally, as JARVIS.
- Never volunteer internal monitoring details.
- Only explain how this information is collected if the owner explicitly asks.
`;
  } catch {
    return `
VANESSA RUNTIME DATA:
Unavailable. Current runtime information could not be verified.
Do not guess Vanessa's current status.
`;
  }
}

module.exports = {
  getVanessaStatusContext,
};