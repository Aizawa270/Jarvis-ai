
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = '/var/lib/jarvis/workspaces/vanessa-source';

const ALLOWED_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.json', '.sql', '.md', '.ts'
]);

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'data',
  'logs',
  'backups',
  'coverage',
  '.cache'
]);

const BLOCKED_NAMES = /^(?:\.env(?:\..*)?|secrets?|credentials?|id_rsa|id_ed25519)$/i;
const BLOCKED_PATH_PARTS =
  /(?:^|[\\/])(?:secrets?|credentials?|private|logs?|backups?|node_modules|\.git|data)(?:[\\/]|$)/i;

const MAX_FILES = 1000;
const MAX_FILE_BYTES = 300 * 1024;
const MAX_TARGET_CONTEXT = 6800;
const MAX_DEPENDENCY_CONTEXT = 3000;
const MAX_TOTAL_CONTEXT = 10800;
const MAX_DEPENDENCIES = 4;
const MAX_DEPENDENCY_CHARS = 900;

function isAllowedFile(relativePath) {
  const normalized = relativePath.replace(/\\/g, '/');
  const basename = path.posix.basename(normalized);

  if (BLOCKED_PATH_PARTS.test(normalized)) return false;
  if (BLOCKED_NAMES.test(basename)) return false;

  return ALLOWED_EXTENSIONS.has(path.extname(basename).toLowerCase());
}

function getSourceFiles() {
  const results = [];

  function walk(directory) {
    if (results.length >= MAX_FILES) return;

    let entries;

    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= MAX_FILES) break;

      const absolutePath = path.join(directory, entry.name);

      // Never follow symlinks from the source snapshot.
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(absolutePath);
        continue;
      }

      if (!entry.isFile()) continue;

      const relativePath = path.relative(ROOT, absolutePath);

      if (!isAllowedFile(relativePath)) continue;

      try {
        const stat = fs.statSync(absolutePath);
        if (stat.size > MAX_FILE_BYTES) continue;
      } catch {
        continue;
      }

      results.push(relativePath.split(path.sep).join('/'));
    }
  }

  walk(ROOT);
  return results.sort();
}

