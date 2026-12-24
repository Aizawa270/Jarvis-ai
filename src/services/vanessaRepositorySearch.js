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
  '.js',
  '.cjs',
  '.mjs',
  '.json',
  '.md',
  '.sql',
  '.py',
  '.sh',
  '.yml',
  '.yaml',
  '.txt',
  '.ts',
]);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this',
  'what', 'where', 'when', 'which', 'does', 'how',
  'work', 'works', 'working', 'explain', 'tell', 'show',
  'find', 'search', 'read', 'code', 'codebase', 'vanessa',
  'file', 'files', 'function', 'functions', 'command',
  'commands', 'cmd', 'please', 'about', 'into', 'there',
  'their', 'have', 'using', 'could', 'would', 'should',
  'can', 'you', 'your', 'me', 'my', 'want', 'need',
  'make', 'give', 'look', 'check', 'help', 'implementation',
  'exactly', 'after', 'before', 'happens', 'happen',
  'include', 'every', 'actual', 'source', 'confirmed',
  'behavior', 'details', 'trace', 'inside', 'its', 'are',
  'continue', 'remaining', 'sections', 'section', 'repeat',
  'entry', 'point', 'entrypoint', 'imports', 'import',
  'called', 'specific', 'complete', 'explanation',
  'relevant', 'related', 'separate', 'following', 'entire',
  'beginning', 'ending', 'end', 'start', 'first', 'last',
  'provide', 'retrieve', 'retrieved', 'supplied', 'provided',
  'original', 'exact', 'line', 'lines', 'number', 'numbers',
  'path', 'paths', 'below', 'above', 'based', 'code',
]);

const MAX_FILES = 700;
const MAX_FILE_BYTES = 300 * 1024;
const MAX_CONTEXT = 5200;
const MAX_PRIMARY_FILES = 3;
const MAX_RELATED_FILES = 2;

const TERM_ALIASES = {
  repayment: ['repay', 'repayments', 'payment', 'payments'],
  repayments: ['repay', 'repayment', 'payment', 'payments'],
  repay: ['repayment', 'repayments', 'payment', 'payments'],

  interest: ['apr', 'rate', 'percentage'],

  validation: ['validate', 'assert', 'required'],

  limit: ['limits', 'maximum', 'minimum', 'max', 'min'],
  limits: ['limit', 'maximum', 'minimum', 'max', 'min'],

  issue: ['issuance', 'disburse', 'create'],
  issuing: ['issue', 'issuance', 'disburse', 'create'],

  database: ['db', 'sqlite', 'prepare'],
  schema: ['create', 'table', 'pragma'],

  sql: ['select', 'insert', 'update', 'delete', 'prepare'],

  failure: ['error', 'catch', 'rollback', 'throw'],
  failures: ['error', 'catch', 'rollback', 'throw'],
};

const TERM_WEIGHTS = {
  loan: 1,
  loans: 1,
  command: 1,
  handler: 1,
  database: 2,
  db: 2,
  sql: 2,
  schema: 2,
};

// ============================================================
// PATH SAFETY
// ============================================================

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

// ============================================================
// FILE COLLECTION
// ============================================================

function collectFiles(dir = ROOT, output = []) {
  if (output.length >= MAX_FILES) {
    return output;
  }

  let entries;

  try {
    entries = fs.readdirSync(dir, {
      withFileTypes: true,
    });
  } catch (error) {
    console.error(
      '[JARVIS Repository] Cannot scan directory:',
      dir,
      error.message
    );

    return output;
  }

  entries.sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  for (const entry of entries) {
    if (output.length >= MAX_FILES) {
      break;
    }

    if (entry.isSymbolicLink()) {
      continue;
    }

    const full = path.join(dir, entry.name);

    if (!insideRoot(full)) {
      continue;
    }

    if (entry.isDirectory()) {
      if (
        !SKIP_DIRS.has(entry.name) &&
        !entry.name.startsWith('.')
      ) {
        collectFiles(full, output);
      }

      continue;
    }

    if (!entry.isFile() || !isAllowedFile(full)) {
      continue;
    }

    try {
      if (fs.statSync(full).size <= MAX_FILE_BYTES) {
        output.push(full);
      }
    } catch {
      // Ignore inaccessible files.
    }
  }

  return output;
}

