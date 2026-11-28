/** Contract tests for ForemanEventStore caching (2026-11-28-architecture-entropy-governance.md). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initDb } from '../lib/db/connection.mts';
import { ForemanEventStore } from '../lib/events/event-store.mts';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('ForemanEventStore', () => {
  it('resolves task_id once the task row exists without permanent negative caching', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrenyard-event-store-'));
    roots.push(dir);
    const db = initDb(join(dir, 'wrenyard.db'));
    const store = new ForemanEventStore(db);

    store.append({
      id: 'ev-1',
      kind: 'test.before',
      source: 'test',
      severity: 'info',
      occurredAt: new Date().toISOString(),
      refs: { taskId: 'task-1' },
    });

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tasks (id, template, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    ).run('task-1', 'explore', 'running', now, now);

    store.append({
      id: 'ev-2',
      kind: 'test.after',
      source: 'test',
      severity: 'info',
      occurredAt: new Date().toISOString(),
      refs: { taskId: 'task-1' },
    });

    const rows = db.prepare(`SELECT type, task_id FROM events ORDER BY id ASC`).all() as Array<{
      type: string;
      task_id: string | null;
    }>;
    expect(rows).toEqual([
      { type: 'test.before', task_id: null },
      { type: 'test.after', task_id: 'task-1' },
    ]);
    db.close();
  });
});
