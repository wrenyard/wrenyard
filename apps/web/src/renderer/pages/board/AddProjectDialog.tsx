import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ProjectProbeResult } from '@wrenyard/protocol/project';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { Input } from '../../components/ui/input';
import { Textarea } from '../../components/ui/textarea';
import { shell } from '../../lib/desktop';
import { transport } from '../../lib/node-transport';
import { requestFailure } from '../../lib/offline-owner';
import { projectCatalogQuery } from '../../lib/queries';

function projectError(cause: unknown): string {
  switch ((cause as { code?: string })?.code) {
    case 'invalid_checkout': return '请输入本机仓库的绝对路径，不能包含上级目录（..）。';
    case 'not_git_root': return '未找到 Git 仓库，请检查根目录路径。';
    case 'no_branches': return '仓库还没有本地分支，请先创建初始提交。';
    case 'invalid_branch': return '请选择已有的本地分支。';
    case 'invalid_project_id': return '请换一个项目名，仅使用字母、数字、点、下划线或连字符，避免保留名称和符号链接。';
    case 'project_exists': return '项目名已注册，请换一个名称。';
    default: return requestFailure(cause);
  }
}

export function AddProjectDialog({ generation, onClose, onAdded, selectWorkspace }: {
  generation: number; onClose: () => void; onAdded: (name: string) => void; selectWorkspace?: () => void;
}) {
  const cache = useQueryClient();
  const [path, setPath] = useState('');
  const [draft, setDraft] = useState<(Omit<ProjectProbeResult, 'ci'> & { ci: string })>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (!path.trim()) return;
    let current = true;
    const timer = setTimeout(() => {
      void shell.project.probe({ checkout_path: path.trim() }).then(result => {
        if (current) setDraft({ ...result, ci: result.ci.join('\n') });
      }, cause => {
        if (current) setError(projectError(cause));
      });
    }, 300);
    return () => { current = false; clearTimeout(timer); };
  }, [path]);

  const add = useMutation({
    mutationFn: (project: ProjectProbeResult) => {
      transport.checkWorkspace(generation);
      return shell.project.add(project);
    },
    retry: false,
    onSuccess: result => {
      const { queryKey } = projectCatalogQuery(shell.project, generation);
      cache.setQueryData(queryKey, rows => [...(rows ?? []).filter(row => row.name !== result.project), { name: result.project, hostVisible: true }]);
      void cache.invalidateQueries({ queryKey });
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'intent-tree'] });
      if (transport.workspaceGeneration() && transport.workspaceGeneration() !== generation) return;
      onAdded(result.project);
    },
    onError: cause => setError(projectError(cause)),
  });
  const ready = !selectWorkspace && draft && draft.project.trim() && draft.default_branch.trim();
  return <Dialog open onOpenChange={open => { if (!open && !add.isPending) onClose(); }}>
    <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
      <DialogHeader><DialogTitle>添加项目</DialogTitle></DialogHeader>
      <form className="min-w-0 space-y-4" onSubmit={event => {
        event.preventDefault();
        if (!draft || !ready || add.isPending) return;
        setError('');
        add.mutate({ ...draft, project: draft.project.trim(), default_branch: draft.default_branch.trim(), ci: draft.ci.split('\n').map(line => line.trim()).filter(Boolean) });
      }}>
        {selectWorkspace && <p className="text-muted-foreground">请先<button type="button" className="text-foreground underline" onClick={selectWorkspace}>选择工作区</button>，用于保存项目配置。</p>}
        <fieldset className="min-w-0 space-y-3" disabled={add.isPending || !!selectWorkspace}>
          <label className="grid gap-1.5">本机 Git 仓库目录
            <Input autoFocus required spellCheck={false} value={path} placeholder="输入仓库根目录的绝对路径" onChange={event => {
              setPath(event.target.value); setDraft(undefined); setError('');
            }} />
          </label>
          {draft ? <>
            <label className="grid gap-1.5">项目名
              <Input required value={draft.project} onChange={event => setDraft({ ...draft, project: event.target.value })} />
            </label>
            <label className="grid gap-1.5">默认分支
              <Input required value={draft.default_branch} onChange={event => setDraft({ ...draft, default_branch: event.target.value })} />
            </label>
            <label className="grid gap-1.5">CI 命令（选填）
              <Textarea rows={2} spellCheck={false} value={draft.ci} placeholder="每行一条，留空跳过 CI" onChange={event => setDraft({ ...draft, ci: event.target.value })} />
            </label>
            <p className="text-xs text-muted-foreground">确认后将配置写入工作区。CI 命令会在合入前执行。</p>
          </> : path.trim() && !error && <p role="status" className="text-muted-foreground">正在识别仓库…</p>}
        </fieldset>
        {error && <p role="alert" className="break-words text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={add.isPending} onClick={onClose}>取消</Button>
          <Button type="submit" disabled={!ready || add.isPending}>{add.isPending ? '添加中…' : '确认添加'}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
