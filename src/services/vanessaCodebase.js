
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
const MAX_MATCHES_PER_FILE = 2;
const MAX_FUNCTION_RESULTS = 5;
const CONTEXT_LINES = 10;

function redactSensitive(text) {
  return String(text)
    .replace(
      /\b\d{17,20}\b/g,
      '[DISCORD_ID_REDACTED]'
    )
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

  const rootPath = fs.realpathSync(ROOT);
  const candidate = path.resolve(rootPath, relativePath);

  if (
    !candidate.startsWith(rootPath + path.sep)
  ) {
    throw new Error(
      'Path is outside the Vanessa source workspace.'
    );
  }

  const realPath = fs.realpathSync(candidate);

  if (
    !realPath.startsWith(rootPath + path.sep)
  ) {
    throw new Error(
      'Resolved path is outside the workspace.'
    );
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
    rootPath,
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

    const fullPath = path.join(
      directory,
      entry.name
    );

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue;
      }

      collectFiles(fullPath, results, state);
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

    const extension = path.extname(
      entry.name
    ).toLowerCase();

    if (!ALLOWED_EXTENSIONS.has(extension)) {
      continue;
    }

    state.scanned++;
    results.push(fullPath);
  }
}

/* ============================================================
   JAVASCRIPT SOURCE SCANNER
============================================================ */

function skipQuotedString(source, index) {
  const quote = source[index];
  let cursor = index + 1;

  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }

    if (source[cursor] === quote) {
      return cursor + 1;
    }

    cursor++;
  }

  return source.length;
}

function skipComment(source, index) {
  if (source.startsWith('//', index)) {
    const end = source.indexOf('\n', index + 2);

    return end === -1
      ? source.length
      : end + 1;
  }

  if (source.startsWith('/*', index)) {
    const end = source.indexOf('*/', index + 2);

    return end === -1
      ? source.length
      : end + 2;
  }

  return index;
}

function isRegexStart(source, index) {
  const before = source.slice(
    Math.max(0, index - 50),
    index
  ).trimEnd();

  if (!before) {
    return true;
  }

  if (
    /\b(?:return|case|throw|typeof|void|delete|yield|await)\s*$/.test(
      before
    )
  ) {
    return true;
  }

  return '([{:;,=!?&|+-*%^~<>'.includes(
    before[before.length - 1]
  );
}

function skipRegexLiteral(source, index) {
  let cursor = index + 1;
  let inCharacterClass = false;

  while (cursor < source.length) {
    const char = source[cursor];

    if (char === '\\') {
      cursor += 2;
      continue;
    }

    if (char === '[') {
      inCharacterClass = true;
    }

    if (char === ']') {
      inCharacterClass = false;
    }

    if (char === '/' && !inCharacterClass) {
      cursor++;

      while (/[a-z]/i.test(source[cursor] || '')) {
        cursor++;
      }

      return cursor;
    }

    if (char === '\n') {
      return cursor;
    }

    cursor++;
  }

  return source.length;
}

function skipTrivia(source, index) {
  let cursor = index;

  while (cursor < source.length) {
    if (/\s/.test(source[cursor])) {
      cursor++;
      continue;
    }

    const commentEnd = skipComment(
      source,
      cursor
    );

    if (commentEnd !== cursor) {
      cursor = commentEnd;
      continue;
    }

    break;
  }

  return cursor;
}

function findMatchingDelimiter(
  source,
  start,
  openChar,
  closeChar
) {
  if (source[start] !== openChar) {
    return -1;
  }

  let depth = 0;
  let cursor = start;

  while (cursor < source.length) {
    const char = source[cursor];

    if (
      char === "'" ||
      char === '"' ||
      char === '`'
    ) {
      cursor = skipQuotedString(
        source,
        cursor
      );
      continue;
    }

    const commentEnd = skipComment(
      source,
      cursor
    );

    if (commentEnd !== cursor) {
      cursor = commentEnd;
      continue;
    }

    if (
      char === '/' &&
      isRegexStart(source, cursor)
    ) {
      cursor = skipRegexLiteral(
        source,
        cursor
      );
      continue;
    }

    if (char === openChar) {
      depth++;
    }

    if (char === closeChar) {
      depth--;

      if (depth === 0) {
        return cursor;
      }
    }

    cursor++;
  }

  return -1;
}

