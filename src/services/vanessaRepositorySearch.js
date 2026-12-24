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
  'coverage',
]);

const EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.json',
  '.md', '.sql', '.py', '.sh',
  '.yml', '.yaml', '.txt', '.ts',
]);

const STOP = new Set([
  'the', 'and', 'for', 'with', 'from',
  'that', 'this', 'what', 'where', 'when',
  'which', 'does', 'how', 'work', 'works',
  'working', 'explain', 'tell', 'show',
  'find', 'search', 'read', 'code',
  'codebase', 'vanessa', 'file', 'files',
  'function', 'functions', 'command',
  'commands', 'cmd', 'please', 'about',
  'into', 'there', 'their', 'have',
  'using', 'could', 'would', 'should',
  'can', 'you', 'your', 'me', 'my',
  'want', 'need', 'make', 'give', 'look',
  'check', 'help', 'implementation',
  'exactly', 'after', 'before', 'happens',
  'happen', 'include', 'every', 'actual',
  'source', 'confirmed', 'behavior',
  'details', 'trace', 'inside', 'its', 'are',
]);

const MAX_FILES = 600;
const MAX_FILE_BYTES = 250 * 1024;
const MAX_CONTEXT = 5200;

function insideRoot(candidate) {
  const full = path.resolve(candidate);

  return full === ROOT ||
    full.startsWith(`${ROOT}${path.sep}`);
}

function allowed(file) {
  const name = path.basename(file).toLowerCase();
  const ext = path.extname(file).toLowerCase();

  return EXTENSIONS.has(ext) &&
    name !== '.env' &&
    !name.startsWith('.env.') &&
    !/\.(sqlite|sqlite3|db|pem|key|p12|pfx|log|bak|zip|gz)$/i.test(name);
}

function collect(dir = ROOT, out = []) {
  let entries;

  try {
    entries = fs.readdirSync(dir, {
      withFileTypes: true,
    });
  } catch {
    return out;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (out.length >= MAX_FILES) break;
    if (entry.isSymbolicLink()) continue;

    const full = path.join(dir, entry.name);

    if (!insideRoot(full)) continue;

    if (entry.isDirectory()) {
      if (
        !SKIP_DIRS.has(entry.name) &&
        !entry.name.startsWith('.')
      ) {
        collect(full, out);
      }
    } else if (entry.isFile() && allowed(full)) {
      try {
        if (fs.statSync(full).size <= MAX_FILE_BYTES) {
          out.push(full);
        }
      } catch {
        // Skip files that disappear during scanning.
      }
    }
  }

  return out;
}

function readSource(file) {
  if (!insideRoot(file) || !allowed(file)) {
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

    const stat = fs.statSync(file);

    if (stat.size > MAX_FILE_BYTES) {
      return null;
    }

    const data = fs.readFileSync(file, 'utf8');

    return data.includes('\u0000') ? null : data;
  } catch {
    return null;
  }
}

function relative(file) {
  return path.relative(ROOT, file)
    .split(path.sep)
    .join('/');
}

function termsFrom(prompt) {
  const raw = String(prompt).match(
    /[A-Za-z_$][A-Za-z0-9_$-]*/g
  ) || [];

  const seen = new Set();

  return raw
    .map(word => word.toLowerCase())
    .filter(word => {
      if (
        word.length < 3 ||
        STOP.has(word) ||
        seen.has(word)
      ) {
        return false;
      }

      seen.add(word);
      return true;
    })
    .slice(0, 8);
}

function occurrences(text, term) {
  const source = text.toLowerCase();

  let count = 0;
  let at = 0;

  while (
    (at = source.indexOf(term, at)) !== -1 &&
    count < 12
  ) {
    count++;
    at += term.length;
  }

  return count;
}

function score(file, content, terms) {
  const name = file.toLowerCase();

  let total = 0;

  for (const term of terms) {
    if (name.includes(term)) {
      total += 14;
    }

    total += occurrences(content, term);
  }

  return total;
}

