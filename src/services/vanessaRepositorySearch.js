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

  return (
    full === ROOT ||
    full.startsWith(`${ROOT}${path.sep}`)
  );
}

// ============================================================
// FILE COLLECTION
// ============================================================

function allowed(file) {
  const name = path.basename(file).toLowerCase();
  const ext = path.extname(file).toLowerCase();

  return (
    EXTENSIONS.has(ext) &&
    name !== '.env' &&
    !name.startsWith('.env.') &&
    !/\.(sqlite|sqlite3|db|pem|key|p12|pfx|log|bak|zip|gz)$/i.test(name)
  );
}

function collect(dir = ROOT, out = []) {
  if (out.length >= MAX_FILES) {
    return out;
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

    return out;
  }

  entries.sort((a, b) =>
    a.name.localeCompare(b.name)
  );

  for (const entry of entries) {
    if (out.length >= MAX_FILES) {
      break;
    }

    // Never follow symlinks.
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
        collect(full, out);
      }

      continue;
    }

    if (entry.isFile() && allowed(full)) {
      try {
        const stat = fs.statSync(full);

        if (stat.size <= MAX_FILE_BYTES) {
          out.push(full);
        }
      } catch {
        // Skip inaccessible files.
      }
    }
  }

  return out;
}

// ============================================================
// SAFE FILE READING
// ============================================================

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

// ============================================================
// RELEVANCE SCORING
// ============================================================

function occurrences(text, term) {
  const source = String(text).toLowerCase();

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
      // A matching filename gets priority.
      total += 20;
    }

    total += occurrences(content, term);
  }

  return total;
}

// ============================================================
// SOURCE REDACTION
// ============================================================

function redactSource(content) {
  let safe = String(content);

  // Redact obvious inline secrets.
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

  // Redact private-key blocks.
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

function excerpts(
  content,
  terms,
  filenameMatched,
  maxChars = 1050
) {
  const lines = String(content).split(/\r?\n/);
  const hits = [];

  // Locate matching source lines.
  for (let i = 0; i < lines.length; i++) {
    if (
      terms.some(term =>
        lines[i].toLowerCase().includes(term)
      )
    ) {
      hits.push(i);
    }
  }

  const ranges = [];

  // If the filename matched but there are no content
  // matches, return the beginning of the file.
  if (!hits.length && filenameMatched) {
    ranges.push({
      start: 0,
      end: Math.min(lines.length - 1, 30),
    });
  } else {
    for (const hit of hits.slice(0, 6)) {
      const start = Math.max(0, hit - 4);
      const end = Math.min(lines.length - 1, hit + 9);

      const last = ranges[ranges.length - 1];

      if (last && start <= last.end + 2) {
        last.end = Math.max(last.end, end);
      } else {
        ranges.push({
          start,
          end,
        });
      }

      if (ranges.length >= 4) {
        break;
      }
    }
  }

  const output = [];
  let used = 0;

  const limit = Math.max(250, maxChars);

  function append(text) {
    if (used >= limit) {
      return false;
    }

    const remaining = limit - used;

    if (text.length <= remaining) {
      output.push(text);
      used += text.length;
      return true;
    }

    const marker = '\n[Excerpt truncated]';

    output.push(
      text.slice(
        0,
        Math.max(0, remaining - marker.length)
      ) + marker
    );

    used = limit;

    return false;
  }

  for (const range of ranges) {
    if (
      !append(
        `\nLINES ${range.start + 1}-${range.end + 1}\n`
      )
    ) {
      break;
    }

    for (
      let i = range.start;
      i <= range.end;
      i++
    ) {
      const line = lines[i].length > 300
        ? `${lines[i].slice(0, 300)} ...`
        : lines[i];

      if (!append(`${i + 1}: ${line}\n`)) {
        break;
      }
    }

    if (used >= limit) {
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
        // Try the next possible extension.
      }
    }

    if (resolved.length >= 2) {
      break;
    }
  }

  return resolved;
}

// ============================================================
// COMPLETE REPOSITORY SEARCH
// ============================================================

function getRepositoryContext(prompt) {
  const terms = termsFrom(prompt);

  if (!terms.length) {
    return '';
  }

  const files = collect();
  const ranked = [];

  // Search every eligible source file.
  for (const file of files) {
    const content = readSource(file);

    if (content === null) {
      continue;
    }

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

  // Retrieve the three most relevant files.
  const primary = ranked.slice(0, 3);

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
      1050
    );

    sections.push([
      `SOURCE FILE: ${item.name}`,
      `RELEVANCE SCORE: ${item.score}`,
      `TOTAL LINES: ${content.split(/\r?\n/).length}`,
      excerpt,
    ].join('\n'));
  }

  // Follow relative imports from matching files.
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

      const excerpt = excerpts(
        redactSource(content),
        terms,
        true,
        420
      );

      sections.push([
        `RELATED IMPORTED FILE: ${relative(imported)}`,
        `IMPORTED BY: ${item.name}`,
        `TOTAL LINES: ${content.split(/\r?\n/).length}`,
        excerpt,
      ].join('\n'));

      relatedCount++;

      if (relatedCount >= 2) {
        break;
      }
    }

    if (relatedCount >= 2) {
      break;
    }
  }

  // Build the response incrementally.
  // Crucially, do not discard a result merely because
  // the first source excerpt is larger than the limit.
  const header = [
    'VANESSA REPOSITORY SEARCH',
    `READ-ONLY SNAPSHOT: ${ROOT}`,
    `SEARCH TERMS: ${terms.join(', ')}`,
    `FILES SCANNED: ${files.length}`,
    `MATCHING FILES: ${ranked.length}`,
    `PRIMARY FILES: ${primary.map(item => item.name).join(', ')}`,
    'The following excerpts contain original source line numbers.',
    'Use only supplied evidence. Do not assume unseen functions or behavior.',
  ].join('\n');

  let output = header;

  for (const section of sections) {
    const addition = `\n\n${section}`;

    if (output.length + addition.length <= MAX_CONTEXT) {
      output += addition;
      continue;
    }

    const remaining = MAX_CONTEXT - output.length;

    if (remaining > 100) {
      output += addition.slice(0, remaining);
    }

    break;
  }

  return output;
}

// ============================================================
// EXPORTS
// ============================================================

module.exports = {
  getRepositoryContext,
};
