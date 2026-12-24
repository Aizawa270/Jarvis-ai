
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
const MAX_FUNCTION_LINES = 180;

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
    ) {
      continue;
    }

    const extension = path.extname(entry.name).toLowerCase();

    if (!ALLOWED_EXTENSIONS.has(extension)) continue;

    state.scanned++;
    results.push(fullPath);
  }
}

/*
 * Skip a quoted string or template literal.
 * This prevents braces inside strings from confusing
 * the function-boundary scanner.
 */
function skipQuoted(source, index, quote) {
  let i = index + 1;

  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2;
      continue;
    }

    if (source[i] === quote) {
      return i + 1;
    }

    i++;
  }

  return source.length;
}

function skipComment(source, index) {
  if (source[index + 1] === '/') {
    let i = index + 2;

    while (
      i < source.length &&
      source[i] !== '\n'
    ) {
      i++;
    }

    return i;
  }

  if (source[index + 1] === '*') {
    const end = source.indexOf('*/', index + 2);

    return end === -1
      ? source.length
      : end + 2;
  }

  return index;
}

/*
 * Finds the matching closing delimiter for an opening
 * parenthesis, bracket or brace.
 */
function findMatchingDelimiter(
  source,
  openIndex,
  openChar,
  closeChar
) {
  if (source[openIndex] !== openChar) return -1;

  let depth = 0;

  for (let i = openIndex; i < source.length; i++) {
    const char = source[i];

    if (
      char === '"' ||
      char === "'" ||
      char === '`'
    ) {
      i = skipQuoted(source, i, char) - 1;
      continue;
    }

    if (char === '/') {
      const next = skipComment(source, i);

      if (next !== i) {
        i = next - 1;
        continue;
      }
    }

    if (char === openChar) {
      depth++;
    } else if (char === closeChar) {
      depth--;

      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

function getLineNumber(source, position) {
  return source.slice(0, position).split('\n').length;
}

/*
 * Finds named function declarations/expressions and
 * block-bodied arrow functions.
 *
 * This is a lightweight source scanner, not a full
 * JavaScript parser. If it cannot establish boundaries,
 * the caller falls back to a short context excerpt.
 */
function findFunctionRanges(source) {
  const ranges = [];
  const seen = new Set();

  function addRange(name, start, openBrace, kind) {
    const closeBrace = findMatchingDelimiter(
      source,
      openBrace,
      '{',
      '}'
    );

    if (closeBrace === -1) return;

    const key = `${start}:${closeBrace}`;

    if (seen.has(key)) return;
    seen.add(key);

    ranges.push({
      name: name || null,
      start,
      end: closeBrace,
      start_line: getLineNumber(source, start),
      end_line: getLineNumber(source, closeBrace),
      kind,
    });
  }

  // Named and anonymous function declarations/expressions.
  const functionPattern =
    /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*\(/g;

  let match;

  while ((match = functionPattern.exec(source)) !== null) {
    const openParen = source.indexOf(
      '(',
      match.index + match[0].indexOf('function')
        + 'function'.length
    );

    if (openParen === -1) continue;

    const closeParen = findMatchingDelimiter(
      source,
      openParen,
      '(',
      ')'
    );

    if (closeParen === -1) continue;

    let bodyIndex = closeParen + 1;

    while (/\s/.test(source[bodyIndex] || '')) {
      bodyIndex++;
    }

    if (source[bodyIndex] !== '{') continue;

    addRange(
      match[1] || null,
      match.index,
      bodyIndex,
      'function'
    );
  }

  // Block-bodied arrow functions.
  const arrowPattern =
    /(?:async\s+)?(?:\([^()]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g;

  while ((match = arrowPattern.exec(source)) !== null) {
    const openBrace =
      match.index + match[0].lastIndexOf('{');

    const before = source.slice(
      Math.max(0, match.index - 180),
      match.index
    );

    const assignment = before.match(
      /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?$/
    );

    const property = before.match(
      /([A-Za-z_$][\w$]*)\s*:\s*$/
    );

    addRange(
      assignment?.[1] || property?.[1] || null,
      match.index,
      openBrace,
      'arrow'
    );
  }

  return ranges.sort((a, b) =>
    a.start - b.start || b.end - a.end
  );
}

function formatCode(lines, startLine) {
  return lines
    .map((line, index) => {
      const number = startLine + index;

      return `${number}: ${redactSensitive(line).slice(0, 220)}`;
    })
    .join('\n');
}

function getLineContext(
  lines,
  lineNumber,
  functionRanges,
  query
) {
  const normalizedQuery = String(query || '').toLowerCase();

  const candidates = functionRanges.filter(range => {
    const containsMatch =
      lineNumber >= range.start_line &&
      lineNumber <= range.end_line;

    const nameMatches =
      range.name &&
      range.name.toLowerCase() === normalizedQuery;

    return containsMatch || nameMatches;
  });

  // Prefer the smallest enclosing function.
  candidates.sort((a, b) =>
    (a.end - a.start) - (b.end - b.start)
  );

  const selected = candidates[0];

  if (selected) {
    const functionLineCount =
      selected.end_line - selected.start_line + 1;

    const functionSource = lines.slice(
      selected.start_line - 1,
      selected.end_line
    );

    const formatted = formatCode(
      functionSource,
      selected.start_line
    );

    if (
      functionLineCount <= MAX_FUNCTION_LINES &&
      Buffer.byteLength(formatted, 'utf8') <= MAX_READ_BYTES
    ) {
      return {
        start_line: selected.start_line,
        end_line: selected.end_line,
        kind: 'complete_function',
        function_name: selected.name,
        code: formatted,
      };
    }

    return {
      start_line: selected.start_line,
      end_line: selected.end_line,
      kind: 'function_too_large',
      function_name: selected.name,
      code: [
        `Function "${selected.name || 'anonymous'}" was identified,`,
        'but it exceeds the automatic extraction limit.',
        'Use readVanessaFile with a smaller line range.',
      ].join('\n'),
    };
  }

  const start = Math.max(
    0,
    lineNumber - CONTEXT_LINES - 1
  );

  const end = Math.min(
    lines.length,
    lineNumber + CONTEXT_LINES
  );

  return {
    start_line: start + 1,
    end_line: end,
    kind: 'local_context',
    function_name: null,
    code: formatCode(
      lines.slice(start, end),
      start + 1
    ),
  };
}

function searchVanessaCode(query) {
  if (
    typeof query !== 'string' ||
    query.trim().length < 2 ||
    query.length > 120
  ) {
    throw new Error(
      'Search query must contain 2–120 characters.'
    );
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

      const relativePath = path.relative(
        ROOT,
        absolutePath
      );

      const filenameMatch =
        relativePath.toLowerCase().includes(normalized);

      const contents = fs.readFileSync(
        absolutePath,
        'utf8'
      );

      const lines = contents.split(/\r?\n/);
      const functionRanges = findFunctionRanges(contents);
      const matches = [];

      for (let i = 0; i < lines.length; i++) {
        if (
          lines[i].toLowerCase().includes(normalized)
        ) {
          matches.push({
            line: i + 1,
            text: redactSensitive(
              lines[i].trim()
            ).slice(0, 180),
            context: getLineContext(
              lines,
              i + 1,
              functionRanges,
              normalized
            ),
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

function readVanessaFile(
  relativePath,
  startLine,
  endLine
) {
  const { realPath, stat } =
    resolveSafeFile(relativePath);

  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(
      'File exceeds the maximum permitted size.'
    );
  }

  const contents = fs.readFileSync(
    realPath,
    'utf8'
  );

  const lines = contents.split(/\r?\n/);

  let start = 1;
  let end = lines.length;

  if (
    startLine !== undefined ||
    endLine !== undefined
  ) {
    start = Number(startLine ?? 1);
    end = Number(endLine ?? start + 100);

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 1 ||
      end < start ||
      end - start > 120
    ) {
      throw new Error(
        'Invalid line range. Maximum range is 120 lines.'
      );
    }
  }

  const selected = lines.slice(start - 1, end);

  const output = formatCode(selected, start);

  if (
    Buffer.byteLength(output, 'utf8') >
    MAX_READ_BYTES
  ) {
    throw new Error(
      'Requested section exceeds the 12 KB output limit. Request a smaller line range.'
    );
  }

  return {
    file: path.relative(ROOT, realPath),
    size_bytes: stat.size,
    start_line: start,
    end_line: Math.min(end, lines.length),
    content: output,
  };
}

module.exports = {
  searchVanessaCode,
  readVanessaFile,
};
