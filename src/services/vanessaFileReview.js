'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve('/var/lib/jarvis/workspaces/vanessa-source');
const EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.json', '.md', '.sql', '.py', '.sh', '.yml', '.yaml', '.txt', '.ts']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'logs', 'backups', 'coverage']);

const MAX_FILE_BYTES = 300 * 1024;
const MAX_FILES = 900;
const MAX_TARGET_CHARS = 14000;
const MAX_CONTEXT_CHARS = 20500;
const MAX_IMPORTS = 3;
const MAX_IMPORT_CHARS = 1250;
const MAX_IMPORT_TOTAL = 3600;

function insideRoot(file) {
  const resolved = path.resolve(file);
  return resolved === ROOT || resolved.startsWith(`${ROOT}${path.sep}`);
}

function relative(file) {
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function isAllowed(file) {
  const base = path.basename(file).toLowerCase();

  return EXTENSIONS.has(path.extname(file).toLowerCase()) &&
    base !== '.env' &&
    !base.startsWith('.env.') &&
    !/\.(?:sqlite|sqlite3|db|pem|key|p12|pfx|log|bak|zip|gz)$/i.test(base);
}

function safeFile(candidate) {
  try {
    const absolute = path.resolve(candidate);

    if (!insideRoot(absolute) || !isAllowed(absolute)) {
      return null;
    }

    const stat = fs.lstatSync(absolute);

    if (!stat.isFile() || stat.isSymbolicLink()) {
      return null;
    }

    const real = fs.realpathSync(absolute);

    return insideRoot(real) && isAllowed(real)
      ? real
      : null;
  } catch {
    return null;
  }
}

function redact(source) {
  let text = String(source);

  text = text.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]'
  );

  text = text.replace(
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret|private[_-]?key|discord[_-]?token)\s*[:=]\s*)(['"`])([^'"`\r\n]+)\2/gi,
    '$1$2[REDACTED]$2'
  );

  text = text.replace(
    /\bmfa\.[\w-]{20,}/g,
    '[REDACTED_TOKEN]'
  );

  text = text.replace(
    /\b[\w-]{23,}\.[\w-]{6,}\.[\w-]{20,}\b/g,
    '[REDACTED_TOKEN]'
  );

  return text;
}

function readText(file) {
  const safe = safeFile(file);

  if (!safe) {
    return {
      ok: false,
      message: 'File is missing, outside the snapshot, or not a permitted regular source file.',
    };
  }

  try {
    const stat = fs.statSync(safe);

    if (stat.size > MAX_FILE_BYTES) {
      return {
        ok: false,
        message: `File exceeds the ${MAX_FILE_BYTES}-byte read limit.`,
      };
    }

    return {
      ok: true,
      text: redact(fs.readFileSync(safe, 'utf8')),
      bytes: stat.size,
    };
  } catch (error) {
    return {
      ok: false,
      message: error.message,
    };
  }
}

function extractPath(prompt) {
  const ext = [...EXTENSIONS]
    .map(item => item.slice(1))
    .join('|');

  const regex = new RegExp(
    `(?:/var/lib/jarvis/workspaces/vanessa-source/)?(?:[A-Za-z0-9_.@-]+/)*[A-Za-z0-9_.@-]+\\.(?:${ext})\\b`,
    'gi'
  );

  const matches = [...String(prompt).matchAll(regex)];

  return matches.length
    ? matches[matches.length - 1][0]
    : null;
}

function extractRange(prompt) {
  const match = String(prompt).match(
    /\blines?\s+(\d+)\s*(?:-|–|—|to|through)\s*(\d+)\b/i
  );

  if (!match) return null;

  const start = Number(match[1]);
  const end = Number(match[2]);

  return Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 1 &&
    end >= start
      ? { start, end }
      : null;
}

function walkFiles() {
  const result = {
    files: [],
    errors: [],
  };

  function walk(dir) {
    let entries;

    try {
      entries = fs.readdirSync(dir, {
        withFileTypes: true,
      });
    } catch (error) {
      result.errors.push(`${relative(dir)}: ${error.message}`);
      return;
    }

    for (const entry of entries) {
      if (result.files.length >= MAX_FILES) return;
      if (entry.isSymbolicLink()) continue;

      const full = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(full);
        }
      } else if (entry.isFile() && isAllowed(full)) {
        result.files.push(full);
      }
    }
  }

  walk(ROOT);
  return result;
}

