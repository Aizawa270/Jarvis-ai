
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = '/var/lib/jarvis/workspaces/vanessa-source';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'data',
  'logs',
  'backups',
]);

const ALLOWED_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.json',
  '.md',
  '.txt',
  '.yml',
  '.yaml',
  '.sql',
  '.sh',
  '.py',
]);

const MAX_SEARCH_FILES = 500;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_READ_BYTES = 12 * 1024;
const MAX_RESULTS = 5;
const CONTEXT_LINES = 10;

function redactSensitive(text) {
  return text
    .replace(/\b\d{17,20}\b/g, '[DISCORD_ID_REDACTED]')
    .replace(
      /\b(?:gsk_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g,
      '[API_KEY_REDACTED]'
    )
    .replace(
      /([\w.-]*(?:TOKEN|API_KEY|SECRET|PASSWORD)[\w.-]*\s*[:=]\s*)(["'`])([^"'`\r\n]+)\2/gi,
      '$1$2[REDACTED]$2'
    );
}

function resolveSafeFile(relativePath) {
  if (
    typeof relativePath !== 'string' ||
    !relativePath.trim() ||
    relativePath.length > 300 ||
    path.isAbsolute(relativePath)
  ) {
    throw new Error('Invalid relative file path.');
  }

  const candidate = path.resolve(ROOT, relativePath);

  if (!candidate.startsWith(ROOT + path.sep)) {
    throw new Error('Path is outside the Vanessa source workspace.');
  }

  const realPath = fs.realpathSync(candidate);

  if (!realPath.startsWith(ROOT + path.sep)) {
    throw new Error('Resolved path is outside the workspace.');
  }

  const stat = fs.statSync(realPath);

  if (!stat.isFile()) {
    throw new Error('Requested path is not a file.');
  }

  const extension = path.extname(realPath).toLowerCase();

  if (!ALLOWED_EXTENSIONS.has(extension)) {
    throw new Error('This file type is not accessible.');
  }

  return { realPath, stat };
}

function collectFiles(directory, results, state) {
  if (state.scanned >= MAX_SEARCH_FILES) return;

  let entries;

  try {
    entries = fs.readdirSync(directory, {
      withFileTypes: true,
    });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (state.scanned >= MAX_SEARCH_FILES) return;
    if (entry.isSymbolicLink()) continue;

    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFiles(fullPath, results, state);
      continue;
    }

    if (!entry.isFile()) continue;

    if (
      entry.name === '.env' ||
      entry.name.startsWith('.env.')
    ) continue;

    const extension = path.extname(entry.name).toLowerCase();

    if (!ALLOWED_EXTENSIONS.has(extension)) continue;

    state.scanned++;
    results.push(fullPath);
  }
}

function getLineContext(lines, lineNumber) {
  const start = Math.max(0, lineNumber - CONTEXT_LINES - 1);
  const end = Math.min(
    lines.length,
    lineNumber + CONTEXT_LINES
  );

  return {
    start_line: start + 1,
    end_line: end,
    code: lines
      .slice(start, end)
      .map((line, index) => {
        const number = start + index + 1;
        return `${number}: ${redactSensitive(line).slice(0, 180)}`;
      })
      .join('\n'),
  };
}

function searchVanessaCode(query) {
  if (
    typeof query !== 'string' ||
    query.trim().length < 2 ||
    query.length > 120
  ) {
    throw new Error('Search query must contain 2–120 characters.');
  }

  const normalized = query.toLowerCase().trim();
  const files = [];
  const state = { scanned: 0 };

  collectFiles(ROOT, files, state);

  const results = [];

  for (const absolutePath of files) {
    if (results.length >= MAX_RESULTS) break;

    try {
      const stat = fs.statSync(absolutePath);

      if (stat.size > MAX_FILE_BYTES) continue;

      const relativePath = path.relative(ROOT, absolutePath);
      const filenameMatch =
        relativePath.toLowerCase().includes(normalized);

      const contents = fs.readFileSync(absolutePath, 'utf8');
      const lines = contents.split(/\r?\n/);
      const matches = [];

      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(normalized)) {
          matches.push({
            line: i + 1,
            text: redactSensitive(lines[i].trim()).slice(0, 180),
            context: getLineContext(lines, i + 1),
          });

          if (matches.length >= 2) break;
        }
      }

      if (filenameMatch || matches.length > 0) {
        results.push({
          file: relativePath,
          filename_match: filenameMatch,
          matches,
        });
      }
    } catch {
      continue;
    }
  }

  return {
    query,
    files_scanned: state.scanned,
    results,
    results_limited: results.length >= MAX_RESULTS,
  };
}

function readVanessaFile(relativePath, startLine, endLine) {
  const { realPath, stat } = resolveSafeFile(relativePath);

  if (stat.size > MAX_FILE_BYTES) {
    throw new Error('File exceeds the maximum permitted size.');
  }

  const contents = fs.readFileSync(realPath, 'utf8');
  const lines = contents.split(/\r?\n/);

  let selected;

  if (startLine !== undefined || endLine !== undefined) {
    const start = Number(startLine ?? 1);
    const end = Number(endLine ?? start + 100);

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 1 ||
      end < start ||
      end - start > 120
    ) {
      throw new Error('Invalid line range. Maximum range is 120 lines.');
    }

    selected = lines.slice(start - 1, end);
  } else {
    selected = lines;
  }

  let output = selected
    .map((line, index) => {
      const number = startLine ? Number(startLine) + index : index + 1;
      return `${number}: ${redactSensitive(line)}`;
    })
    .join('\n');

  if (Buffer.byteLength(output, 'utf8') > MAX_READ_BYTES) {
    throw new Error(
      'Requested section exceeds the 12 KB output limit. Request a smaller line range.'
    );
  }

  return {
    file: path.relative(ROOT, realPath),
    size_bytes: stat.size,
    content: output,
  };
}

module.exports = {
  searchVanessaCode,
  readVanessaFile,
};
