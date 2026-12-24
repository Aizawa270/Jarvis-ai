
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(
  '/var/lib/jarvis/workspaces/vanessa-source'
);

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'data',
  'logs',
  'backups',
  'coverage',
]);

const EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.json', '.md',
  '.sql', '.py', '.sh', '.yml', '.yaml',
  '.txt', '.ts',
]);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that',
  'this', 'what', 'where', 'when', 'which',
  'does', 'how', 'work', 'works', 'working',
  'explain', 'tell', 'show', 'find', 'search',
  'read', 'code', 'codebase', 'vanessa', 'file',
  'files', 'function', 'functions', 'please',
  'about', 'into', 'there', 'their', 'have',
  'using', 'could', 'would', 'should', 'can',
  'you', 'your', 'me', 'my', 'want', 'need',
  'make', 'give', 'look', 'check', 'help',
  'exactly', 'after', 'before', 'happens',
  'happen', 'include', 'every', 'actual',
  'source', 'confirmed', 'behavior', 'details',
  'inside', 'are', 'its', 'all', 'doesnt',
  'please', 'explain', 'implemented',
]);

const RESERVED_METHODS = new Set([
  'if', 'for', 'while', 'switch', 'catch',
  'function', 'return', 'throw', 'try',
  'finally', 'else', 'do', 'with',
]);

const MAX_FILES = 900;
const MAX_FILE_BYTES = 300 * 1024;
const MAX_CONTEXT = 4500;
const MAX_PRIMARY_FILES = 4;
const MAX_FUNCTIONS = 5;
const MAX_FUNCTION_CHARS = 1050;

const ALIASES = {
  repayment: ['repay', 'repayments', 'payment', 'payments'],
  repayments: ['repay', 'repayment', 'payment', 'payments'],
  repay: ['repayment', 'repayments', 'payment', 'payments'],
  interest: ['rate', 'percentage', 'apr'],
  validation: ['validate', 'assert', 'required'],
  limit: ['limits', 'maximum', 'minimum', 'max', 'min'],
  limits: ['limit', 'maximum', 'minimum', 'max', 'min'],
  issuing: ['issue', 'issuance', 'disburse', 'create'],
  issue: ['issuing', 'issuance', 'disburse', 'create'],
  database: ['db', 'sqlite', 'prepare'],
  schema: ['create', 'table', 'pragma'],
  sql: ['select', 'insert', 'update', 'delete', 'prepare'],
  failure: ['failures', 'error', 'catch', 'rollback', 'throw'],
  failures: ['failure', 'error', 'catch', 'rollback', 'throw'],
};

function insideRoot(candidate) {
  const full = path.resolve(candidate);

  return (
    full === ROOT ||
    full.startsWith(`${ROOT}${path.sep}`)
  );
}

function isAllowedFile(file) {
  const name = path.basename(file).toLowerCase();
  const ext = path.extname(file).toLowerCase();

  return (
    EXTENSIONS.has(ext) &&
    name !== '.env' &&
    !name.startsWith('.env.') &&
    !/\.(?:sqlite|sqlite3|db|pem|key|p12|pfx|log|bak|zip|gz)$/i.test(name)
  );
}

function collectFiles(dir = ROOT, output = []) {
  if (output.length >= MAX_FILES) {
    return output;
  }

  let entries;

  try {
    entries = fs.readdirSync(dir, {
      withFileTypes: true,
    });
  } catch {
    return output;
  }

  entries.sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  for (const entry of entries) {
    if (output.length >= MAX_FILES) break;

    if (entry.isSymbolicLink()) continue;

    const full = path.join(dir, entry.name);

    if (!insideRoot(full)) continue;

    if (entry.isDirectory()) {
      if (
        !SKIP_DIRS.has(entry.name) &&
        !entry.name.startsWith('.')
      ) {
        collectFiles(full, output);
      }

      continue;
    }

    if (
      !entry.isFile() ||
      !isAllowedFile(full)
    ) {
      continue;
    }

    try {
      if (
        fs.statSync(full).size <= MAX_FILE_BYTES
      ) {
        output.push(full);
      }
    } catch {
      // Ignore inaccessible files.
    }
  }

  return output;
}

