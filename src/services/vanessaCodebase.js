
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
const MAX_READ_BYTES = 5 * 1024;
const MAX_RESULTS = 5;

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

  return {
    realPath,
    stat,
  };
}

function collectFiles(directory, results, state) {
  if (state.scanned >= MAX_SEARCH_FILES) {
    return;
  }

  let entries;

  try {
    entries = fs.readdirSync(directory, {
      withFileTypes: true,
    });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (state.scanned >= MAX_SEARCH_FILES) {
      return;
    }

    if (entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }

      collectFiles(
        path.join(directory, entry.name),
        results,
        state
      );

      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    if (
      entry.name === '.env' ||
      entry.name.startsWith('.env.')
    ) {
      continue;
    }

    const extension = path.extname(entry.name).toLowerCase();

    if (!ALLOWED_EXTENSIONS.has(extension)) {
      continue;
    }

    state.scanned++;
    results.push(path.join(directory, entry.name));
  }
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

  const matches = [];

  for (const absolutePath of files) {
    if (matches.length >= MAX_RESULTS) {
      break;
    }

    try {
      const stat = fs.statSync(absolutePath);

      if (stat.size > MAX_FILE_BYTES) {
        continue;
      }

      const relativePath = path.relative(ROOT, absolutePath);
      const filenameMatch =
        relativePath.toLowerCase().includes(normalized);

      const contents = fs.readFileSync(absolutePath, 'utf8');
      const lines = contents.split(/\r?\n/);
      const matchingLines = [];

      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(normalized)) {
          matchingLines.push({
            line: i + 1,
            text: redactSensitive(lines[i].trim()).slice(0, 160),
          });

          if (matchingLines.length >= 2) {
            break;
          }
        }
      }

      if (filenameMatch || matchingLines.length > 0) {
        matches.push({
          file: relativePath,
          filename_match: filenameMatch,
          matches: matchingLines,
        });
      }
    } catch {
      continue;
    }
  }

  return {
    query,
    files_scanned: state.scanned,
    results: matches,
    results_limited: matches.length >= MAX_RESULTS,
  };
}

function readVanessaFile(relativePath) {
  const { realPath, stat } = resolveSafeFile(relativePath);

  if (stat.size > MAX_READ_BYTES) {
    throw new Error(
      'File is larger than the 5 KB read limit. Search for the relevant function or section first.'
    );
  }

  const contents = fs.readFileSync(realPath, 'utf8');

  return {
    file: path.relative(ROOT, realPath),
    size_bytes: stat.size,
    content: redactSensitive(contents),
  };
}

module.exports = {
  searchVanessaCode,
  readVanessaFile,
};
