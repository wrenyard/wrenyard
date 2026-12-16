import type { ChangeFile } from '@wrenyard/protocol/workspace';

/**
 * The directory tree of a diff: the changed files below their folders, as an editor's project panel lists them.
 * A folder that holds nothing but one folder is one row naming both (`apps/web`), and every level lists its
 * folders before its files, each group by name.
 */
export type DiffTreeNode<T extends ChangeFile = ChangeFile> =
  | { kind: 'dir'; path: string; name: string; depth: number; children: DiffTreeNode<T>[]; files: number }
  | { kind: 'file'; path: string; name: string; depth: number; file: T; index: number };

interface Folder<T> { children: Map<string, Folder<T>>; files: { file: T; index: number }[] }

const byName = (a: { name: string }, b: { name: string }) => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};
const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function rows<T extends ChangeFile>(folder: Folder<T>, parent: string, depth: number): DiffTreeNode<T>[] {
  const dirs = [...folder.children].map(([name, child]): DiffTreeNode<T> => {
    let label = name;
    let held = child;
    while (held.files.length === 0 && held.children.size === 1) {
      const [only, next] = [...held.children][0]!;
      label += `/${only}`;
      held = next;
    }
    const path = parent ? `${parent}/${label}` : label;
    const children = rows(held, path, depth + 1);
    const files = children.reduce((sum, node) => sum + (node.kind === 'file' ? 1 : node.files), 0);
    return { kind: 'dir', path, name: label, depth, children, files };
  });
  const files = folder.files.map(({ file, index }): DiffTreeNode<T> => ({ kind: 'file', path: file.path, name: fileName(file.path), depth, file, index }));
  return [...dirs.sort(byName), ...files.sort(byName)];
}

/** The tree of the changed files, in the order the panel shows. */
export function buildDiffTree<T extends ChangeFile>(files: readonly T[]): DiffTreeNode<T>[] {
  const root: Folder<T> = { children: new Map(), files: [] };
  files.forEach((file, index) => {
    const parts = file.path.split('/');
    parts.pop();
    let folder = root;
    for (const part of parts) {
      let child = folder.children.get(part);
      if (!child) folder.children.set(part, child = { children: new Map(), files: [] });
      folder = child;
    }
    folder.files.push({ file, index });
  });
  return rows(root, '', 0);
}

/** The rows a reader sees: a folder's rows follow its own unless the folder is in `folded`. */
export function diffTreeRows<T extends ChangeFile>(nodes: readonly DiffTreeNode<T>[], folded: ReadonlySet<string>): DiffTreeNode<T>[] {
  const visible: DiffTreeNode<T>[] = [];
  const visit = (nodes: readonly DiffTreeNode<T>[]) => {
    for (const node of nodes) {
      visible.push(node);
      if (node.kind === 'dir' && !folded.has(node.path)) visit(node.children);
    }
  };
  visit(nodes);
  return visible;
}
