import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalizeNearestExisting, FileDurabilityError, FileMutationQueue, isMissing, readRegularText, removeFile, replaceFile } from '../../core/workspace/file-io.mts';
import type { JsonlSessionPersistence } from '@wrenyard/session-jsonl';
import type { LedgerEvent, LedgerEventDraft } from '@wrenyard/protocol/session';
import {
  contentVersion,
  currentDocument,
  documentChange,
  makeDocumentDraft,
} from './document-history.mts';

export interface DocumentCommitContext {
  sessionId: string;
  turn: number;
  step: number;
  parent: string;
}

export interface DocumentCommit {
  path: string;
  title: string;
  /** Exact content read by the service; null means the file must not exist. */
  before: string | null;
  /** Null deletes the document. */
  content: string | null;
  context?: DocumentCommitContext;
}

export interface DocumentAuthority {
  commitDocument(input: DocumentCommit): Promise<void>;
  hasLegacyPending(): Promise<boolean>;
}

function conflict(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const documentWrites = new FileMutationQueue();

/** Coarse parent-facing error category; never embeds raw paths or stack text. */
function errorCategory(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]+$/u.test(code) ? code : 'io_error';
}

/**
 * The document file is the sole content authority: the mutation completes at
 * the atomic replacement (or the unlink for a delete). Session history is then
 * recorded once; a crash between the two may leave the last operation out of
 * history, which an explicit reread of the file resolves. A pre-existing
 * document-commit.json from an older format is preserved verbatim and never
 * replayed or removed.
 */
class DocumentCommitter {
  private readonly journal: string;
  private canonicalRoot?: Promise<string>;

  constructor(
    private readonly workspaceRoot: string,
    directory: string,
    private readonly read: (sessionId: string) => Promise<LedgerEvent[]>,
    private readonly append: (sessionId: string, draft: LedgerEventDraft) => Promise<LedgerEvent>,
    private readonly sync: (sessionId: string) => Promise<void>,
  ) {
    this.journal = resolve(directory, 'document-commit.json');
  }