// ============================================================
// SAFE SOURCE READING
// ============================================================

function readSource(file) {
  if (!insideRoot(file) || !isAllowedFile(file)) {
    return null;
  }

  try {
    const linkStat = fs.lstatSync(file);

    if (
      linkStat.isSymbolicLink() ||
      !linkStat.isFile()
    ) {
      return null;
    }

    const realRoot = fs.realpathSync(ROOT);
    const realFile = fs.realpathSync(file);

    if (
      realFile !== realRoot &&
      !realFile.startsWith(`${realRoot}${path.sep}`)
    ) {
      return null;
    }

    const stat = fs.statSync(realFile);

    if (stat.size > MAX_FILE_BYTES) {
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

function relative(file) {
  return path.relative(ROOT, file)
    .split(path.sep)
    .join('/');
}

// ============================================================
// SEARCH TERMS
// ============================================================

function termsFrom(prompt) {
  const raw = String(prompt).match(
    /[A-Za-z_$][A-Za-z0-9_$-]*/g
  ) || [];

  const seen = new Set();
  const terms = [];

  for (const word of raw) {
    const term = word.toLowerCase();

    if (
      term.length < 3 ||
      STOP_WORDS.has(term) ||
      seen.has(term)
    ) {
      continue;
    }

    seen.add(term);
    terms.push(term);
  }

  const expanded = [...terms];

  for (const term of terms) {
    for (const alias of TERM_ALIASES[term] || []) {
      if (!seen.has(alias)) {
        seen.add(alias);
        expanded.push(alias);
      }
    }
  }

  return expanded.slice(0, 16);
}

// ============================================================
// RELEVANCE SCORING
// ============================================================

function termWeight(term) {
  return TERM_WEIGHTS[term] || 4;
}

function countOccurrences(text, term, cap = 20) {
  const source = String(text).toLowerCase();
  const needle = String(term).toLowerCase();

  if (!needle) {
    return 0;
  }

  let count = 0;
  let position = 0;

  while (
    (position = source.indexOf(needle, position)) !== -1 &&
    count < cap
  ) {
    count++;
    position += needle.length;
  }

  return count;
}

function fileScore(file, content, terms) {
  const rel = relative(file).toLowerCase();

  const base = path.basename(
    rel,
    path.extname(rel)
  );

  let score = 0;

  for (const term of terms) {
    const weight = termWeight(term);

    if (base === term) {
      score += 140 * weight;
    } else if (base.includes(term)) {
      score += 65 * weight;
    } else if (rel.includes(term)) {
      score += 35 * weight;
    }

    score +=
      Math.min(
        12,
        countOccurrences(content, term, 12)
      ) * weight;
  }

  return score;
}

// ============================================================
// SOURCE REDACTION
// ============================================================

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
    block => block
      .split(/\r?\n/)
      .map((line, index, array) =>
        index === 0 || index === array.length - 1
          ? '[REDACTED_PRIVATE_KEY]'
          : '[REDACTED]'
      )
      .join('\n')
  );

  return safe;
}

// ============================================================
// LINE-NUMBERED EXCERPTS
// ============================================================

function formatLines(lines, start, end) {
  return lines
    .slice(start, end + 1)
    .map((line, index) =>
      `${start + index + 1}: ${line}`
    )
    .join('\n');
}

function buildLineRanges(lines, terms, filenameMatched) {
  const candidates = [];

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].toLowerCase();

    let score = 0;

    for (const term of terms) {
      const occurrences = countOccurrences(
        line,
        term,
        4
      );

      if (occurrences) {
        score += occurrences * termWeight(term);
      }
    }

    if (score > 0) {
      candidates.push({
        line: index,
        score,
      });
    }
  }

  candidates.sort((a, b) =>
    b.score - a.score ||
    a.line - b.line
  );

  const selected = [];

  for (const candidate of candidates) {
    const overlaps = selected.some(item =>
      Math.abs(item.line - candidate.line) < 13
    );

    if (overlaps) {
      continue;
    }

    selected.push(candidate);

    if (selected.length >= 7) {
      break;
    }
  }

  const ranges = [];

  // Include the beginning of filename-matched files.
  // This helps retrieve imports and command metadata.
  if (filenameMatched && lines.length) {
    ranges.push({
      start: 0,
      end: Math.min(lines.length - 1, 18),
      priority: 1,
    });
  }

  // Include matching source sections throughout the file.
  for (const item of selected) {
    ranges.push({
      start: Math.max(0, item.line - 5),
      end: Math.min(lines.length - 1, item.line + 12),
      priority: item.score + 10,
    });
  }

  ranges.sort((a, b) =>
    a.start - b.start
  );

  const merged = [];

  for (const range of ranges) {
    const last = merged[merged.length - 1];

    if (last && range.start <= last.end + 2) {
      last.end = Math.max(last.end, range.end);
      last.priority = Math.max(
        last.priority,
        range.priority
      );
    } else {
      merged.push({ ...range });
    }
  }

  // Prioritize the most relevant sections.
  // Every excerpt still retains its original line numbers.
  return merged.sort((a, b) =>
    b.priority - a.priority
  );
}

