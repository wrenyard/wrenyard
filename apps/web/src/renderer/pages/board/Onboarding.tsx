import { Check, ChevronRight } from 'lucide-react';
import { shell } from '../../lib/desktop';
import { CreateTicketButton } from './CreateTicketButton';

export function Onboarding({ generation, workspaceReady, endpointReady, projects, onWorkspace, onModels }: {
  generation: number; workspaceReady: boolean; endpointReady: boolean; projects: readonly string[];
  onWorkspace: () => void; onModels: () => void;
}) {
  const steps = [
    { title: '选择或初始化工作区', done: workspaceReady, open: onWorkspace },
    { title: '连接模型端点', done: endpointReady, open: onModels },
    { title: '添加第一个 Git 项目', done: projects.length > 0 },
  ];
  const completed = steps.filter(step => step.done).length;
  if (completed === steps.length) return <div className="m-auto flex flex-col items-center gap-3 px-4 py-10 text-sm">
    <p className="text-muted-foreground">工作区、模型端点和项目已就绪</p>
    <CreateTicketButton api={shell} generation={generation} defaultType="task" projects={projects}
      defaultProject={projects.length === 1 ? projects[0] : undefined} label="创建你的第一张任务单" />
  </div>;
  return <section aria-label="首次使用" className="m-auto w-full max-w-md px-5 py-8 text-sm">
    <h2 className="flex items-center justify-between font-semibold">开始使用 Wrenyard
      <span className="text-xs font-normal text-muted-foreground">已完成 {completed} / 3</span>
    </h2>
    <p className="mt-2 mb-4 text-xs leading-5 text-muted-foreground">工作区保存单据和项目配置，请选择代码仓库以外的目录。</p>
    <ol className="divide-y">{steps.map(({ title, done, open }, index) => {
      const Row = open ? 'button' : 'div';
      return <li key={title}>
        <Row type={open ? 'button' : undefined} onClick={open} className="flex min-h-12 w-full items-center gap-3 rounded-md px-1 text-left enabled:hover:bg-surface-container-low">
          <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-full border text-xs">{done ? <Check size={15} /> : index + 1}</span>
          <span className="flex-1">{title}</span>
          <span className="text-xs text-muted-foreground">{done ? '已完成' : '待完成'}</span>
          {open && <ChevronRight size={15} aria-hidden="true" />}
        </Row>
        {!open && !done && <p className="pl-10 text-xs leading-5 text-muted-foreground">
          在目标设备的 Git 仓库目录下打开终端，运行 <code className="whitespace-nowrap text-foreground">wrenyard project add</code>，然后刷新此页。
        </p>}
      </li>;
    })}</ol>
  </section>;
}