function relative(file) {
  return path.relative(ROOT, file)
    .split(path.sep)
    .join('/');
}

function readSource(file) {
  if (!insideRoot(file) || !isAllowedFile(file)) {
    return null;
  }

  try {
    const stat = fs.lstatSync(file);

    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size > MAX_FILE_BYTES
    ) {
      return null;
    }

    const realRoot = fs.realpathSync(ROOT);
    const realFile = fs.realpathSync(file);

    if (
      !realFile.startsWith(`${realRoot}${path.sep}`)
    ) {
      return null;
    }

    const content = fs.readFileSync(
      realFile,
      'utf8'
    );

    if (content.includes('\u0000')) {
      return null;
    }

    return content;
  } catch {
    return null;
  }
}

function redactSource(content) {
  let safe = String(content);

  safe = safe.replace(
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|bot[_-]?token|client[_-]?secret|password|passwd|secret|authorization)\s*[:=]\s*)(['"`])[^'"`\r\n]*\2/gi,
    (_match, prefix, quote) =>
      `${prefix}${quote}[REDACTED]${quote}`
  );

  safe = safe.replace(
    /\bAKIA[0-9A-Z]{16}\b/g,
    '[REDACTED_AWS_KEY]'
  );

  safe = safe.replace(
    /\b[\w-]{20,}\.[\w-]{6,}\.[\w-]{20,}\b/g,
    '[REDACTED_TOKEN]'
  );

  safe = safe.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]'
  );

  return safe;
}

function tokenize(value) {
  return String(value)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9_$]+/g) || [];
}

function termsFrom(prompt) {
  const words = tokenize(prompt);
  const seen = new Set();
  const terms = [];

  for (const word of words) {
    if (
      word.length < 3 ||
      STOP_WORDS.has(word) ||
      seen.has(word)
    ) {
      continue;
    }

    seen.add(word);
    terms.push(word);
  }

  for (const term of [...terms]) {
    for (const alias of ALIASES[term] || []) {
      if (!seen.has(alias)) {
        seen.add(alias);
        terms.push(alias);
      }
    }
  }

  return terms.slice(0, 25);
}

function escapeRegex(value) {
  return String(value).replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&'
  );
}

function countOccurrences(text, term, cap = 12) {
  const pattern = new RegExp(
    escapeRegex(term),
    'gi'
  );

  let count = 0;
  let match;

  while (
    (match = pattern.exec(String(text))) &&
    count < cap
  ) {
    count++;
  }

  return count;
}

function fileScore(file, content, terms) {
  const name = relative(file).toLowerCase();
  const base = path.basename(
    name,
    path.extname(name)
  );

  let score = 0;

  for (const term of terms) {
    if (base === term) score += 180;
    else if (base.includes(term)) score += 100;
    else if (name.includes(term)) score += 45;

    score += Math.min(
      8,
      countOccurrences(content, term, 8)
    ) * 3;
  }

  return score;
}

// ------------------------------------------------------------
// FUNCTION INDEXING
// ------------------------------------------------------------

