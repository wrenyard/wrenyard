/**
 * Workspace memory writing: one narrow, non-destructive upsert into the
 * workspace `memories/` store. Used only after a terminal reply has been
 * accepted; exposes one index read and name-based saves/removals/consolidation.
 */

import { isPortablePathSegment } from '@wrenyard/paths';
import type { Stats } from 'node:fs';
import { lstat as statLink, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { FileDurabilityError, FileMutationQueue, isMissing, readRegularText, removeFile, replaceFile } from '../../core/workspace/file-io.mts';

/** One file a save actually changed: a memory file, or the memory index. */
export interface MemoryChange {
  /** Workspace-relative path of the written file. */
  path: string;
  /** The saved memory file, or the affected memory index line. */
  content: string;
}

/** One memory file as listed: its name, its file, and its size and write time. */
export interface MemoryFileEntry {
  /** Frontmatter name of the memory; the file stem. */
  name: string;
  /** File name inside the memory directory. */
  filename: string;
  size: number;
  updatedAt: string;
}

/** One memory file with its full text, frontmatter included. */
export interface MemoryFileText {
  name: string;
  filename: string;
  text: string;
}

/** The memory to remove, with the exact body it must still carry. */
export interface MemoryRemoval {
  /** Frontmatter name of the memory. */
  name: string;
  /** Exact current body; when supplied a mismatch refuses the removal. */
  previous?: string;
}

/** Bounded summary of one serialized consolidation pass. */
export interface MemoryConsolidationReport {
  /** Frontmatter names whose duplicate files were merged into the keeper. */
  merged: string[];
  /** Frontmatter names removed during merge or prune. */
  pruned: string[];
  /** Whether the active index changed during consolidation. */
  indexRebuilt: boolean;
}

/** The narrow workspace memory surface the engine may use after a reply. */
export interface WorkspaceMemoryPort {
  /** Current memory index text, or the empty string when unreadable. */
  index(): Promise<string>;
  /** Every memory file except the index, ordered by file name. */
  list(): Promise<MemoryFileEntry[]>;
  /** Read one memory by its frontmatter name; a missing one fails. */
  read(name: string): Promise<MemoryFileText>;
  /** Upsert one memory by frontmatter name; records every real file write. */
  save(candidate: unknown, record: (change: MemoryChange) => Promise<void>): Promise<void>;
  /** Delete one memory by name and drop its index line; records both. */
  remove(candidate: unknown, record: (change: MemoryChange) => Promise<void>): Promise<void>;
  /** Merge duplicate subjects, prune orphans, and rebuild the index; serialized per root. */
  consolidate(): Promise<MemoryConsolidationReport>;
}

/** Normalize a memory subject for duplicate detection; kebab names collapse trivial variants. */
export function normalizeMemorySubject(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/_/gu, '-').replace(/-+/gu, '-');
}

const TYPES: ReadonlySet<string> = new Set(['user', 'feedback', 'project', 'reference']);
/** Non-reserved kebab-case: lowercase words joined by single hyphens. */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
/** A safe memory filename: no separators, no traversal, ends in `.md`. */
const FILE = /^[A-Za-z0-9._-]+\.md$/u;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/u;
const INDEX_LINK = /\[([^\]\r\n]*)\]\(\s*<?([^()<>\s]+)>?\s*\)/gu;
const ROOT_INDEX = 'MEMORY.md';

/**
 * Serialize read-modify-write per workspace root across sessions, so two
 * concurrent saves cannot lose an update or interleave a write.
 */
const writes = new FileMutationQueue();