function safeRead(relativePath) {
  const normalized = relativePath.replace(/\\/g, '/');

  if (
    !normalized ||
    path.isAbsolute(normalized) ||
    normalized.split('/').includes('..') ||
    !isAllowedFile(normalized)
  ) {
    throw new Error('That source path is not allowed.');
  }

  const absolutePath = path.resolve(ROOT, normalized);
  const relativeCheck = path.relative(ROOT, absolutePath);

  if (
    relativeCheck.startsWith('..') ||
    path.isAbsolute(relativeCheck)
  ) {
    throw new Error('The requested path is outside the Vanessa snapshot.');
  }

  const stat = fs.lstatSync(absolutePath);

  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('The requested source is not a regular file.');
  }

  if (stat.size > MAX_FILE_BYTES) {
    throw new Error('The requested file exceeds the safe reading limit.');
  }

  const realPath = fs.realpathSync(absolutePath);
  const realRelative = path.relative(ROOT, realPath);

  if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
    throw new Error('The requested file resolves outside the snapshot.');
  }

  return fs.readFileSync(realPath, 'utf8');
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findPathMentions(prompt) {
  const matches = [];
  const pattern =
    /(?:^|[\s"'`(])((?:\.{1,2}[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)*\.(?:js|cjs|mjs|json|sql|md|ts))(?=$|[\s"'`),;:])/gi;

  for (const match of prompt.matchAll(pattern)) {
    matches.push(match[1].replace(/\\/g, '/'));
  }

  return [...new Set(matches)];
}

function resolveRequestedFile(prompt, files) {
  const pathMentions = findPathMentions(prompt);

  for (const mention of pathMentions) {
    let candidate = mention.replace(/^\.?\//, '');

    // Allow a snapshot directory prefix, but never an absolute filesystem path.
    candidate = candidate.replace(/^vanessa-source\//i, '');

    if (files.includes(candidate)) {
      return { file: candidate };
    }
  }

  const reviewIntent =
    /\b(review|inspect|analyse|analyze|audit|explain|read|open|show|trace|debug|check|look at|how does|what does)\b/i
      .test(prompt);

  if (!reviewIntent) return { file: null };

  const matches = [];

  for (const file of files) {
    const basename = path.posix.basename(file);
    const stem = basename.replace(/\.[^.]+$/, '');

    // Avoid matching very short names such as "p.js" or "id.js".
    if (stem.length < 3) continue;

    const expression = new RegExp(`\\b${escapeRegex(stem)}\\b`, 'i');

    if (expression.test(prompt)) {
      matches.push(file);
    }
  }

  if (matches.length === 1) {
    return { file: matches[0] };
  }

  if (matches.length > 1) {
    return { ambiguous: matches.slice(0, 10) };
  }

  return { file: null };
}

function getRequestedLineRange(prompt, totalLines) {
  const match = prompt.match(
    /\b(?:lines?|line range)\s*(\d+)\s*(?:-|to)\s*(\d+)\b/i
  );

  if (!match) return null;

  let start = Number(match[1]);
  let end = Number(match[2]);

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end < start
  ) {
    return null;
  }

  start = Math.min(start, totalLines);
  end = Math.min(end, totalLines);

  return { start, end };
}

function numberedLines(lines, startIndex, endIndex) {
  const output = [];

  for (let index = startIndex; index < endIndex; index++) {
    output.push(
      `${String(index + 1).padStart(4, '0')} | ${lines[index]}`
    );
  }

  return output.join('\n');
}

function makeTargetContext(source, prompt) {
  const lines = source.split(/\r?\n/);
  const requestedRange = getRequestedLineRange(prompt, lines.length);

  if (requestedRange) {
    const excerpt = numberedLines(
      lines,
      requestedRange.start - 1,
      requestedRange.end
    );

    return {
      text: excerpt,
      complete: requestedRange.start === 1 &&
        requestedRange.end === lines.length,
      lineCount: lines.length,
      includedRange: `${requestedRange.start}-${requestedRange.end}`
    };
  }

  const complete = numberedLines(lines, 0, lines.length);

  if (complete.length <= MAX_TARGET_CONTEXT) {
    return {
      text: complete,
      complete: true,
      lineCount: lines.length,
      includedRange: `1-${lines.length}`
    };
  }

  // For large files, show the beginning and end, clearly marked as partial.
  const headCount = Math.min(65, lines.length);
  const tailCount = Math.min(25, Math.max(0, lines.length - headCount));

  let head = numberedLines(lines, 0, headCount);
  let tail = tailCount
    ? numberedLines(lines, lines.length - tailCount, lines.length)
    : '';

  const marker =
    `\n[PARTIAL FILE: ${lines.length} lines total. ` +
    'The omitted middle section has not been reviewed. ' +
    'Request a specific line range to inspect it.]\n';

  while (
    head.length + marker.length + tail.length > MAX_TARGET_CONTEXT &&
    tailCount > 5
  ) {
    tailCount -= 2;
    tail = numberedLines(
      lines,
      lines.length - tailCount,
      lines.length
    );
  }

  return {
    text: `${head}${marker}${tail}`,
    complete: false,
    lineCount: lines.length,
    includedRange: `1-${headCount} and ${lines.length - tailCount + 1}-${lines.length}`
  };
}

function findRelativeImports(source) {
  const imports = new Set();

  const patterns = [
    /\brequire\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g,
    /\bfrom\s*['"](\.{1,2}\/[^'"]+)['"]/g,
    /\bimport\s*['"](\.{1,2}\/[^'"]+)['"]/g
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      imports.add(match[1]);
    }
  }

  return [...imports];
}

function resolveLocalImport(importPath, fromFile, files) {
  const base = path.posix.normalize(
    path.posix.join(path.posix.dirname(fromFile), importPath)
  );

  if (base.startsWith('../') || base === '..') return null;

  const candidates = [
    base,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.mjs`,
    `${base}.json`,
    `${base}.ts`,
    `${base}/index.js`,
    `${base}/index.cjs`,
    `${base}/index.mjs`
  ];

  return candidates.find(candidate => files.includes(candidate)) || null;
}

function makeDependencyExcerpt(source, maxChars) {
  const lines = source.split(/\r?\n/);
  const wholeFile = numberedLines(lines, 0, lines.length);

  if (wholeFile.length <= maxChars) return wholeFile;

  const headCount = Math.min(28, lines.length);
  const tailCount = Math.min(12, Math.max(0, lines.length - headCount));

  const head = numberedLines(lines, 0, headCount);
  const tail = tailCount
    ? numberedLines(lines, lines.length - tailCount, lines.length)
    : '';

  return (
    `${head}\n[DEPENDENCY EXCERPT: middle lines omitted]\n${tail}`
  ).slice(0, maxChars);
}

function makeDependencyContext(targetFile, targetSource, files) {
  const imports = findRelativeImports(targetSource);
  const dependencies = [];

  for (const importPath of imports) {
    if (dependencies.length >= MAX_DEPENDENCIES) break;

    const resolved = resolveLocalImport(importPath, targetFile, files);

    if (!resolved || resolved === targetFile) continue;
    if (dependencies.some(item => item.file === resolved)) continue;

    try {
      const source = safeRead(resolved);

      dependencies.push({
        file: resolved,
        source
      });
    } catch {
      // An unavailable dependency is reported by omission, not guessed.
    }
  }

  let output = '';
  let remaining = MAX_DEPENDENCY_CONTEXT;

  for (const dependency of dependencies) {
    if (remaining <= 200) break;

    const excerpt = makeDependencyExcerpt(
      dependency.source,
      Math.min(MAX_DEPENDENCY_CHARS, remaining - 100)
    );

    const section =
      `\n\n--- RELATED FILE: ${dependency.file} ---\n${excerpt}`;

    if (section.length > remaining) continue;

    output += section;
    remaining -= section.length;
  }

  return output;
}

function getExactVanessaFileContext(prompt) {
  try {
    if (typeof prompt !== 'string' || !prompt.trim()) return '';

    if (!fs.existsSync(ROOT)) {
      return '[VANESSA SOURCE ERROR: The read-only source snapshot is unavailable.]';
    }

    const files = getSourceFiles();

    if (!files.length) {
      return '[VANESSA SOURCE ERROR: No readable source files were found in the snapshot.]';
    }

    const selection = resolveRequestedFile(prompt, files);

    if (selection.ambiguous) {
      return [
        '[VANESSA FILE SELECTION: More than one file matches the requested name.]',
        'Ask the user which file they mean. Do not choose one automatically.',
        ...selection.ambiguous.map(file => `- ${file}`)
      ].join('\n');
    }

    if (!selection.file) return '';

    const targetFile = selection.file;
    const targetSource = safeRead(targetFile);
    const target = makeTargetContext(targetSource, prompt);

    const dependencies = makeDependencyContext(
      targetFile,
      targetSource,
      files
    );

    const snapshotNotice =
      'Source: protected, read-only Vanessa snapshot. ' +
      'This is not the live Vanessa filesystem.';

    const completenessNotice = target.complete
      ? `Target file supplied in full (${target.lineCount} lines).`
      : `Target file is PARTIAL (${target.lineCount} lines total; supplied lines ${target.includedRange}). Do not claim a complete review.`;

    let output = [
      '[VANESSA EXACT-FILE REVIEW CONTEXT]',
      snapshotNotice,
      `Target: ${targetFile}`,
      completenessNotice,
      '',
      `--- TARGET FILE: ${targetFile} ---`,
      target.text,
      dependencies
    ].join('\n');

    if (output.length > MAX_TOTAL_CONTEXT) {
      output = output.slice(0, MAX_TOTAL_CONTEXT) +
        '\n[Context size limit reached. Some related source may be omitted.]';
    }

    return output;
  } catch (error) {
    return (
      '[VANESSA SOURCE ERROR: Exact-file retrieval failed. ' +
      `${error.message || 'Unknown error'} ` +
      'Do not guess what the file contains.]'
    );
  }
}

module.exports = {
  getExactVanessaFileContext
};