function findMatchingBrace(source, openIndex) {
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;

  for (
    let index = openIndex;
    index < source.length;
    index++
  ) {
    const char = source[index];
    const next = source[index + 1];

    if (lineComment) {
      if (char === '\n') lineComment = false;
      continue;
    }

    if (blockComment) {
      if (char === '*' && next === '/') {
        blockComment = false;
        index++;
      }
      continue;
    }

    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }

      if (char === '\\') {
        escaped = true;
        continue;
      }

      if (char === quote) {
        quote = null;
      }

      continue;
    }

    if (char === '/' && next === '/') {
      lineComment = true;
      index++;
      continue;
    }

    if (char === '/' && next === '*') {
      blockComment = true;
      index++;
      continue;
    }

    if (
      char === '"' ||
      char === "'" ||
      char === '`'
    ) {
      quote = char;
      continue;
    }

    if (char === '{') depth++;

    if (char === '}') {
      depth--;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

function findFunctionBlocks(content) {
  const source = String(content);
  const lines = source.split(/\r?\n/);
  const functions = [];
  const seen = new Set();

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];

    let match =
      line.match(/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/) ||
      line.match(/^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/) ||
      line.match(/^\s*(?:static\s+)?(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{/);

    if (!match) continue;

    const name = match[1];

    if (
      RESERVED_METHODS.has(name) ||
      seen.has(`${name}:${lineIndex}`)
    ) {
      continue;
    }

    const startOffset = lines
      .slice(0, lineIndex)
      .reduce((total, item) => total + item.length + 1, 0);

    const openIndex = source.indexOf(
      '{',
      startOffset
    );

    if (
      openIndex < 0 ||
      openIndex - startOffset > 700
    ) {
      continue;
    }

    const closeIndex = findMatchingBrace(
      source,
      openIndex
    );

    if (closeIndex < 0) continue;

    const code = source.slice(
      startOffset,
      closeIndex + 1
    );

    if (code.length < 20) continue;

    seen.add(`${name}:${lineIndex}`);

    functions.push({
      name,
      startLine: lineIndex + 1,
      endLine: lineIndex + code.split('\n').length,
      code,
    });
  }

  return functions;
}

function functionScore(item, terms) {
  const nameWords = tokenize(item.name);
  let score = 0;

  for (const term of terms) {
    if (nameWords.includes(term)) {
      score += 55;
    } else if (item.name.toLowerCase().includes(term)) {
      score += 25;
    }

    score += Math.min(
      5,
      countOccurrences(item.code, term, 5)
    ) * 3;
  }

  return score;
}

// ------------------------------------------------------------
// SQL AND SOURCE EXCERPTS
// ------------------------------------------------------------

function getSqlContext(content) {
  const lines = String(content).split(/\r?\n/);
  const selected = new Set();

  const pattern =
    /\.prepare\s*\(|CREATE\s+TABLE|PRAGMA|INSERT\s+INTO|UPDATE\s+\w+|SELECT\b|DELETE\s+FROM|db\.transaction/i;

  for (let index = 0; index < lines.length; index++) {
    if (!pattern.test(lines[index])) continue;

    for (
      let offset = Math.max(0, index - 1);
      offset <= Math.min(lines.length - 1, index + 5);
      offset++
    ) {
      selected.add(offset);
    }
  }

  const ordered = [...selected].sort((a, b) => a - b);
  const output = [];
  let used = 0;

  for (const index of ordered) {
    const line = `${index + 1}: ${lines[index]}`;

    if (used + line.length > 950) break;

    output.push(line);
    used += line.length;
  }

  return output.join('\n');
}

function getMatchingExcerpts(content, terms) {
  const lines = String(content).split(/\r?\n/);
  const chosen = [];
  const used = new Set();

  for (let index = 0; index < lines.length; index++) {
    const lower = lines[index].toLowerCase();

    const matched = terms.some(term =>
      lower.includes(term)
    );

    if (!matched) continue;

    for (
      let offset = Math.max(0, index - 3);
      offset <= Math.min(lines.length - 1, index + 5);
      offset++
    ) {
      if (used.has(offset)) continue;

      used.add(offset);
      chosen.push(
        `${offset + 1}: ${lines[offset]}`
      );
    }

    if (chosen.join('\n').length > 1300) break;
  }

  return chosen.join('\n').slice(0, 1300);
}

// ------------------------------------------------------------
// EXPLICIT FILE LOOKUP
// ------------------------------------------------------------

function requestedFile(prompt, files) {
  const match = String(prompt).match(
    /(?:^|\s)([A-Za-z0-9_./-]+\.(?:js|cjs|mjs|json|md|sql|py|sh|yml|yaml|txt|ts))\b/
  );

  if (!match) return null;

  const requested = match[1];

  const candidate = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(ROOT, requested);

  if (!insideRoot(candidate)) return null;

  return files.includes(candidate)
    ? candidate
    : null;
}

// ------------------------------------------------------------
// MAIN REPOSITORY RETRIEVAL
// ------------------------------------------------------------

function getRepositoryContext(prompt) {
  const terms = termsFrom(prompt);
  const files = collectFiles();

  if (!files.length) {
    return 'VANESSA REPOSITORY: No readable source files were found.';
  }

  const requested = requestedFile(prompt, files);
  const ranked = [];

  for (const file of files) {
    const raw = readSource(file);

    if (raw === null) continue;

    const content = redactSource(raw);
    let score = fileScore(file, content, terms);

    if (file === requested) {
      score += 10000;
    }

    if (score > 0) {
      ranked.push({
        file,
        name: relative(file),
        content,
        score,
      });
    }
  }

  ranked.sort((a, b) =>
    b.score - a.score ||
    a.name.localeCompare(b.name)
  );

  if (!ranked.length) {
    return [
      'VANESSA REPOSITORY SEARCH',
      `No source matches were found for: ${terms.join(', ')}.`,
      `Files scanned: ${files.length}.`,
    ].join('\n');
  }

  const primary = ranked.slice(
    0,
    MAX_PRIMARY_FILES
  );

  const header = [
    'VANESSA REPOSITORY RETRIEVAL',
    `READ-ONLY SOURCE: ${ROOT}`,
    `FILES SCANNED: ${files.length}`,
    `MATCHING FILES: ${ranked.length}`,
    `SEARCH TERMS: ${terms.join(', ')}`,
    `MATCHED FILES: ${primary.map(item => item.name).join(', ')}`,
    'Source line numbers refer to the original files.',
    'Only supplied source establishes implementation behavior.',
  ].join('\n');

  const sections = [];
  const allFunctions = [];

  for (const item of primary) {
    const functions = findFunctionBlocks(
      item.content
    );

    for (const fn of functions) {
      const score = functionScore(fn, terms);

      if (score > 0) {
        allFunctions.push({
          ...fn,
          file: item.name,
          score,
        });
      }
    }

    sections.push({
      priority: 2,
      text: [
        `SOURCE FILE: ${item.name}`,
        `RELEVANCE SCORE: ${item.score}`,
        `TOTAL LINES: ${item.content.split(/\r?\n/).length}`,
      ].join('\n'),
    });
  }

  allFunctions.sort((a, b) =>
    b.score - a.score ||
    a.file.localeCompare(b.file) ||
    a.startLine - b.startLine
  );

  const chosenFunctions = allFunctions.slice(
    0,
    MAX_FUNCTIONS
  );

  for (const fn of chosenFunctions) {
    const code = fn.code.length > MAX_FUNCTION_CHARS
      ? `${fn.code.slice(0, MAX_FUNCTION_CHARS)}\n[Function excerpt truncated]`
      : fn.code;

    sections.push({
      priority: 1,
      text: [
        `SOURCE FUNCTION: ${fn.name}`,
        `FILE: ${fn.file}`,
        `LINES: ${fn.startLine}-${fn.endLine}`,
        code,
      ].join('\n'),
    });
  }

  // Retrieve prepared statements, table definitions and SQL.
  for (const item of primary.slice(0, 2)) {
    const sql = getSqlContext(item.content);

    if (sql) {
      sections.push({
        priority: 1,
        text: [
          `DATABASE / SQL SOURCE: ${item.name}`,
          sql,
        ].join('\n'),
      });
    }
  }

  // Fallback to relevant original source lines when no
  // function definitions were identified.
  if (!chosenFunctions.length) {
    for (const item of primary) {
      const excerpt = getMatchingExcerpts(
        item.content,
        terms
      );

      if (excerpt) {
        sections.push({
          priority: 1,
          text: [
            `SOURCE EXCERPTS: ${item.name}`,
            excerpt,
          ].join('\n'),
        });
      }
    }
  }

  sections.sort((a, b) =>
    a.priority - b.priority
  );

  let output = header;

  for (const section of sections) {
    const addition = `\n\n${section.text}`;

    if (output.length + addition.length > MAX_CONTEXT) {
      continue;
    }

    output += addition;
  }

  if (output.length >= MAX_CONTEXT - 20) {
    output += '\n[Repository context reached its size limit.]';
  }

  return output;
}

module.exports = {
  getRepositoryContext,
};