/** Normalize a body for comparison: LF line endings, no surrounding space. */
function normal(text: string): string {
  return text.replace(/\r\n/gu, '\n').trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface Memory {
  name: string;
  description: string;
  type: string;
  content: string;
  previous?: string;
}

/** Validate one model-supplied candidate; a malformed candidate is refused. */
function parseCandidate(raw: unknown): Memory {
  if (!isObject(raw)) throw new Error('memory candidate must be an object');
  for (const key of ['name', 'description', 'type', 'content']) {
    if (typeof raw[key] !== 'string') throw new Error(`memory ${key} must be a string`);
  }
  const name = raw.name as string;
  const description = raw.description as string;
  const type = raw.type as string;
  const content = raw.content as string;
  if (!NAME.test(name) || name.length > 120 || name === 'index' || !isPortablePathSegment(name)) {
    throw new Error('memory name must be a non-reserved kebab-case name');
  }
  if (!TYPES.has(type)) throw new Error('memory type must be user, feedback, project or reference');
  if (description.trim() === '' || description.length > 300 || /[\r\n\0]/u.test(description)) {
    throw new Error('memory description must be one nonempty line');
  }
  if (normal(content) === '' || content.length > 4000 || content.includes('\0')) {
    throw new Error('memory content must be a nonempty fact body');
  }
  const previous = raw.previous;
  if (previous !== undefined && typeof previous !== 'string') {
    throw new Error('memory previous body must be a string');
  }
  return {
    name,
    description: description.trim(),
    type,
    content: normal(content),
    ...(previous === undefined ? {} : { previous }),
  };
}

/** Validate one removal: a legal name and an optional exact previous body. */
function parseRemoval(raw: unknown): MemoryRemoval {
  if (!isObject(raw)) throw new Error('memory removal must be an object');
  const name = raw.name;
  if (typeof name !== 'string' || !NAME.test(name) || name === 'index') {
    throw new Error('memory name must be a non-reserved kebab-case name');
  }
  const previous = raw.previous;
  if (previous !== undefined && typeof previous !== 'string') {
    throw new Error('memory previous body must be a string');
  }
  return { name, ...(previous === undefined ? {} : { previous }) };
}

/** `lstat`, with a missing path reported as `undefined` instead of throwing. */
async function lstat(path: string): Promise<Stats | undefined> {
  try {
    return await statLink(path);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/**
 * A direct child that must be a regular file. `lstat` does not follow links,
 * so a symlink — including a dangling one — is refused rather than read.
 */
async function directFile(path: string): Promise<Stats | undefined> {
  const stat = await lstat(path);
  if (stat !== undefined && !stat.isFile()) {
    throw new Error(`memory path is a symlink or not a regular file: ${path}`);
  }
  return stat;
}

/** A direct child that must be a real directory, never a symlink. */
async function directDirectory(path: string): Promise<Stats | undefined> {
  const stat = await lstat(path);
  if (stat !== undefined && !stat.isDirectory()) {
    throw new Error(`memory path is a symlink or not a directory: ${path}`);
  }
  return stat;
}

/**
 * The index a read uses: the root `MEMORY.md` when it exists, else the legacy
 * index inside the memory directory. Every write targets the root index.
 */
async function memoryIndexReadPath(root: string, directoryName: string): Promise<string> {
  return await directFile(join(root, ROOT_INDEX)) ? ROOT_INDEX : `${directoryName}/INDEX.md`;
}

async function readIndex(path: string, directoryName: string): Promise<string> {
  return await readRegularText(path, { singleLink: directoryName === 'memory' }) ?? '';
}

/**
 * The index text of one memory store. `directoryName` defaults to the
 * workspace `memories` store; a bot passes `memory`.
 */
export async function readWorkspaceMemoryIndex(root: string, directoryName = 'memories'): Promise<string> {
  const relativePath = await memoryIndexReadPath(root, directoryName);
  if (relativePath !== ROOT_INDEX) await directDirectory(join(root, directoryName));
  return readIndex(join(root, relativePath), directoryName);
}

/** Parse an existing memory's YAML frontmatter and normalized body. */
function readFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const match = FRONTMATTER.exec(text);
  if (match === null) throw new Error('existing memory has no frontmatter');
  const data: unknown = parse(match[1]!);
  if (!isObject(data) || typeof data.name !== 'string') {
    throw new Error('existing memory frontmatter has no name');
  }
  return { data, body: normal(match[2]!) };
}

async function verifyMemoryFile(path: string, before: string | null): Promise<void> {
  if (await readRegularText(path) !== before) throw new Error('Memory changed before saving. Read it again before retrying.');
}

async function writeMemoryFile(path: string, content: string, before?: string | null): Promise<void> {
  const existing = await directFile(path);
  await replaceFile(path, content, {
    mode: existing === undefined ? undefined : existing.mode & 0o777,
    beforeRename: before === undefined ? undefined : () => verifyMemoryFile(path, before),
  });
}

async function updateWrittenIndex(path: string, content: string): Promise<void> {
  try {
    await writeMemoryFile(path, content);
  } catch (cause) {
    const state = cause instanceof FileDurabilityError
      ? 'The memory file and index changes were published, but index directory sync failed.'
      : 'The memory file change was published, but the index change was not published.';
    throw new Error(`${state} Read both files before retrying.`, { cause });
  }
}

async function recordChanges(changes: MemoryChange[], record: (change: MemoryChange) => Promise<void>): Promise<void> {
  try {
    for (const change of changes) await record(change);
  } catch (cause) {
    throw new Error('The memory changes were saved, but recording them in history failed. Read the files before retrying.', { cause });
  }
}

/** The one index line for a memory, in the existing Markdown link syntax. */
function indexLine(name: string, filename: string, description: string): string {
  return `- [${name}](${filename}) — ${description}`;
}

function memoryTarget(target: string, directoryName: string): string {
  const cleaned = target.replace(/^\.\//u, '');
  const prefix = `${directoryName}/`;
  return cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : cleaned;
}

/** True when an index line already points at this name or file. */
function references(line: string, name: string, filename: string, directoryName: string): boolean {
  for (const match of line.matchAll(INDEX_LINK)) {
    if (match[1] === name || memoryTarget(match[2]!, directoryName) === filename) return true;
  }
  const bare = line.trim().replace(/^[-*+]\s+/u, '');
  return bare === `${directoryName}/${filename}` || bare === `./${filename}` || bare === filename;
}

/** Replace memory rows in place and append entries that are missing from the index. */
async function rebuildIndex(
  text: string,
  entries: ReadonlyMap<string, string>,
  directoryName: string,
  workspaceRoot: string,
): Promise<string> {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const entry = trimmed.replace(/^[-*+]\s+/u, '');
    const link = entry.matchAll(INDEX_LINK).next().value;
    const target = (entry !== trimmed && link?.index === 0 ? link[2]! : entry).replace(/^\.\//u, '');
    const filename = memoryTarget(target, directoryName);
    if (!FILE.test(filename)) {
      lines.push(line);
      continue;
    }
    const replacement = entries.get(filename);
    // A bare link to a root document also fits the legacy memory link syntax.
    if (replacement === undefined && target === filename && (await lstat(join(workspaceRoot, filename)))?.isFile()) {
      lines.push(line);
      continue;
    }
    if (replacement === undefined || seen.has(filename)) continue;
    seen.add(filename);
    lines.push(replacement);
  }
  const missing = [...entries].filter(([filename]) => !seen.has(filename)).map(([, line]) => line);
  if (missing.length) {
    if (lines.at(-1) === '') lines.pop();
    lines.push(...missing, '');
  }
  return lines.join(eol);
}

/** The memory name a file name carries: its stem without the `.md` suffix. */
function stemOf(filename: string): string {
  return filename.slice(0, -'.md'.length);
}

/** Drop every index line that points at one memory; other lines stay as they are. */
function dropFromIndex(text: string, name: string, filename: string, directoryName: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text.split(/\r?\n/u).filter((line) => !references(line, name, filename, directoryName)).join(eol);
}

/**
 * Keep exactly one link line for the targeted memory: the first matching line is
 * replaced in place and later duplicates are dropped, so unrelated entries are
 * left byte-for-byte. A missing entry is appended.
 */
function updateIndex(
  text: string,
  name: string,
  filename: string,
  description: string,
  directoryName: string,
): { text: string; entry: string } {
  const entry = indexLine(name, `${directoryName}/${filename}`, description);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let replaced = false;
  const lines = text.split(/\r?\n/u).flatMap((line) => {
    if (!references(line, name, filename, directoryName)) return [line];
    if (replaced) return [];
    replaced = true;
    return [entry];
  });
  if (!replaced) {
    if (lines.at(-1) === '') lines.pop();
    lines.push(entry, '');
  }
  return { text: lines.join(eol), entry };
}

/**
 * Build the memory store over one root. `directoryName` defaults to the
 * workspace `memories` store; a bot passes `memory` so its memories live in
 * `<bot directory>/memory`. Every store keeps its index in `<root>/MEMORY.md`
 * with links prefixed by `directoryName`; a legacy `<directoryName>/INDEX.md`
 * stays readable until the next write or consolidation.
 */
export function createWorkspaceMemory(workspaceRoot: string, directoryName = 'memories'): WorkspaceMemoryPort {
  const directory = join(workspaceRoot, directoryName);
  const singleLink = directoryName === 'memory';
  const indexLocation = async (root: string) => ({
    readPath: join(root, await memoryIndexReadPath(root, directoryName)),
    path: join(root, ROOT_INDEX),
    relativePath: ROOT_INDEX,
  });

  const index = async (): Promise<string> => {
    try {
      return await readWorkspaceMemoryIndex(workspaceRoot, directoryName);
    } catch {
      return '';
    }
  };

  type ParsedMemory = { filename: string; text: string; data: Record<string, unknown>; body: string };

  const listParsed = async (directory: string): Promise<ParsedMemory[]> => {
    if (await directDirectory(directory) === undefined) return [];
    const found: ParsedMemory[] = [];
    for (const filename of (await readdir(directory)).sort()) {
      if (filename === 'INDEX.md' || !filename.endsWith('.md')) continue;
      const path = join(directory, filename);
      await directFile(path);
      try {
        const text = await readRegularText(path, { singleLink });
        if (text === null) continue;
        const parsed = readFrontmatter(text);
        found.push({ filename, text, ...parsed });
      } catch {
        continue;
      }
    }
    return found;
  };

  const findBySubject = async (directory: string, name: string): Promise<ParsedMemory | undefined> => {
    const subject = normalizeMemorySubject(name);
    const matches = (await listParsed(directory)).filter((entry) => {
      const entryName = typeof entry.data.name === 'string' ? entry.data.name : stemOf(entry.filename);
      return entry.data.name === name || normalizeMemorySubject(entryName) === subject;
    });
    if (matches.length > 1) throw new Error('existing memory subject is ambiguous');
    return matches[0];
  };

  const list = async (): Promise<MemoryFileEntry[]> => {
    try {
      if (await directDirectory(directory) === undefined) return [];
    } catch (error) {
      if (singleLink) throw error;
      return [];
    }
    const found: MemoryFileEntry[] = [];
    for (const filename of (await readdir(directory)).sort()) {
      if (filename === 'INDEX.md' || !FILE.test(filename)) continue;
      const path = join(directory, filename);
      const stat = await lstat(path);
      if (stat === undefined || !stat.isFile() || (singleLink && stat.nlink !== 1)) continue;
      found.push({
        name: stemOf(filename),
        filename,
        size: stat.size,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      });
    }
    return found;
  };

  const read = async (name: string): Promise<MemoryFileText> => {
    if (!NAME.test(name) || name === 'index') {
      throw new Error('memory name must be a non-reserved kebab-case name');
    }
    const filename = `${name}.md`;
    const path = join(directory, filename);
    await directDirectory(directory);
    const text = await readRegularText(path, { singleLink });
    if (text === null) throw new Error(`memory ${name} does not exist`);
    return { name, filename, text };
  };

  const applyRemove = async (
    root: string, raw: unknown,
    record: (change: MemoryChange) => Promise<void>,
  ): Promise<void> => {
    const candidate = parseRemoval(raw);
    const directory = join(root, directoryName);
    const before = await findBySubject(directory, candidate.name);
    if (before === undefined) throw new Error(`memory ${candidate.name} does not exist`);
    if (candidate.previous !== undefined && normal(candidate.previous) !== before.body) {
      throw new Error('memory changed or was not read; supply its exact current body as previous');
    }
    const path = join(directory, before.filename);
    const index = await indexLocation(root);
    const oldIndex = await readIndex(index.readPath, directoryName);
    const nextIndex = dropFromIndex(oldIndex, candidate.name, before.filename, directoryName);

    await verifyMemoryFile(path, before.text);
    await removeFile(path);
    const changes: MemoryChange[] = [];
    if (nextIndex !== oldIndex || index.readPath !== index.path) {
      await updateWrittenIndex(index.path, nextIndex);
      changes.push({ path: index.relativePath, content: '' });
    }
    changes.push({ path: `${directoryName}/${before.filename}`, content: '' });
    await recordChanges(changes, record);
  };

  const apply = async (root: string, raw: unknown, record: (change: MemoryChange) => Promise<void>): Promise<void> => {
    const candidate = parseCandidate(raw);
    const directory = join(root, directoryName);
    await directDirectory(directory);
    const index = await indexLocation(root);
    const oldIndex = await readIndex(index.readPath, directoryName);

    const before = await findBySubject(directory, candidate.name);
    const filename = before?.filename ?? `${candidate.name}.md`;
    if (!FILE.test(filename) || filename.toLowerCase() === 'index.md') {
      throw new Error(`memory filename cannot be safely indexed: ${filename}`);
    }
    const path = join(directory, filename);
    if (before === undefined && await directFile(path) !== undefined) {
      throw new Error(`memory filename already belongs to another entry: ${filename}`);
    }

    const metadata = before?.data.metadata;
    const oldType = isObject(metadata) ? metadata.type : undefined;
    const bodyChanged = before !== undefined && before.body !== candidate.content;
    const metaChanged = before === undefined
      || before.data.description !== candidate.description
      || oldType !== candidate.type;
    if (candidate.previous === undefined ? bodyChanged : normal(candidate.previous) !== before?.body) {
      throw new Error('memory changed or was not read; supply its exact current body as previous');
    }

    const now = new Date().toISOString();
    const created = typeof before?.data.created === 'string' ? before.data.created : now;
    const content = `---\n${stringify({
      ...(before?.data ?? {}),
      name: candidate.name,
      description: candidate.description,
      created,
      updated: now,
      metadata: { ...(isObject(metadata) ? metadata : {}), type: candidate.type },
    })}---\n\n${candidate.content}\n`;
    const nextIndex = updateIndex(oldIndex, candidate.name, filename, candidate.description, directoryName);

    await writeMemoryFile(path, content, before?.text ?? null);
    const changes = [{ path: `${directoryName}/${filename}`, content }];
    if (nextIndex.text !== oldIndex || metaChanged || index.readPath !== index.path) {
      await updateWrittenIndex(index.path, nextIndex.text);
      changes.push({ path: index.relativePath, content: nextIndex.entry });
    }
    await recordChanges(changes, record);
  };

  const applyConsolidate = async (root: string): Promise<MemoryConsolidationReport> => {
    const directory = join(root, directoryName);
    const index = await indexLocation(root);
    // Nothing to consolidate: no memory directory and no root index to rebuild.
    if (await directDirectory(directory) === undefined && index.readPath !== index.path) {
      return { merged: [], pruned: [], indexRebuilt: false };
    }
    const merged: string[] = [];
    const pruned: string[] = [];
    const oldIndex = await readIndex(index.readPath, directoryName);
    const parsed = await listParsed(directory);
    const bySubject = new Map<string, ParsedMemory[]>();
    for (const entry of parsed) {
      const entryName = typeof entry.data.name === 'string' ? entry.data.name : stemOf(entry.filename);
      const subject = normalizeMemorySubject(entryName);
      const group = bySubject.get(subject) ?? [];
      group.push(entry);
      bySubject.set(subject, group);
    }
    for (const group of bySubject.values()) {
      if (group.length <= 1) continue;
      const sorted = [...group].sort((left, right) => {
        const leftUpdated = typeof left.data.updated === 'string' ? left.data.updated : '';
        const rightUpdated = typeof right.data.updated === 'string' ? right.data.updated : '';
        return rightUpdated.localeCompare(leftUpdated) || left.filename.localeCompare(right.filename);
      });
      const keeper = sorted[0]!;
      const keeperName = typeof keeper.data.name === 'string' ? keeper.data.name : stemOf(keeper.filename);
      let body = keeper.body;
      const metadata = keeper.data.metadata;
      const keeperType = isObject(metadata) ? metadata.type : undefined;
      const duplicates = sorted.slice(1);
      for (const duplicate of duplicates) {
        // A previous pass may have saved the keeper before removing a duplicate.
        if (!`\n\n${body}\n\n`.includes(`\n\n${duplicate.body}\n\n`)) body = `${body}\n\n${duplicate.body}`;
      }
      merged.push(keeperName);
      const now = new Date().toISOString();
      const created = typeof keeper.data.created === 'string' ? keeper.data.created : now;
      const description = typeof keeper.data.description === 'string' ? keeper.data.description : keeperName;
      const content = `---\n${stringify({
        ...keeper.data,
        name: keeperName,
        description,
        created,
        updated: now,
        metadata: { ...(isObject(metadata) ? metadata : {}), ...(keeperType === undefined ? {} : { type: keeperType }) },
      })}---\n\n${body}\n`;
      await writeMemoryFile(join(directory, keeper.filename), content, keeper.text);
      for (const duplicate of duplicates) {
        const path = join(directory, duplicate.filename);
        await verifyMemoryFile(path, duplicate.text);
        await removeFile(path);
        pruned.push(String(duplicate.data.name));
      }
    }
    // The active index is rebuilt from the surviving memories; a legacy index
    // left behind inside the memory directory is never the target.
    const entries = new Map((await listParsed(directory)).filter(({ filename }) => FILE.test(filename)).map(({ filename, data }) => {
      const name = data.name as string;
      const description = typeof data.description === 'string' ? data.description : name;
      return [filename, indexLine(name, `${directoryName}/${filename}`, description)];
    }));
    const nextIndex = await rebuildIndex(oldIndex, entries, directoryName, root);
    const indexRebuilt = nextIndex !== oldIndex || index.readPath !== index.path;
    if (indexRebuilt) await writeMemoryFile(index.path, nextIndex);
    return { merged, pruned, indexRebuilt };
  };

  const enqueue = async <T,>(task: (root: string) => Promise<T>): Promise<T> => {
    const root = await realpath(workspaceRoot);
    return writes.run(root, () => task(root));
  };

  return {
    index,
    list,
    read,
    save(raw, record) {
      return enqueue(root => apply(root, raw, record));
    },
    remove(raw, record) {
      return enqueue(root => applyRemove(root, raw, record));
    },
    consolidate() {
      return enqueue(applyConsolidate);
    },
  };
}
