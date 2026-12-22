// Documentation link and anchor gate for person-facing Markdown:
// README/AGENTS/CONTRIBUTING/SECURITY/CHANGELOG at root and all docs/**/*.md
// (including changelog fragment files, so fragments and compiled month pages
// are both link-clean).
// Strips fenced code, inline code, and HTML comments before matching; checks
// relative files/directories, GitHub heading anchors, <img>/<source>/<a> HTML
// attributes, and rejects Markdown links into .plans/ or .audits/.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EXTERNAL_RE = /^(https?:|mailto:|tel:|ftp:|data:|javascript:|irc:)/i;
const LINE_ANCHOR_RE = /^L\d+(?:-L\d+)?$/;
const TRANSIENT_SEGMENTS = new Set(['.plans', '.audits']);

export function maskRange(text, start, end) {
  const slice = text.slice(start, end).replace(/[^\n]/g, ' ');
  return text.slice(0, start) + slice + text.slice(end);
}

export function findUnclosedFence(text) {
  let open = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!open) {
      open = { marker: m[1][0], len: m[1].length, line: i + 1 };
    } else if (m[1][0] === open.marker && m[1].length >= open.len && m[2].trim() === '') {
      open = null;
    }
  }
  return open ? open.line : null;
}

export function stripCodeAndComments(text) {
  let out = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/(^|\n)( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n {0,3}\3[ \t]*(?=\n|$)/g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/(`+)(?:(?!\1)[^\n])*?\1/g, (m) => m.replace(/[^\n]/g, ' '));
  return out;
}

export function slugify(heading) {
  const plain = heading
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[*_~`]/g, '')
    .trim()
    .toLowerCase();
  return plain.replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/ /g, '-');
}

function stripFencedCodeAndComments(text) {
  let out = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  out = out.replace(/(^|\n)( {0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n {0,3}\3[ \t]*(?=\n|$)/g, (m) => m.replace(/[^\n]/g, ' '));
  return out;
}

export function slugIndexForMarkdown(text) {
  const stripped = stripFencedCodeAndComments(text);
  const counts = new Map();
  const slugs = new Set();
  for (const line of stripped.split('\n')) {
    const m = /^ {0,3}(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const heading = m[2].replace(/\s+#+$/, '');
    const base = slugify(heading);
    if (!base) continue;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    slugs.add(n === 0 ? base : `${base}-${n}`);
  }
  for (const m of stripped.matchAll(/<a\s+[^>]*(?:id|name)="([^"]+)"/gi)) slugs.add(m[1]);
  return slugs;
}

export function extractLinks(strippedText) {
  const links = [];
  const push = (url, index) => {
    if (!url) return;
    const line = strippedText.slice(0, index).split('\n').length;
    links.push({ url, line });
  };
  for (const m of strippedText.matchAll(/!?\[[^\]]*\]\(\s*([^)\s]+)(?:\s+[^)]*)?\)/g)) {
    push(m[1], m.index ?? 0);
  }
  for (const m of strippedText.matchAll(/^ {0,3}\[[^\]]+\]:\s*(\S+)/gm)) {
    push(m[1], m.index ?? 0);
  }
  for (const m of strippedText.matchAll(/\b(?:href|src)="([^"]+)"/gi)) {
    push(m[1], (m.index ?? 0) + m[0].indexOf(m[1]));
  }
  for (const m of strippedText.matchAll(/\bsrcset="([^"]+)"/gi)) {
    for (const part of m[1].split(',')) {
      const candidate = part.trim().split(/\s+/)[0];
      if (candidate) push(candidate, (m.index ?? 0) + m[0].indexOf(part));
    }
  }
  return links;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function defaultTargets(rootDir) {
  const out = [];
  for (const name of ['README.md', 'AGENTS.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md']) {
    if (fs.existsSync(path.join(rootDir, name))) out.push(path.join(rootDir, name));
  }
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        out.push(abs);
      }
    }
  };
  walk(path.join(rootDir, 'docs'));
  return out;
}

export function checkDocsLinks(rootDir, inputPaths = null) {
  const rootAbs = path.resolve(rootDir);
  let files;
  if (inputPaths && inputPaths.length > 0) {
    files = [];
    const addPath = (abs) => {
      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
          if (e.name.startsWith('.git') || e.name === 'node_modules') continue;
          addPath(path.join(abs, e.name));
        }
      } else if (abs.endsWith('.md')) {
        files.push(abs);
      }
    };
    for (const p of inputPaths) addPath(path.resolve(rootAbs, p));
  } else {
    files = defaultTargets(rootAbs);
  }

  const problems = [];
  const slugCache = new Map();
  const slugsOf = (absMd) => {
    if (!slugCache.has(absMd)) slugCache.set(absMd, slugIndexForMarkdown(fs.readFileSync(absMd, 'utf8')));
    return slugCache.get(absMd);
  };

  for (const file of files) {
    const relFile = path.relative(rootAbs, file).split(path.sep).join('/');
    const rawText = fs.readFileSync(file, 'utf8');
    const unclosedLine = findUnclosedFence(rawText);
    if (unclosedLine !== null) {
      problems.push(`${relFile}:${unclosedLine} unclosed code fence (opens here and never closes)`);
      continue;
    }
    const stripped = stripCodeAndComments(rawText);
    for (const { url, line } of extractLinks(stripped)) {
      if (EXTERNAL_RE.test(url) || url.startsWith('//')) continue;
      if (url.includes('${')) continue;
      const trimmed = url.replace(/^<|>$/g, '');
      if (trimmed.startsWith('/')) continue;
      const hashIdx = trimmed.indexOf('#');
      const rawPath = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
      const anchor = hashIdx === -1 ? '' : safeDecode(trimmed.slice(hashIdx + 1));
      const decodedPath = safeDecode(rawPath);
      const targetAbs = decodedPath ? path.resolve(path.dirname(file), decodedPath) : file;
      const relTarget = path.relative(rootAbs, targetAbs).split(path.sep).join('/');

      if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
        problems.push(`${relFile}:${line} -> ${url} (escapes repository root)`);
        continue;
      }
      const segments = new Set(relTarget.split('/'));
      if (relTarget && (segments.has('.plans') || segments.has('.audits') || relTarget.includes('docs/superpowers'))) {
        problems.push(`${relFile}:${line} -> ${url} (Markdown link to internal transient folder; link a durable doc instead)`);
        continue;
      }
      if (!fs.existsSync(targetAbs)) {
        problems.push(`${relFile}:${line} -> ${url} (missing target)`);
        continue;
      }
      if (anchor && !LINE_ANCHOR_RE.test(anchor) && fs.statSync(targetAbs).isFile() && targetAbs.endsWith('.md')) {
        if (!slugsOf(targetAbs).has(anchor)) {
          problems.push(`${relFile}:${line} -> ${url} (missing anchor #${anchor} in ${relTarget})`);
        }
      }
    }
  }
  return { checkedFiles: files.length, problems };
}

function main() {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const argv = process.argv.slice(2);
  let root = defaultRoot;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') root = path.resolve(argv[++i]);
    else rest.push(argv[i]);
  }
  const { checkedFiles, problems } = checkDocsLinks(root, rest);
  if (problems.length > 0) {
    for (const p of problems) console.error(`  ${p}`);
    console.error(`docs link gate: FAIL (${problems.length} broken link(s) across ${checkedFiles} files)`);
    process.exit(1);
  }
  console.log(`docs link gate: OK (${checkedFiles} files checked)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