function findTokenOutsideLiterals(
  source,
  token,
  start
) {
  let cursor = start;

  while (cursor < source.length) {
    const char = source[cursor];

    if (
      char === "'" ||
      char === '"' ||
      char === '`'
    ) {
      cursor = skipQuotedString(
        source,
        cursor
      );
      continue;
    }

    const commentEnd = skipComment(
      source,
      cursor
    );

    if (commentEnd !== cursor) {
      cursor = commentEnd;
      continue;
    }

    if (
      char === '/' &&
      isRegexStart(source, cursor)
    ) {
      cursor = skipRegexLiteral(
        source,
        cursor
      );
      continue;
    }

    if (source.startsWith(token, cursor)) {
      return cursor;
    }

    cursor++;
  }

  return -1;
}

/* ============================================================
   FUNCTION BODY DETECTION
============================================================ */

function findFunctionDeclarationBody(
  source,
  start
) {
  const functionIndex = source.indexOf(
    'function',
    start
  );

  if (functionIndex === -1) {
    return -1;
  }

  const openParen = source.indexOf(
    '(',
    functionIndex + 'function'.length
  );

  if (openParen === -1) {
    return -1;
  }

  const closeParen = findMatchingDelimiter(
    source,
    openParen,
    '(',
    ')'
  );

  if (closeParen === -1) {
    return -1;
  }

  const bodyStart = skipTrivia(
    source,
    closeParen + 1
  );

  return source[bodyStart] === '{'
    ? bodyStart
    : -1;
}

function findArrowBody(
  source,
  rightHandSide
) {
  let cursor = skipTrivia(
    source,
    rightHandSide
  );

  // async function or function expression.
  if (source.startsWith('async', cursor)) {
    const next = source[cursor + 5];

    if (!next || /\s/.test(next)) {
      cursor = skipTrivia(
        source,
        cursor + 5
      );
    }
  }

  if (source.startsWith('function', cursor)) {
    return findFunctionDeclarationBody(
      source,
      cursor
    );
  }

  // Direct arrow declaration:
  // const fn = (arg) => { ... }
  if (source[cursor] === '(') {
    const closeParen = findMatchingDelimiter(
      source,
      cursor,
      '(',
      ')'
    );

    if (closeParen === -1) {
      return -1;
    }

    const arrow = skipTrivia(
      source,
      closeParen + 1
    );

    if (!source.startsWith('=>', arrow)) {
      return -1;
    }

    const bodyStart = skipTrivia(
      source,
      arrow + 2
    );

    return source[bodyStart] === '{'
      ? bodyStart
      : -1;
  }

  // Single-parameter arrow:
  // const fn = arg => { ... }
  const identifier = /^[A-Za-z_$][\w$]*/.exec(
    source.slice(cursor, cursor + 120)
  );

  if (identifier) {
    const afterIdentifier = skipTrivia(
      source,
      cursor + identifier[0].length
    );

    if (source.startsWith('=>', afterIdentifier)) {
      const bodyStart = skipTrivia(
        source,
        afterIdentifier + 2
      );

      return source[bodyStart] === '{'
        ? bodyStart
        : -1;
    }
  }

  // Transaction wrapper:
  // const createTx = db.transaction(
  //   (args) => { ... }
  // );
  const transactionMatch =
    /\.transaction\s*\(/.exec(
      source.slice(cursor, cursor + 200)
    );

  if (transactionMatch) {
    const transactionOpen =
      cursor + transactionMatch.index +
      transactionMatch[0].lastIndexOf('(');

    const arrow = findTokenOutsideLiterals(
      source,
      '=>',
      transactionOpen + 1
    );

    if (arrow === -1) {
      return -1;
    }

    const bodyStart = skipTrivia(
      source,
      arrow + 2
    );

    return source[bodyStart] === '{'
      ? bodyStart
      : -1;
  }

  return -1;
}

function getStatementEnd(
  source,
  closingBrace
) {
  let cursor = skipTrivia(
    source,
    closingBrace + 1
  );

  // Handles wrapped callbacks:
  // db.transaction(() => { ... });
  while (source[cursor] === ')') {
    cursor++;

    cursor = skipTrivia(
      source,
      cursor
    );
  }

  if (source[cursor] === ';') {
    return cursor + 1;
  }

  return closingBrace + 1;
}

/* ============================================================
   FUNCTION INVENTORY
============================================================ */

function getFunctionRanges(source) {
  const ranges = [];

  const declarationPattern =
    /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm;

  const variablePattern =
    /^[ \t]*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm;

  function addFunction(
    name,
    start,
    bodyStart,
    isVariable
  ) {
    if (bodyStart === -1) {
      return;
    }

    const closingBrace = findMatchingDelimiter(
      source,
      bodyStart,
      '{',
      '}'
    );

    if (closingBrace === -1) {
      return;
    }

    const bodyEnd = closingBrace + 1;

    const end = isVariable
      ? getStatementEnd(source, closingBrace)
      : bodyEnd;

    ranges.push({
      name,
      start,
      bodyStart,
      bodyEnd,
      end,
    });
  }

  let match;

  // Normal function declarations.
  while (
    (match = declarationPattern.exec(source)) !== null
  ) {
    const bodyStart = findFunctionDeclarationBody(
      source,
      match.index
    );

    addFunction(
      match[1],
      match.index,
      bodyStart,
      false
    );
  }

  // Variable-assigned functions and arrow functions.
  while (
    (match = variablePattern.exec(source)) !== null
  ) {
    const declaration = match[0];
    const equalsOffset = declaration.lastIndexOf('=');

    const rightHandSide =
      match.index + equalsOffset + 1;

    const bodyStart = findArrowBody(
      source,
      rightHandSide
    );

    addFunction(
      match[1],
      match.index,
      bodyStart,
      true
    );
  }

  return ranges;
}

/* ============================================================
   LINE NUMBER HELPERS
============================================================ */

function buildLineOffsets(source) {
  const offsets = [0];

  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') {
      offsets.push(i + 1);
    }
  }

  return offsets;
}

