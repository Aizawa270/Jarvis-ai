
'use strict';

const fs = require('node:fs');

const STATUS_FILE = '/var/lib/jarvis/vanessa-status.json';
const MAX_AGE_SECONDS = 180;

function getVanessaStatusContext() {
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
      return `
LIVE VANESSA STATUS:
Unavailable. The status data is stale or has an invalid timestamp.
Do not guess Vanessa's current status.
`;
    }

    const memoryBytes = Number(status.memory_bytes);
    const cpuPercent = Number(status.cpu_percent);
    const uptimeSeconds = Number(status.uptime_seconds);
    const restarts = Number(status.restarts);
    const unstableRestarts = Number(status.unstable_restarts);

    const safeStatus = {
      status: typeof status.status === 'string'
        ? status.status
        : 'unknown',

      uptime_seconds: Number.isFinite(uptimeSeconds)
        ? uptimeSeconds
        : null,

      memory_mib: Number.isFinite(memoryBytes) && memoryBytes >= 0
        ? Number((memoryBytes / 1048576).toFixed(2))
        : null,

      cpu_percent: Number.isFinite(cpuPercent)
        ? cpuPercent
        : null,

      restarts: Number.isFinite(restarts)
        ? restarts
        : null,

      unstable_restarts: Number.isFinite(unstableRestarts)
        ? unstableRestarts
        : null,

      checked_at: checkedAt,
      age_seconds: now - checkedAt,
    };

    return `
LIVE VANESSA STATUS (read-only trusted system data):

${JSON.stringify(safeStatus, null, 2)}

INSTRUCTIONS:
- This data comes from Vanessa's PM2 status monitor.
- Use it when the owner asks about Vanessa's status, uptime,
  memory, CPU usage, or restart history.
- The status may be up to 180 seconds old.
- Explain that the data is unavailable if a field is null.
- Never invent missing values.
- Do not claim that you restarted, stopped, modified,
  deployed, or controlled Vanessa.
- You have read-only access. You cannot control Vanessa.
`;
  } catch {
    return `
LIVE VANESSA STATUS:
Unavailable. The status file could not be read.
Do not guess Vanessa's current status.
`;
  }
}

module.exports = {
  getVanessaStatusContext,
};