function excerpts(
  content,
  terms,
  filenameMatched,
  maxChars = 1450
) {
  const lines = String(content).split(/\r?\n/);

  const ranges = buildLineRanges(
    lines,
    terms,
    filenameMatched
  );

  const output = [];
  let used = 0;

  for (const range of ranges) {
    if (used >= maxChars) {
      break;
    }

    const heading =
      `\nLINES ${range.start + 1}-${range.end + 1}\n`;

    const headingRoom = maxChars - used;

    if (heading.length > headingRoom) {
      break;
    }

    output.push(heading);
    used += heading.length;

    const block = formatLines(
      lines,
      range.start,
      range.end
    );

    const remaining = maxChars - used;

    if (block.length <= remaining) {
      output.push(block);
      used += block.length;
    } else {
      output.push(
        `${block.slice(0, Math.max(0, remaining - 24))}\n[Excerpt truncated]`
      );

      used = maxChars;
      break;
    }
  }

  return output.join('');
}

// ============================================================
// IMPORT DISCOVERY
// ============================================================

function importedPaths(file, content) {
  const found = new Set();

  const pattern =
    /(?:require\s*\(\s*|from\s*|import\s*)['"](\.[^'"]+)['"]/g;

  let match;

  while (
    (match = pattern.exec(content)) &&
    found.size < 20
  ) {
    found.add(match[1]);
  }

  const resolved = [];

  for (const request of found) {
    const base = path.resolve(
      path.dirname(file),
      request
    );

    if (!insideRoot(base)) {
      continue;
    }

    const candidates = path.extname(base)
      ? [base]
      : [
          `${base}.js`,
          `${base}.cjs`,
          `${base}.mjs`,
          `${base}.json`,
          `${base}.ts`,
          path.join(base, 'index.js'),
        ];

    for (const candidate of candidates) {
      if (
        !insideRoot(candidate) ||
        !isAllowedFile(candidate)
      ) {
        continue;
      }

      try {
        if (fs.statSync(candidate).isFile()) {
          resolved.push(candidate);
          break;
        }
      } catch {
        // Try the next extension.
      }
    }
  }

  return [...new Set(resolved)];
}

// ============================================================
// CONTEXT BUILDER
// ============================================================

function appendWithinLimit(
  output,
  section,
  maxChars = MAX_CONTEXT
) {
  const addition = `\n\n${section}`;
  const remaining = maxChars - output.length;

  if (remaining <= 0) {
    return output;
  }

  if (addition.length <= remaining) {
    return output + addition;
  }

  if (remaining > 120) {
    return (
      output +
      addition.slice(0, remaining - 25) +
      '\n[Context truncated]'
    );
  }

  return output;
}

// ============================================================
// COMPLETE REPOSITORY SEARCH
// ============================================================

function getRepositoryContext(prompt) {
  const terms = termsFrom(prompt);

  if (!terms.length) {
    return '';
  }

  const files = collectFiles();
  const ranked = [];

  // Search every allowed source file.
  // No source code is executed.
  for (const file of files) {
    const content = readSource(file);

    if (content === null) {
      continue;
    }

    const name = relative(file);

    const value = fileScore(
      file,
      content,
      terms
    );

    if (value > 0) {
      ranked.push({
        file,
        name,
        score: value,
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
      `No source matches for: ${terms.join(', ')}.`,
      `Files scanned: ${files.length}.`,
    ].join('\n');
  }

  // Retrieve the strongest matching files.
  const primary = ranked.slice(
    0,
    MAX_PRIMARY_FILES
  );

  const sections = [];

  const included = new Set(
    primary.map(item => item.file)
  );

  for (const item of primary) {
    const content = readSource(item.file);

    if (content === null) {
      continue;
    }

    const filenameMatched = terms.some(term =>
      item.name.toLowerCase().includes(term)
    );

    const excerpt = excerpts(
      redactSource(content),
      terms,
      filenameMatched,
      1450
    );

    sections.push([
      `SOURCE FILE: ${item.name}`,
      `RELEVANCE SCORE: ${item.score}`,
      `TOTAL LINES: ${content.split(/\r?\n/).length}`,
      excerpt || '[No matching line excerpts found.]',
    ].join('\n'));
  }

  // Follow imports into related handlers and services.
  let relatedCount = 0;

  for (const item of primary) {
    const sourceContent = readSource(item.file);

    if (sourceContent === null) {
      continue;
    }

    const imports = importedPaths(
      item.file,
      sourceContent
    );

    for (const imported of imports) {
      if (included.has(imported)) {
        continue;
      }

      included.add(imported);

      const content = readSource(imported);

      if (content === null) {
        continue;
      }

      const relatedTerms = termsFrom(
        `${prompt} ${path.basename(imported)}`
      );

      const excerpt = excerpts(
        redactSource(content),
        relatedTerms,
        true,
        500
      );

      sections.push([
        `RELATED IMPORTED FILE: ${relative(imported)}`,
        `IMPORTED BY: ${item.name}`,
        `TOTAL LINES: ${content.split(/\r?\n/).length}`,
        excerpt || '[No matching excerpts found.]',
      ].join('\n'));

      relatedCount++;

      if (relatedCount >= MAX_RELATED_FILES) {
        break;
      }
    }

    if (relatedCount >= MAX_RELATED_FILES) {
      break;
    }
  }

  // Assemble context without discarding the first useful match.
  let output = [
    'VANESSA REPOSITORY SEARCH',
    `READ-ONLY SNAPSHOT: ${ROOT}`,
    `SEARCH TERMS: ${terms.join(', ')}`,
    `FILES SCANNED: ${files.length}`,
    `MATCHING FILES: ${ranked.length}`,
    `PRIMARY FILES: ${primary.map(item => item.name).join(', ')}`,
    'The following excerpts include original source line numbers.',
    'Use only supplied evidence. Do not assume unseen functions or behavior.',
  ].join('\n');

  for (const section of sections) {
    output = appendWithinLimit(
      output,
      section
    );

    if (output.length >= MAX_CONTEXT) {
      break;
    }
  }

  return output;
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  getRepositoryContext,
};