function formatLines(lines, start, end) {
  return lines
    .slice(start, end + 1)
    .map((line, index) =>
      `${start + index + 1}: ${line}`
    )
    .join('\n');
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

function excerpts(content, terms, filenameMatched) {
  const lines = content.split(/\r?\n/);
  const hits = [];

  for (let i = 0; i < lines.length; i++) {
    if (
      terms.some(term =>
        lines[i].toLowerCase().includes(term)
      )
    ) {
      hits.push(i);
    }
  }

  if (!hits.length && filenameMatched) {
    const end = Math.min(lines.length - 1, 69);

    return `LINES 1-${end + 1}\n${
      formatLines(lines, 0, end)
    }`;
  }

  const ranges = [];

  for (const hit of hits) {
    const start = Math.max(0, hit - 9);
    const end = Math.min(lines.length - 1, hit + 18);

    const last = ranges[ranges.length - 1];

    if (last && start <= last.end + 2) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }

    if (ranges.length >= 3) break;
  }

  return ranges
    .map(range =>
      `LINES ${range.start + 1}-${range.end + 1}\n${
        formatLines(lines, range.start, range.end)
      }`
    )
    .join('\n\n');
}

function importedPaths(file, content) {
  const found = new Set();

  const pattern =
    /(?:require\s*\(\s*|from\s*|import\s*)['"](\.[^'"]+)['"]/g;

  let match;

  while (
    (match = pattern.exec(content)) &&
    found.size < 12
  ) {
    found.add(match[1]);
  }

  const resolved = [];

  for (const request of found) {
    const base = path.resolve(
      path.dirname(file),
      request
    );

    if (!insideRoot(base)) continue;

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
        !allowed(candidate)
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

    if (resolved.length >= 2) break;
  }

  return resolved;
}

function getRepositoryContext(prompt) {
  const terms = termsFrom(prompt);

  if (!terms.length) return '';

  const files = collect();
  const ranked = [];

  // Search filenames AND source contents across the snapshot.
  for (const file of files) {
    const content = readSource(file);

    if (content === null) continue;

    const name = relative(file);
    const value = score(name, content, terms);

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
      'VANESSA REPOSITORY SEARCH:',
      `No source matches for ${terms.join(', ')}.`,
      `Files scanned: ${files.length}.`,
    ].join('\n');
  }

  const primary = ranked.slice(0, 3);
  const sections = [];
  const included = new Set(
    primary.map(item => item.file)
  );

  // Retrieve relevant sections from the best matching files.
  for (const item of primary) {
    const content = readSource(item.file);

    if (content === null) continue;

    const nameMatch = terms.some(term =>
      item.name.toLowerCase().includes(term)
    );

    sections.push([
      `SOURCE FILE: ${item.name}`,
      `RELEVANCE SCORE: ${item.score}`,
      `TOTAL LINES: ${content.split(/\r?\n/).length}`,
      excerpts(
        redactSource(content),
        terms,
        nameMatch
      ),
    ].join('\n'));
  }

  // Follow local imports into related handlers and services.
  let relatedCount = 0;

  for (const item of primary) {
    const sourceContent = readSource(item.file);

    if (sourceContent === null) continue;

    for (const imported of importedPaths(
      item.file,
      sourceContent
    )) {
      if (included.has(imported)) continue;

      included.add(imported);

      const content = readSource(imported);

      if (content === null) continue;

      const lines = content.split(/\r?\n/);

      sections.push([
        `RELATED IMPORTED FILE: ${relative(imported)}`,
        `IMPORTED BY: ${item.name}`,
        `TOTAL LINES: ${lines.length}`,
        excerpts(
          redactSource(content),
          terms,
          true
        ),
      ].join('\n'));

      relatedCount++;

      if (relatedCount >= 2) break;
    }

    if (relatedCount >= 2) break;
  }

  let output = '';

  for (const section of sections) {
    const next = `${section}\n\n`;

    if (output.length + next.length > MAX_CONTEXT) {
      break;
    }

    output += next;
  }

  return [
    'VANESSA REPOSITORY SEARCH',
    `READ-ONLY SNAPSHOT: ${ROOT}`,
    `SEARCH TERMS: ${terms.join(', ')}`,
    `FILES SCANNED: ${files.length}`,
    'The following excerpts are source code with original line numbers.',
    'Use only supplied evidence. Do not assume unseen functions or behavior.',
    output || 'Matches were found, but the context limit prevented excerpts from being included.',
  ].join('\n\n');
}

module.exports = {
  getRepositoryContext,
};
