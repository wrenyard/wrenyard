// Source: Zed-style diff view and directory tree (2026-12-13). The tree the diff view lists the changed files in:
// folders before files and each by name whatever order the daemon lists them in, a chain of single folders read as
// one row, and the rows a reader sees once a folder is folded.
import { describe, expect, it } from 'vitest';
import type { ChangeFile } from '@wrenyard/protocol/workspace';
import { buildDiffTree, diffTreeRows } from '../src/renderer/pages/tickets/diff-tree';

const file = (path: string, status: ChangeFile['status'] = 'modified'): ChangeFile => ({ path, status, additions: 1 });
/** Every row the panel shows with no folder folded, a row per line, indented by its depth. */
const outline = (files: ChangeFile[], folded: ReadonlySet<string> = new Set()) =>
  diffTreeRows(buildDiffTree(files), folded).map(row => `${'  '.repeat(row.depth)}${row.name}`);

describe('diff directory tree', () => {
  it('reads a chain of single folders as one row down to the changed file', () => {
    const [row, ...rest] = buildDiffTree([file('Game/Source/Sample/Gamemode/PVPGame/PVPGameMode.cpp')]);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ kind: 'dir', path: 'Game/Source/Sample/Gamemode/PVPGame', name: 'Game/Source/Sample/Gamemode/PVPGame', depth: 0, files: 1 });
    expect(outline([file('Game/Source/Sample/Gamemode/PVPGame/PVPGameMode.cpp')])).toEqual(['Game/Source/Sample/Gamemode/PVPGame', '  PVPGameMode.cpp']);
  });

  it('keeps a folder apart that also holds a file or a second folder, and lists folders before files, each by name', () => {
    const files = [
      file('Game/zeta.cpp'), file('Game/Source/Sample/Sample.Build.cs'), file('Game/Source/Sample/Gamemode/PVPGame/PVPGameMode.cpp'),
      file('Game/Source/Other/main.cpp'), file('Game/Beta.h'), file('alpha.ts', 'added'), file('Tools/build.mjs', 'untracked'),
    ];
    expect(outline(files)).toEqual([
      'Game',
      '  Source',
      '    Other',
      '      main.cpp',
      '    Sample',
      '      Gamemode/PVPGame',
      '        PVPGameMode.cpp',
      '      Sample.Build.cs',
      '  Beta.h',
      '  zeta.cpp',
      'Tools',
      '  build.mjs',
      'alpha.ts',
    ]);
    // A folder counts the files below it; a file keeps the place of its block in the diff.
    const rows = diffTreeRows(buildDiffTree(files), new Set());
    expect(rows[0]).toMatchObject({ kind: 'dir', files: 5 });
    expect(rows.find(row => row.kind === 'file' && row.path === 'alpha.ts')).toMatchObject({ kind: 'file', index: 5, file: files[5] });
  });

  it('hides the rows of a folded folder until the folder opens again', () => {
    const files = [file('src/a.ts'), file('src/lib/b.ts'), file('src/c.ts'), file('root.md', 'added')];
    const all = ['src', '  lib', '    b.ts', '  a.ts', '  c.ts', 'root.md'];
    expect(outline(files)).toEqual(all);
    const folded = new Set(['src/lib']);
    expect(outline(files, folded)).toEqual(['src', '  lib', '  a.ts', '  c.ts', 'root.md']);
    // Folding the outer folder takes the inner one with it.
    folded.add('src');
    expect(outline(files, folded)).toEqual(['src', 'root.md']);
    folded.clear();
    expect(outline(files, folded)).toEqual(all);
  });
});
