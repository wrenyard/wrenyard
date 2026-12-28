import { useEffect, useState } from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import type { ConnectorRecord } from '@wrenyard/protocol/agent';
import { Button } from '@/renderer/components/ui/button';
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/renderer/components/ui/card';
import { platformLabel } from '@/renderer/lib/connector-labels';
import { ConnectorEditorForm } from '../../bots/BotConnectorEditorPage';
import { ConnectorListContent } from '../../bots/BotConnectorsListPage';

type SectionView =
  | { mode: 'list' }
  | { mode: 'add'; initialPlatform?: string }
  | { mode: 'edit'; connector: ConnectorRecord };

export function ConnectorsSection(props: { botId: string }) {
  const [view, setView] = useState<SectionView>({ mode: 'list' });

  useEffect(() => {
    setView({ mode: 'list' });
  }, [props.botId]);

  const isList = view.mode === 'list';

  return (
    <Card data-section="external-connectors">
      <CardHeader>
        {isList ? (
          <>
            <CardTitle>外部连接</CardTitle>
            <CardDescription>把 Telegram 或企业微信账号接到这个机器人，消息按它自己的权限处理。</CardDescription>
            <CardAction>
              <Button type="button" variant="outline" size="sm" onClick={() => setView({ mode: 'add' })}>
                <Plus className="size-3.5" aria-hidden="true" />
                添加连接
              </Button>
            </CardAction>
          </>
        ) : (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="返回外部连接列表"
              onClick={() => setView({ mode: 'list' })}
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </Button>
            <CardTitle>
              {view.mode === 'edit' ? `编辑 ${platformLabel(view.connector.platform)} 连接` : '添加外部连接'}
            </CardTitle>
          </div>
        )}
      </CardHeader>
      <CardContent>
        {isList ? (
          <ConnectorListContent
            botId={props.botId}
            onAdd={initialPlatform => setView({ mode: 'add', initialPlatform })}
            onEdit={connector => setView({ mode: 'edit', connector })}
          />
        ) : (
          <ConnectorEditorForm
            botId={props.botId}
            connector={view.mode === 'edit' ? view.connector : undefined}
            initialPlatform={view.mode === 'add' ? view.initialPlatform : undefined}
            onCancel={() => setView({ mode: 'list' })}
            onSaved={() => setView({ mode: 'list' })}
            onDeleted={() => setView({ mode: 'list' })}
          />
        )}
      </CardContent>
    </Card>
  );
}