function lineNumberAtOffset(
  offsets,
  offset
) {
  let low = 0;
  let high = offsets.length - 1;

  while (low <= high) {
    const middle = Math.floor(
      (low + high) / 2
    );

    if (offsets[middle] <= offset) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return high + 1;
}

function formatNumberedCode(
  code,
  firstLine
) {
  return code
    .split(/\r?\n/)
    .map((line, index) => {
      return `${firstLine + index}: ${redactSensitive(line)}`;
    })
    .join('\n');
}

function getLineContext(
  lines,
  lineNumber
) {
  const start = Math.max(
    0,
    lineNumber - CONTEXT_LINES - 1
  );

  const end = Math.min(
    lines.length,
    lineNumber + CONTEXT_LINES
  );

  return {
    kind: 'local_context',
    function_name: null,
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

function getContextForMatch(
  source,
  lines,
  offsets,
  functionRanges,
  lineIndex
) {
  const matchOffset = offsets[lineIndex];

  const enclosing = functionRanges
    .filter(fn =>
      matchOffset >= fn.start &&
      matchOffset < fn.end
    )
    .sort((a, b) =>
      (a.end - a.start) -
      (b.end - b.start)
    )[0];

  if (!enclosing) {
    return getLineContext(
      lines,
      lineIndex + 1
    );
  }

  const startLine = lineNumberAtOffset(
    offsets,
    enclosing.start
  );

  const endLine = lineNumberAtOffset(
    offsets,
    enclosing.end - 1
  );

  const code = source.slice(
    enclosing.start,
    enclosing.end
  );

  if (
    Buffer.byteLength(code, 'utf8') > MAX_READ_BYTES
  ) {
    const local = getLineContext(
      lines,
      lineIndex + 1
    );

    return {
      ...local,
      kind: 'function_too_large',
      function_name: enclosing.name,
      start_line: startLine,
      end_line: endLine,
    };
  }

  return {
    kind: 'complete_function',
    function_name: enclosing.name,
    start_line: startLine,
    end_line: endLine,
    code: formatNumberedCode(
      code,
      startLine
    ),
  };
}

/* ============================================================
   SOURCE SEARCH
============================================================ */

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
    if (results.length >= MAX_RESULTS) {
      break;
    }

    try {
      const stat = fs.statSync(absolutePath);

      if (stat.size > MAX_FILE_BYTES) {
        continue;
      }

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
      const offsets = buildLineOffsets(contents);
      const functionRanges = getFunctionRanges(contents);

      const matches = [];

      for (let i = 0; i < lines.length; i++) {
        if (
          !lines[i].toLowerCase().includes(normalized)
        ) {
          continue;
        }

        matches.push({
          line: i + 1,

          text: redactSensitive(
            lines[i].trim()
          ).slice(0, 180),

          context: getContextForMatch(
            contents,
            lines,
            offsets,
            functionRanges,
            i
          ),
        });

        if (
          matches.length >= MAX_MATCHES_PER_FILE
        ) {
          break;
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

/* ============================================================
   DIRECT FUNCTION LOOKUP
============================================================ */

function findVanessaFunctions(
  functionName,
  preferredFile
) {
  if (
    typeof functionName !== 'string' ||
    !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(functionName)
  ) {
    throw new Error('Invalid function name.');
  }

  const files = [];
  const state = { scanned: 0 };

  collectFiles(ROOT, files, state);

  // Put the preferred file first instead of sorting
  // only after the result limit has been reached.
  if (preferredFile) {
    files.sort((a, b) => {
      const aPath = path.relative(ROOT, a);
      const bPath = path.relative(ROOT, b);

      const aPreferred = aPath === preferredFile;
      const bPreferred = bPath === preferredFile;

      return Number(bPreferred) - Number(aPreferred);
    });
  }

  const results = [];

  for (const absolutePath of files) {
    if (
      results.length >= MAX_FUNCTION_RESULTS
    ) {
      break;
    }

    const extension = path.extname(
      absolutePath
    ).toLowerCase();

    if (
      !['.js', '.cjs', '.mjs'].includes(extension)
    ) {
      continue;
    }

    try {
      const stat = fs.statSync(absolutePath);

      if (stat.size > MAX_FILE_BYTES) {
        continue;
      }

      const source = fs.readFileSync(
        absolutePath,
        'utf8'
      );

      const ranges = getFunctionRanges(source);
      const offsets = buildLineOffsets(source);

      const relativePath = path.relative(
        ROOT,
        absolutePath
      );

      for (const fn of ranges) {
        if (fn.name !== functionName) {
          continue;
        }

        const startLine = lineNumberAtOffset(
          offsets,
          fn.start
        );

        const endLine = lineNumberAtOffset(
          offsets,
          fn.end - 1
        );

        const code = source.slice(
          fn.start,
          fn.end
        );

        const tooLarge =
          Buffer.byteLength(code, 'utf8') >
          MAX_READ_BYTES;

        results.push({
          file: relativePath,
          function_name: fn.name,

          kind: tooLarge
            ? 'function_too_large'
            : 'complete_function',

          start_line: startLine,
          end_line: endLine,

          code: tooLarge
            ? ''
            : formatNumberedCode(
                code,
                startLine
              ),
        });

        if (
          results.length >= MAX_FUNCTION_RESULTS
        ) {
          break;
        }
      }
    } catch {
      continue;
    }
  }

  return {
    function_name: functionName,
    files_scanned: state.scanned,
    results,
  };
}

/* ============================================================
   BOUNDED FILE READER
============================================================ */

function readVanessaFile(
  relativePath,
  startLine,
  endLine
) {
  const {
    realPath,
    stat,
  } = resolveSafeFile(relativePath);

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
      end - start + 1 > 120 ||
      start > lines.length
    ) {
      throw new Error(
        'Invalid line range. Maximum range is 120 lines.'
      );
    }

    end = Math.min(end, lines.length);
  }

  const selected = lines.slice(
    start - 1,
    end
  );

  const output = selected
    .map((line, index) => {
      return `${start + index}: ${redactSensitive(line)}`;
    })
    .join('\n');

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
    content: output,
  };
}

/* ============================================================
   EXPORTS
============================================================ */

module.exports = {
  searchVanessaCode,
  findVanessaFunctions,
  readVanessaFile,
};