function resolveTarget(requested) {
  let value = String(requested)
    .replace(/\\/g, '/')
    .replace(/^['"`]|['"`]$/g, '');

  const rootPrefix = `${ROOT.split(path.sep).join('/')}/`;

  if (value.startsWith(rootPrefix)) {
    value = value.slice(rootPrefix.length);
  } else if (path.isAbsolute(value)) {
    return {
      ok: false,
      message: 'That path is outside the approved Vanessa snapshot.',
    };
  }

  value = value
    .replace(/^\.\//, '')
    .replace(/^vanessa-source\//i, '')
    .replace(/^vanessa\//i, '');

  const candidate = path.resolve(ROOT, value);

  if (!insideRoot(candidate)) {
    return {
      ok: false,
      message: 'That path resolves outside the approved Vanessa snapshot.',
    };
  }

  const direct = safeFile(candidate);

  if (direct) {
    return {
      ok: true,
      file: direct,
    };
  }

  const listing = walkFiles();
  const normalized = value.toLowerCase();

  const matches = listing.files.filter(file =>
    value.includes('/')
      ? relative(file).toLowerCase() === normalized
      : path.basename(file).toLowerCase() === normalized
  );

  if (matches.length === 1) {
    return {
      ok: true,
      file: matches[0],
    };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      message: `The filename “${value}” is ambiguous. Use its full relative path.`,
      matches: matches.slice(0, 12).map(relative),
    };
  }

  const scanNote = listing.errors.length
    ? ' Some snapshot directories could not be read.'
    : '';

  return {
    ok: false,
    message: `I couldn't find “${value}” in the current Vanessa source snapshot.${scanNote}`,
  };
}

function numbered(source, start = 1) {
  return String(source)
    .split(/\r?\n/)
    .map((line, index) =>
      `${String(start + index).padStart(4, ' ')} | ${line}`
    )
    .join('\n');
}

function resolveImport(request, fromFile) {
  if (!request.startsWith('.')) return null;

  const base = path.resolve(
    path.dirname(fromFile),
    request
  );

  if (!insideRoot(base)) return null;

  const candidates = [
    base,
    ...[...EXTENSIONS].map(ext => `${base}${ext}`),
    ...[...EXTENSIONS].map(ext =>
      path.join(base, `index${ext}`)
    ),
  ];

  for (const candidate of candidates) {
    const found = safeFile(candidate);
    if (found) return found;
  }

  return null;
}

function localImports(source, fromFile) {
  const patterns = [
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
  ];

  const found = new Map();

  for (const pattern of patterns) {
    let match;

    while ((match = pattern.exec(source))) {
      const request = match[1];

      if (!request.startsWith('.')) continue;

      const file = resolveImport(request, fromFile);

      if (file && file !== fromFile) {
        found.set(file, request);
      }
    }
  }

  return [...found.entries()].map(([file, request]) => ({
    file,
    request,
  }));
}

function dependencyExcerpt(text, limit) {
  if (text.length <= limit) {
    return numbered(text);
  }

  const lines = text.split(/\r?\n/);
  const indexes = new Set();

  for (let i = 0; i < lines.length; i++) {
    if (/\b(module\.exports|exports\.|export\s|function\s|class\s)/.test(lines[i])) {
      for (
        let j = Math.max(0, i - 2);
        j <= Math.min(lines.length - 1, i + 5);
        j++
      ) {
        indexes.add(j);
      }
    }
  }

  const out = [];
  let used = 0;

  for (const index of [...indexes].sort((a, b) => a - b)) {
    const line = `${index + 1} | ${lines[index]}`;

    if (used + line.length + 1 > limit) break;

    out.push(line);
    used += line.length + 1;
  }

  return `${out.join('\n')}\n[Dependency excerpt is partial; full file not supplied.]`;
}

function getExactVanessaFileContext(prompt) {
  const requested = extractPath(prompt);

  if (!requested) return null;

  try {
    if (!fs.statSync(ROOT).isDirectory()) {
      return {
        ok: false,
        userMessage: 'Vanessa’s source snapshot is not a directory.',
      };
    }
  } catch (error) {
    return {
      ok: false,
      userMessage: `Vanessa’s read-only source snapshot is unavailable: ${error.message}`,
    };
  }

  const resolution = resolveTarget(requested);

  if (!resolution.ok) {
    const suggestions = resolution.matches
      ?.map(file => `- ${file}`)
      .join('\n');

    return {
      ok: false,
      userMessage: `${resolution.message}${suggestions ? `\n${suggestions}` : ''}`,
    };
  }

  const file = resolution.file;
  const read = readText(file);

  if (!read.ok) {
    return {
      ok: false,
      userMessage: `I found **${relative(file)}**, but couldn't read it safely: ${read.message}`,
    };
  }

  const allLines = read.text.split(/\r?\n/);
  const range = extractRange(prompt);

  let source = read.text;
  let firstLine = 1;
  let complete = true;

  if (range) {
    if (range.end > allLines.length) {
      return {
        ok: false,
        userMessage: `That range ends at line ${range.end}, but **${relative(file)}** has only ${allLines.length} lines.`,
      };
    }

    if (range.end - range.start + 1 > 250) {
      return {
        ok: false,
        userMessage: 'A single line-range review is limited to 250 lines. Split it into smaller ranges.',
      };
    }

    source = allLines
      .slice(range.start - 1, range.end)
      .join('\n');

    firstLine = range.start;
    complete = false;
  } else if (source.length > MAX_TARGET_CHARS) {
    return {
      ok: false,
      userMessage: `I found **${relative(file)}**, but it is too large for a complete review in one request. Ask for a range, such as “Review Vanessa’s ${relative(file)} lines 1-150”. I won't pretend a truncated review is complete.`,
    };
  }

  if (source.length > MAX_TARGET_CHARS) {
    return {
      ok: false,
      userMessage: 'That line range is too large. Split it into smaller ranges.',
    };
  }

  const imports = localImports(read.text, file);

  const sections = [
    [
      'VANESSA EXACT-FILE REVIEW CONTEXT',
      `REQUESTED FILE: ${relative(file)}`,
      `TARGET STATUS: ${complete ? 'COMPLETE — every line of the requested file is included.' : `PARTIAL — lines ${range.start}-${range.end} only.`}`,
      `FILE TOTAL LINES: ${allLines.length}`,
      `FILE SIZE: ${read.bytes} bytes`,
      `LOCAL IMPORTS FOUND: ${imports.length}`,
      'Line numbers are original one-based source line numbers.',
      'Imported dependency excerpts are supplementary and may be partial.',
    ].join('\n'),

    `${complete ? 'COMPLETE TARGET FILE' : 'REQUESTED FILE RANGE'}: ${relative(file)}\n${numbered(source, firstLine)}`,
  ];

  if (imports.length) {
    const visibleImports = imports.slice(0, 20);

    const more = imports.length > visibleImports.length
      ? `\n- ... and ${imports.length - visibleImports.length} more local imports`
      : '';

    sections.push(
      `LOCAL IMPORT PATHS:\n${visibleImports.map(item =>
        `- ${item.request} -> ${relative(item.file)}`
      ).join('\n')}${more}`
    );
  }

  let dependencyChars = 0;

  for (const item of imports.slice(0, MAX_IMPORTS)) {
    if (dependencyChars >= MAX_IMPORT_TOTAL) break;

    const dependency = readText(item.file);

    if (!dependency.ok) {
      sections.push(
        `RELATED FILE NOT READ: ${relative(item.file)} (${dependency.message})`
      );
      continue;
    }

    const allowance = Math.min(
      MAX_IMPORT_CHARS,
      MAX_IMPORT_TOTAL - dependencyChars
    );

    const excerpt = dependencyExcerpt(
      dependency.text,
      allowance
    );

    const block = `RELATED DEPENDENCY: ${relative(item.file)}\n${excerpt}`;

    if (dependencyChars + block.length <= MAX_IMPORT_TOTAL) {
      sections.push(block);
      dependencyChars += block.length;
    }
  }

  let context = sections.join('\n\n');

  if (context.length > MAX_CONTEXT_CHARS) {
    context = sections
      .slice(0, imports.length ? 3 : 2)
      .join('\n\n');

    context += '\n\nDEPENDENCY BODIES OMITTED: the complete target file used the available context budget. Do not infer helper behavior from import names.';
  }

  return {
    ok: true,
    mode: 'exact-file',
    complete,
    requestedPath: relative(file),
    context,
  };
}

module.exports = {
  getExactVanessaFileContext,
  extractPath,
};