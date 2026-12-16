/**
 * Unified diff parsing shared by the transcript's file change preview and the ticket diff view. A patch always
 * arrives computed (by Pi or by the owning daemon), so only its lines are read here; the Web App diffs nothing.
 */

export type DiffLine =
  | {
    kind: 'added' | 'removed' | 'context';
    text: string;
    /** The line's number in the file it belongs to: the old file for a removed line, the new file for the others. */
    number?: number;
    /** A context line's number in the old file. */
    oldNumber?: number;
  }
  | { kind: 'hunk'; old: string; new: string; heading?: string }
  | { kind: 'gap' }
  | { kind: 'notice'; text: string };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/;
const FILE_HEADER = /(?:^|(?<=\n))diff --git /gu;

/** A hunk range as Git prints it: `42`, or `42,9` when the length is not 1. */
const range = (start: string, count: string | undefined) => count === undefined ? start : `${start},${count}`;

/** The lines of a patch, without the empty line that follows its final newline. */
export function patchLines(patch: string): string[] {
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/**
 * The hunks of one file's patch. Before the first `@@` line only Git's file header is expected and skipped.
 * Returns undefined when a line inside a hunk is not a diff line, so a caller can fall back to its raw text.
 *
 * With `hunkHeaders` every `@@` line is kept with the function name Git found for it. Otherwise the preview
 * form applies: the first `@@` line is dropped and each later one separates two hunks with a gap.
 */
export function parseUnifiedDiff(lines: readonly string[], { hunkHeaders = false } = {}): DiffLine[] | undefined {
  const output: DiffLine[] = [];
  let oldNumber = 0;
  let newNumber = 0;
  let inHunk = false;
  for (const line of lines) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      const heading = hunk[5];
      if (hunkHeaders) output.push({ kind: 'hunk', old: `-${range(hunk[1]!, hunk[2])}`, new: `+${range(hunk[3]!, hunk[4])}`, ...(heading && { heading }) });
      else if (inHunk) output.push({ kind: 'gap' });
      oldNumber = Number(hunk[1]);
      newNumber = Number(hunk[3]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    const text = line.slice(1);
    switch (line[0]) {
      case '+': output.push({ kind: 'added', text, number: newNumber++ }); break;
      case '-': output.push({ kind: 'removed', text, number: oldNumber++ }); break;
      case ' ':
        output.push({ kind: 'context', text, number: newNumber++, oldNumber: oldNumber++ });
        break;
      default:
        if (line === '\\ No newline at end of file') output.push({ kind: 'notice', text: '文件末尾没有换行' });
        else return undefined;
    }
  }
  return output;
}

/** The patches of the files named in one multi-file patch, each from its `diff --git` line. */
export function splitFilePatches(patch: string): string[] {
  const sections: string[] = [];
  let start = -1;
  for (let match = FILE_HEADER.exec(patch); match; match = FILE_HEADER.exec(patch)) {
    if (start >= 0) sections.push(patch.slice(start, match.index));
    start = match.index;
  }
  if (start >= 0) sections.push(patch.slice(start));
  return sections;
}

/**
 * What the headers of a file's patch say that its hunks do not show: a permissions change
 * (`权限 100644 → 100755`), or that Git reported a binary file instead of lines.
 */
export function fileHeaderNotices(patch: string): string[] {
  const notices: string[] = [];
  for (const section of splitFilePatches(patch)) {
    const header: string[] = [];
    for (const line of section.split('\n')) {
      if (line.startsWith('@@')) break;
      header.push(line);
    }
    const before = header.find(line => line.startsWith('old mode '))?.slice(9);
    const after = header.find(line => line.startsWith('new mode '))?.slice(9);
    if (before && after && before !== after) notices.push(`权限 ${before} → ${after}`);
    if (header.some(line => line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))) notices.push('二进制文件');
  }
  return notices;
}
