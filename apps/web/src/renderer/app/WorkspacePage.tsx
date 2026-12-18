import { useState } from 'react';
import { Page, PageContent, PageHeader, PageTitle } from '@/renderer/components/page';
import { PrivateView } from '@/renderer/pages/agents/AgentsPage';
import type { ReactNode } from 'react';
import type { Workspace } from './useWorkspace';

export type WorkspacePageId = 'projects' | 'dm';

export function WorkspacePage({ page, workspace, children, actions }: { page: WorkspacePageId; workspace: Workspace; children?: ReactNode; actions?: ReactNode }) {
  const { tickets, bots, selectedId, location } = workspace;
  const id = location?.page === page ? selectedId : undefined;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  if (page === 'dm') {
    const bot = bots.data?.bots.find(entry => entry.id === id);
    return <Page data-page={page}>
      {bot ? <PrivateView key={bot.id} bot={bot} column actions={actions} generation={workspace.generation}
        botNames={new Map(bots.data?.bots.map(entry => [entry.id, entry.name]))}
        draft={drafts[bot.id] ?? ''} onDraftChange={text => setDrafts(previous => ({ ...previous, [bot.id]: text }))} /> : <>
        <PageHeader><PageTitle>私聊</PageTitle>{actions && <div className="ml-auto shrink-0">{actions}</div>}</PageHeader>
        <PageContent>{bots.isError ? '机器人列表暂不可用' : '请选择机器人开始私聊'}</PageContent>
      </>}
    </Page>;
  }
  return <Page data-page={page}>
    <PageHeader tools><PageTitle>项目</PageTitle>{actions}</PageHeader>
    <PageContent flush className="[overflow-anchor:none]">
      {tickets.isLoadingError && <p role="status" className="px-4 py-3">单据列表暂不可用</p>}
      {tickets.isPending && <p className="px-4 py-3">正在读取单据…</p>}
      {children}
    </PageContent>
  </Page>;
}