  /**
   * Presence-only legacy check: a pending document-commit.json left by the
   * durable-transaction format is preserved untouched and never blocks use.
   * Callers must treat the current file on disk as authoritative and reread it.
   */
  async hasLegacyPending(): Promise<boolean> {
    try { await lstat(this.journal); return true } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async commit(input: DocumentCommit): Promise<void> {
    const file = await this.target(input.path);
    await documentWrites.run(file, () => this.commitFile(file, input));
  }

  /** Recheck the current content while holding the file's write queue. */
  private async commitFile(file: string, input: DocumentCommit): Promise<void> {
    if (input.context !== undefined && (!input.context.sessionId || !input.context.parent
      || !Number.isSafeInteger(input.context.turn) || input.context.turn < 1
      || !Number.isSafeInteger(input.context.step) || input.context.step < 1)) {
      throw new Error('Invalid document commit provenance');
    }
    const verify = async () => {
      await this.target(input.path);
      if (await readRegularText(file) !== input.before) throw conflict('conflict', 'Document changed before commit; read it again');
    };
    await verify();
    let events: LedgerEvent[] = [];
    if (input.context !== undefined) {
      events = await this.read(input.context.sessionId);
      if (!events.some((event) => event.type === 'session.created')) {
        throw conflict('missing_session', 'Document commit requires an existing session');
      }
      currentDocument(events, input.path);
    }
    try {
      if (input.content === null) {
        await verify();
        await removeFile(file);
      } else {
        const mode = input.before === null ? undefined : (await lstat(file)).mode & 0o777;
        await replaceFile(file, input.content, { mode, beforeRename: verify });
      }
    } catch (error) {
      if (error instanceof FileDurabilityError) {
        throw conflict('durability_failed', `Document was already changed but durability confirmation failed; read it again before retrying: ${errorCategory(error.cause)}`);
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'conflict' || code === 'not_a_file') throw error;
      throw conflict('write_failed', `Document write failed before publishing the change: ${errorCategory(error)}`);
    }
    if (input.context === undefined) return;
    try {
      const context = input.context;
      if (input.content !== null) {
        const draft = makeDocumentDraft(
          { path: input.path, title: input.title, content: input.content },
          events,
          { turn: context.turn, step: context.step, parent: context.parent, source: 'write' },
        );
        if (draft !== undefined) await this.append(context.sessionId, draft);
      }
      await this.append(context.sessionId, {
        type: 'workspace.changed',
        turn: context.turn,
        step: context.step,
        parent: context.parent,
        scope: 'document',
        target: input.path,
        change: input.content === null ? 'deleted' : input.before === null ? 'created' : 'updated',
        version: contentVersion(input.content ?? input.before ?? ''),
      });
      await this.sync(context.sessionId);
    } catch (error) {
      throw conflict(
        'history_failed',
        `Document was already changed but its session history could not be recorded; read it again instead of retrying the write: ${errorCategory(error)}`,
      );
    }
  }

  /** A delayed read must not replace the current view with an obsolete snapshot. */
  async validateSnapshot(path: string, version: string): Promise<void> {
    const content = await readRegularText(await this.target(path, false));
    if (content === null || contentVersion(content) !== version) {
      throw conflict('conflict', 'Document changed before its read was recorded; read it again');
    }
  }

  private async target(key: string, mutation = true): Promise<string> {
    if (key.includes('\0') || key.includes('\\') || key.includes(':')
      || key.split('/').some((part) => part === '.' || part === '..' || part === '')
      || !key.endsWith('.md')
      || (mutation && !/^(?:projects\/(?:[^/]+\/)+(?:AGENTS\.md|docs\/(?:specs|reports|handoff)\/[^/]+\.md)|docs\/(?:specs|reports|handoff)\/\d{4}-\d{2}-\d{2}\/[^/]+\.md)$/u.test(key))) {
      throw new Error('Invalid document commit target');
    }
    const root = await (this.canonicalRoot ??= realpath(this.workspaceRoot).catch(error => {
      this.canonicalRoot = undefined;
      throw error;
    }));
    const file = resolve(root, key);
    if (await canonicalizeNearestExisting(file) !== file) {
      throw new Error('Document commit target escapes its canonical location');
    }
    return file;
  }
}

/**
 * Wire {@link DocumentCommitter} onto a persistence backend and attach the
 * `beforeAppend` document validation & unified-diff computation hook.
 */
export function createDocumentAuthority(options: {
  workspaceRoot: string;
  stateRoot: string;
  persistence: JsonlSessionPersistence;
}): DocumentAuthority {
  const { workspaceRoot, stateRoot, persistence } = options;
  const digest = createHash('sha256').update(workspaceRoot, 'utf8').digest('hex');
  const directory = join(stateRoot, 'session', digest);

  const committer = new DocumentCommitter(
    workspaceRoot,
    directory,
    (sessionId) => persistence.readDirect(sessionId),
    (sessionId, draft) => persistence.appendDirect(sessionId, draft, { fromExclusive: true }),
    (sessionId) => persistence.syncSessionFile(sessionId),
  );

  persistence.setBeforeAppendHook(async ({ events, draft, fromExclusive, isSeed }) => {
    if (isSeed === true) {
      return { action: 'append', draft };
    }
    const documentCommit = fromExclusive === true;
    if (draft.type === 'workspace.changed' && draft.scope === 'document' && !documentCommit) {
      throw new Error('Document changes must use commitDocument');
    }
    if (draft.type === 'document.content') {
      const { path, version } = draft;
      if (!documentCommit) await committer.validateSnapshot(path, version);
      if (draft.source === 'write' && !documentCommit) {
        throw new Error('Document writes must use commitDocument');
      }
      if (draft.format !== 'full' || draft.base !== undefined || contentVersion(draft.content) !== version) {
        throw new Error('Document append requires a verified full snapshot');
      }
      const change = documentChange(path, currentDocument(events, path)?.content, draft.content);
      if (change === undefined) {
        let existing: LedgerEvent | undefined;
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]!;
          if (event.type === 'document.content' && event.path === path && event.version === version) {
            existing = event;
            break;
          }
        }
        if (existing !== undefined) {
          return { action: 'return-existing', event: existing };
        }
      }
      const nextDraft = { ...draft, ...change };
      currentDocument([...events, { ...nextDraft, seq: 0, at: '' } as LedgerEvent], nextDraft.path);
      return { action: 'append', draft: nextDraft as LedgerEventDraft };
    }
    return { action: 'append', draft };
  });

  return {
    async commitDocument(input: DocumentCommit): Promise<void> {
      const captured = structuredClone(input);
      await persistence.enqueueExclusive(() => committer.commit(captured));
    },
    hasLegacyPending: () => committer.hasLegacyPending(),
  };
}
