import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  Eye,
  EyeOff,
  HelpCircle,
  Loader2,
  PlugZap,
  Server,
  ShieldAlert,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { cn } from 'cn';
import type {
  AgentListResult,
  ConnectorMember,
  ConnectorRecord,
} from '@wrenyard/protocol/agent';
import type {
  RoutedConnectorSaveParams,
  RoutedConnectorTestParams,
} from '@/shell-contract';
import { DIALOG_CONFIRM_CLASS } from '@/renderer/components/dialog-size';
import { Page, PageContent, PageHeader, PageTitle } from '@/renderer/components/page';
import { PlatformIcon } from '@/renderer/components/platform-icon';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/renderer/components/ui/alert-dialog';
import { Badge } from '@/renderer/components/ui/badge';
import { Button } from '@/renderer/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/renderer/components/ui/collapsible';
import { Input } from '@/renderer/components/ui/input';
import { Switch } from '@/renderer/components/ui/switch';
import { nodeKey as transportNodeKey } from '@/renderer/lib/node-identity';
import { useNodes } from '@/renderer/lib/queries';
import {
  connectorCredentialBadge,
  connectorCredentialFields,
  connectorCredentialGuide,
  connectorPlatforms,
  platformLabel,
  platformSummary,
} from '@/renderer/lib/connector-labels';
import {
  ConnectorSecurityBanner,
  connectorErrorMessage,
  scrubClientSecrets,
  useConnectorMutations,
} from './connector-shared';

interface ConnectorFormState {
  platform: string;
  members: ConnectorMember[];
  enabled: boolean;
  /** Draft credential values; blank fields in edit mode keep the stored device-local values. */
  credentials: Record<string, string>;
}

function defaultPlatform(initialPlatform?: string): string {
  const offered = connectorPlatforms();
  if (initialPlatform && offered.includes(initialPlatform)) return initialPlatform;
  return offered[0]!;
}

function initialFormState(connector?: ConnectorRecord, initialPlatform?: string): ConnectorFormState {
  if (connector) {
    return {
      platform: connector.platform,
      members: connector.members.map(member => ({ ...member })),
      enabled: connector.enabled,
      credentials: {},
    };
  }
  return {
    platform: defaultPlatform(initialPlatform),
    members: [],
    enabled: true,
    credentials: {},
  };
}

function collectTrimmedCredentials(credentials: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(credentials)) {
    const trimmed = value.trim();
    if (trimmed !== '') result[key] = trimmed;
  }
  return result;
}

function buildSaveParams(
  form: ConnectorFormState,
  botId: string,
  editingId?: string,
  targetNodeKey?: string,
): RoutedConnectorSaveParams {
  const credentials = collectTrimmedCredentials(form.credentials);
  return {
    ...(editingId === undefined ? {} : { id: editingId }),
    ...(targetNodeKey ? { nodeKey: targetNodeKey } : {}),
    platform: form.platform,
    botId,
    members: form.members.map(member => ({ id: member.id.trim(), displayName: member.displayName.trim() })),
    enabled: form.enabled,
    ...(Object.keys(credentials).length === 0 ? {} : { credentials }),
  };
}

function buildTestParams(
  form: ConnectorFormState,
  editingId?: string,
  targetNodeKey?: string,
): RoutedConnectorTestParams {
  const credentials = collectTrimmedCredentials(form.credentials);
  return {
    ...(editingId === undefined ? {} : { id: editingId }),
    ...(targetNodeKey ? { nodeKey: targetNodeKey } : {}),
    platform: form.platform,
    ...(Object.keys(credentials).length === 0 ? {} : { credentials }),
  };
}

function validateCredentialsForAction(form: ConnectorFormState, isEditing: boolean, actionLabel: string): string {
  if (isEditing) return '';
  const missing = connectorCredentialFields(form.platform).filter(
    field => field.required && (form.credentials[field.key]?.trim() ?? '') === '',
  );
  return missing.length > 0 ? `请填写${missing[0]!.label}后再${actionLabel}。` : '';
}

function validateForm(form: ConnectorFormState, isEditing: boolean): string {
  if (form.members.some(member => member.id.trim() === '' || member.displayName.trim() === '')) {
    return '请填写每个成员的 ID 和显示名，或删掉这一行。';
  }
  const seenMemberIds = new Set<string>();
  for (const member of form.members) {
    const trimmedId = member.id.trim();
    if (seenMemberIds.has(trimmedId)) return '成员 ID 不能重复，请检查白名单。';
    seenMemberIds.add(trimmedId);
  }
  if (isEditing) return '';
  const missing = connectorCredentialFields(form.platform).filter(
    field => field.required && (form.credentials[field.key]?.trim() ?? '') === '',
  );
  return missing.length > 0 ? `请填写${missing[0]!.label}。` : '';
}

export interface ConnectorEditorFormProps {
  botId: string;
  /** Existing connector when editing; omit when creating a new connector. */
  connector?: ConnectorRecord;
  /** Optional initial platform when adding a new connector. */
  initialPlatform?: string;
  /** Cancel / return to the list without saving. */
  onCancel: () => void;
  /** Called after saving succeeds. */
  onSaved?: (connector: ConnectorRecord) => void;
  /** Called after deleting succeeds in edit mode. */
  onDeleted?: (connectorId: string) => void;
  className?: string;
}

/**
 * Shared wizard form for adding or editing a device-local external connector.
 * Reused by `BotConnectorEditorPage` and settings `ConnectorsSection`.
 */
export function ConnectorEditorForm({
  botId,
  connector,
  initialPlatform,
  onCancel,
  onSaved,
  onDeleted,
  className,
}: ConnectorEditorFormProps) {
  const isEditing = connector !== undefined;
  const queryClient = useQueryClient();
  const nodes = useNodes();
  const onlineNodes = nodes.filter(node => node.online);
  const cachedBot = queryClient.getQueryData<AgentListResult>(['agents', 'list'])?.bots.find(entry => entry.id === botId);
  const defaultNewNodeKey = !isEditing && onlineNodes.length > 1
    ? (cachedBot?.nodeKey && onlineNodes.some(node => transportNodeKey(node) === cachedBot.nodeKey)
        ? cachedBot.nodeKey
        : transportNodeKey(onlineNodes[0]!))
    : undefined;
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | undefined>(defaultNewNodeKey);
  const { save, remove, test } = useConnectorMutations();
  const [form, setForm] = useState<ConnectorFormState>(() => initialFormState(connector, initialPlatform));
  const [visibleFields, setVisibleFields] = useState<Record<string, boolean>>({});
  const [guideOpen, setGuideOpen] = useState(false);
  const [problem, setProblem] = useState('');
  const [testProblem, setTestProblem] = useState('');
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const enableSwitchId = useId();
  const resetSave = save.reset;
  const resetRemove = remove.reset;
  const resetTest = test.reset;
  const connectorRef = useRef(connector);
  connectorRef.current = connector;
  const connectorId = connector?.id;
  const connectorNodeKey = connector?.nodeKey;
  const initializedForRef = useRef<{
    connectorId: string | undefined;
    connectorNodeKey: string | undefined;
    initialPlatform: string | undefined;
  }>({
    connectorId,
    connectorNodeKey,
    initialPlatform,
  });

  // Reset form only when switching to a different connector record or initial platform (never on 3s background polls).
  useEffect(() => {
    if (
      initializedForRef.current.connectorId === connectorId
      && initializedForRef.current.connectorNodeKey === connectorNodeKey
      && initializedForRef.current.initialPlatform === initialPlatform
    ) {
      return;
    }
    initializedForRef.current = { connectorId, connectorNodeKey, initialPlatform };
    setForm(initialFormState(connectorRef.current, initialPlatform));
    setSelectedNodeKey(defaultNewNodeKey);
    setVisibleFields({});
    setGuideOpen(false);
    setProblem('');
    setTestProblem('');
    setDeleteDialogOpen(false);
    resetSave();
    resetRemove();
    resetTest();
  }, [connectorId, connectorNodeKey, defaultNewNodeKey, initialPlatform, resetSave, resetRemove, resetTest]);

  const effectiveNodeKey = isEditing
    ? connector.nodeKey
    : onlineNodes.length > 1
      ? (selectedNodeKey && onlineNodes.some(node => transportNodeKey(node) === selectedNodeKey)
          ? selectedNodeKey
          : defaultNewNodeKey)
      : undefined;
  const editingNodeName = isEditing
    ? connector.nodeName ?? (connector.nodeKey ? nodes.find(node => transportNodeKey(node) === connector.nodeKey)?.name : undefined)
    : undefined;

  const credentialFields = connectorCredentialFields(form.platform);
  const guideSteps = connectorCredentialGuide(form.platform);
  const draftSecrets = Object.values(form.credentials).filter(value => value.trim() !== '');
  const busy = save.isPending || remove.isPending;

  const patchForm = (next: ConnectorFormState) => {
    setProblem('');
    setForm(next);
  };

  const selectPlatform = (platform: string) => {
    if (isEditing || platform === form.platform) return;
    setProblem('');
    setTestProblem('');
    setVisibleFields({});
    test.reset();
    save.reset();
    setForm(current => ({ ...current, platform, credentials: {} }));
  };

  const updateCredential = (key: string, value: string) => {
    setProblem('');
    setTestProblem('');
    test.reset();
    save.reset();
    setForm(current => ({ ...current, credentials: { ...current.credentials, [key]: value } }));
  };

  const trimCredentialOnBlur = (key: string) => {
    setForm(current => {
      const raw = current.credentials[key];
      if (raw === undefined) return current;
      const trimmed = raw.trim();
      if (trimmed === raw) return current;
      return { ...current, credentials: { ...current.credentials, [key]: trimmed } };
    });
  };

  const toggleFieldVisibility = (key: string) => {
    setVisibleFields(current => ({ ...current, [key]: !current[key] }));
  };

  const handleTest = () => {
    if (test.isPending || busy) return;
    setTestProblem('');
    const issue = validateCredentialsForAction(form, isEditing, '测试连接');
    if (issue !== '') {
      test.reset();
      setTestProblem(issue);
      return;
    }
    test.mutate(buildTestParams(form, connector?.id, effectiveNodeKey));
  };

  const adoptRejectedMember = (rejectedId: string) => {
    const trimmed = rejectedId.trim();
    if (!trimmed) return;
    setProblem('');
    setForm(current => {
      if (current.members.some(member => member.id.trim() === trimmed)) return current;
      const emptyIndex = current.members.findIndex(member => member.id.trim() === '' && member.displayName.trim() === '');
      if (emptyIndex >= 0) {
        return {
          ...current,
          members: current.members.map((member, index) => (
            index === emptyIndex ? { id: trimmed, displayName: trimmed } : member
          )),
        };
      }
      return {
        ...current,
        members: [...current.members, { id: trimmed, displayName: trimmed }],
      };
    });
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const issue = validateForm(form, isEditing);
    if (issue !== '') {
      setProblem(issue);
      return;
    }
    const params = buildSaveParams(form, botId, connector?.id, effectiveNodeKey);
    save.mutate(params, {
      onSuccess: ({ connector: saved }) => {
        // Clear any typed credential values and visibility states immediately upon save.
        setForm(current => ({ ...current, credentials: {} }));
        setVisibleFields({});
        onSaved?.(saved);
      },
    });
  };

  const handleConfirmDelete = () => {
    if (!connector || remove.isPending) return;
    remove.mutate({
      id: connector.id,
      ...(connector.nodeKey ? { nodeKey: connector.nodeKey } : {}),
    }, {
      onSuccess: () => {
        setDeleteDialogOpen(false);
        onDeleted?.(connector.id);
      },
    });
  };

  const rejectedId = isEditing ? connector.lastRejectedMemberId?.trim() : undefined;
  const rejectedAlreadyAdopted = Boolean(rejectedId && form.members.some(member => member.id.trim() === rejectedId));

  return (
    <div className={cn('flex flex-col gap-4', className)}>
      <ConnectorSecurityBanner />

      {isEditing && editingNodeName && (
        <div
          data-connector-editor-device=""
          className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface-container-low/70 px-3 py-2 text-xs text-muted-foreground"
        >
          <span className="flex items-center gap-1.5">
            <Server className="size-3.5 shrink-0" aria-hidden="true" />
            <span>目标设备</span>
          </span>
          <Badge variant="secondary" className="font-normal text-xs">
            {editingNodeName}
          </Badge>
        </div>
      )}

      {!isEditing && onlineNodes.length > 1 && (
        <section data-connector-target-node="" className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">目标设备</span>
            <span className="text-xs text-muted-foreground">凭据将保存在所选设备上</span>
          </div>
          <div role="radiogroup" aria-label="选择目标设备" className="flex flex-wrap gap-1.5">
            {onlineNodes.map(node => {
              const key = transportNodeKey(node);
              const selected = effectiveNodeKey === key;
              return (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  role="radio"
                  aria-checked={selected}
                  variant={selected ? 'default' : 'outline'}
                  disabled={busy}
                  onClick={() => {
                    setSelectedNodeKey(key);
                    setTestProblem('');
                    test.reset();
                  }}
                >
                  <Server className="size-3.5" aria-hidden="true" />
                  <span>{node.name}</span>
                  {node.isSelf && <span className="text-[11px] opacity-80">本机</span>}
                </Button>
              );
            })}
          </div>
        </section>
      )}

      <form
        aria-label={isEditing ? '编辑外部连接' : '添加外部连接'}
        onSubmit={handleSubmit}
        className="flex flex-col gap-5"
      >
        {/* Step 1: Platform selection */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">连接平台</span>
            {isEditing && <span className="text-xs text-muted-foreground">创建后不可更改平台</span>}
          </div>

          {isEditing ? (
            <div
              data-platform-selector=""
              data-platform-locked="true"
              className="flex items-center gap-3 rounded-lg border border-border/70 bg-surface-container-low/80 p-3"
            >
              <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-card">
                <PlatformIcon platform={form.platform} size="lg" variant="brand" />
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">{platformLabel(form.platform)}</span>
                <span className="text-xs text-muted-foreground">{platformSummary(form.platform)}</span>
              </div>
            </div>
          ) : (
            <div
              data-platform-selector=""
              role="radiogroup"
              aria-label="选择平台"
              className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-2"
            >
              {connectorPlatforms().map(platform => {
                const selected = form.platform === platform;
                return (
                  <button
                    key={platform}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-platform-option={platform}
                    onClick={() => selectPlatform(platform)}
                    className={cn(
                      'flex items-start gap-3 rounded-lg border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30',
                      selected
                        ? 'border-primary bg-surface-container-low'
                        : 'border-border/70 bg-card hover:border-border hover:bg-surface-container-low/50',
                    )}
                  >
                    <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-surface-container-low">
                      <PlatformIcon platform={platform} size="lg" variant="brand" />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">{platformLabel(platform)}</span>
                        {selected && <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />}
                      </span>
                      <span className="line-clamp-2 text-xs text-muted-foreground">{platformSummary(platform)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Step 2: Collapsible credential acquisition guide */}
        <Collapsible open={guideOpen} onOpenChange={setGuideOpen} className="rounded-lg border border-border/70 bg-surface-container-low/70">
          <CollapsibleTrigger
            type="button"
            data-credential-guide-trigger=""
            className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-container/60 focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
          >
            <span className="flex items-center gap-2">
              <HelpCircle className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>如何获取凭据</span>
            </span>
            <ChevronDown
              className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', guideOpen && 'rotate-180')}
              aria-hidden="true"
            />
          </CollapsibleTrigger>
          <CollapsibleContent data-credential-guide-content="">
            <ol className="flex flex-col gap-2 border-t border-border/50 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
              {guideSteps.map((step, index) => (
                <li key={step} className="flex items-start gap-2">
                  <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-secondary-container text-[10px] font-medium text-on-secondary-container">
                    {index + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
          </CollapsibleContent>
        </Collapsible>

        {/* Step 3: Credentials & connectivity probe */}
        <section className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">平台凭据</span>
            {isEditing && <span className="text-xs text-muted-foreground">留空保留原值</span>}
          </div>

          {credentialFields.length === 0 ? (
            <p className="text-xs text-muted-foreground">该平台无需填写额外凭据字段。</p>
          ) : (
            <div className="flex flex-col gap-3">
              {credentialFields.map(field => {
                const badge = connectorCredentialBadge(connector, field.key);
                const visible = visibleFields[field.key] === true;
                const value = form.credentials[field.key] ?? '';
                const inputType = field.secret ? (visible ? 'text' : 'password') : 'text';
                const placeholder = isEditing && badge.configured
                  ? '留空保留原值'
                  : field.required ? '必填' : '可选';

                return (
                  <div key={field.key} className="flex flex-col gap-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor={`connector-cred-${field.key}`} className="text-sm font-medium text-foreground">
                        {field.label}
                        {!isEditing && (
                          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                            {field.required ? '必填' : '可选'}
                          </span>
                        )}
                      </label>
                      {isEditing && (
                        <Badge
                          variant={badge.configured ? 'secondary' : 'outline'}
                          data-credential-badge={field.key}
                          className="font-mono text-[11px] font-normal"
                        >
                          {badge.text}
                        </Badge>
                      )}
                    </div>

                    <div className="relative">
                      <Input
                        id={`connector-cred-${field.key}`}
                        aria-label={field.label}
                        type={inputType}
                        autoComplete="off"
                        spellCheck={false}
                        value={value}
                        placeholder={placeholder}
                        disabled={busy}
                        className={cn(field.secret && 'pr-9')}
                        onChange={event => updateCredential(field.key, event.target.value)}
                        onBlur={() => trimCredentialOnBlur(field.key)}
                      />
                      {field.secret && (
                        <button
                          type="button"
                          aria-label={visible ? `隐藏 ${field.label}` : `显示 ${field.label}`}
                          aria-pressed={visible}
                          title={visible ? '隐藏' : '显示'}
                          disabled={busy}
                          onClick={() => toggleFieldVisibility(field.key)}
                          className="absolute inset-y-0 right-1.5 inline-flex items-center justify-center rounded px-1 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:pointer-events-none disabled:opacity-50"
                        >
                          {visible ? <EyeOff className="size-3.5" aria-hidden="true" /> : <Eye className="size-3.5" aria-hidden="true" />}
                        </button>
                      )}
                    </div>

                    {isEditing && badge.configured && (
                      <p className="text-xs text-muted-foreground">
                        留空保留原值；如需更换，输入新值后保存即可覆盖。{field.hint ? ` ${field.hint}` : ''}
                      </p>
                    )}
                    {(!isEditing || !badge.configured) && field.hint && (
                      <p className="text-xs text-muted-foreground">{field.hint}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Connectivity test button and live probe feedback */}
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={test.isPending || busy}
                onClick={handleTest}
              >
                {test.isPending ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <PlugZap className="size-3.5" aria-hidden="true" />
                )}
                {test.isPending ? '正在测试…' : '测试连接'}
              </Button>
              <span className="text-xs text-muted-foreground">
                仅做只读连通检测，不会写入本机配置。
              </span>
            </div>

            {testProblem !== '' && (
              <div
                role="alert"
                data-test-status="error"
                className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{testProblem}</span>
              </div>
            )}

            {test.isSuccess && test.data.ok && (
              <div
                role="status"
                data-test-status="success"
                className="flex items-start gap-2 rounded-md border border-success/35 bg-success/10 px-3 py-2 text-xs text-success"
              >
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  连接测试成功
                  {test.data.account ? ` · ${test.data.account}` : ''}
                  {test.data.message ? `（${scrubClientSecrets(test.data.message, draftSecrets)}）` : ''}
                </span>
              </div>
            )}

            {test.isSuccess && !test.data.ok && (
              <div
                role="alert"
                data-test-status="error"
                className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  连接测试失败：{scrubClientSecrets(test.data.message ?? '', draftSecrets) || '请检查凭据配置与网络连接后重试。'}
                </span>
              </div>
            )}

            {test.isError && (
              <div
                role="alert"
                data-test-status="error"
                className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  连接测试失败：{connectorErrorMessage(test.error, '请检查凭据配置与网络连接后重试。', draftSecrets)}
                </span>
              </div>
            )}
          </div>
        </section>

        {/* Step 4: Member allowlist & one-click adoption for lastRejectedMemberId */}
        <fieldset className="flex flex-col gap-2.5 border-t border-border/60 pt-4">
          <legend className="text-sm font-medium text-foreground">成员白名单（可选）</legend>
          <p className="text-xs text-muted-foreground">留空时不限制发信人；填写后仅名单内的成员可以唤醒此机器人。</p>

          {rejectedId && (
            <div
              data-rejected-member-card=""
              className={cn(
                'flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3 py-2.5 text-xs',
                rejectedAlreadyAdopted
                  ? 'border-success/35 bg-success/8'
                  : 'border-warning/40 bg-warning/10',
              )}
            >
              <div className="flex min-w-0 items-start gap-2">
                {rejectedAlreadyAdopted ? (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
                )}
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium text-foreground">
                    {rejectedAlreadyAdopted ? '已采纳最近被拒成员' : '最近有未授权成员尝试发消息'}
                  </span>
                  <span className="text-muted-foreground">
                    成员标识：
                    <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
                      {rejectedId}
                    </code>
                    {rejectedAlreadyAdopted && '（点击「保存」后生效）'}
                  </span>
                </div>
              </div>
              {!rejectedAlreadyAdopted && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => adoptRejectedMember(rejectedId)}
                >
                  <UserPlus className="size-3.5" aria-hidden="true" />
                  一键加入白名单
                </Button>
              )}
            </div>
          )}

          {form.members.map((member, index) => (
            <div key={index} className="flex items-center gap-2">
              <Input
                aria-label={`成员 ${index + 1} 的 ID`}
                placeholder="平台用户 ID"
                className="max-w-56"
                disabled={busy}
                value={member.id}
                onChange={event => patchForm({
                  ...form,
                  members: form.members.map((item, at) => (at === index ? { ...item, id: event.target.value } : item)),
                })}
              />
              <Input
                aria-label={`成员 ${index + 1} 的显示名`}
                placeholder="显示名"
                disabled={busy}
                value={member.displayName}
                onChange={event => patchForm({
                  ...form,
                  members: form.members.map((item, at) => (at === index ? { ...item, displayName: event.target.value } : item)),
                })}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={busy}
                aria-label={`删除成员 ${index + 1}`}
                onClick={() => patchForm({
                  ...form,
                  members: form.members.filter((_item, at) => at !== index),
                })}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          ))}

          <div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => patchForm({ ...form, members: [...form.members, { id: '', displayName: '' }] })}
            >
              添加成员
            </Button>
          </div>
        </fieldset>

        {/* Step 5: Enable switch */}
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-surface-container-low/70 px-3.5 py-2.5">
          <label htmlFor={enableSwitchId} className="flex cursor-pointer flex-col gap-0.5">
            <span className="text-sm font-medium text-foreground">启用这个连接</span>
            <span className="text-xs text-muted-foreground">开启后保存将立即启动平台连接。</span>
          </label>
          <Switch
            id={enableSwitchId}
            aria-label="启用这个连接"
            checked={form.enabled}
            disabled={busy}
            onCheckedChange={checked => patchForm({ ...form, enabled: checked })}
          />
        </div>

        {/* Save / cancel actions */}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}>
            {save.isPending ? '正在保存…' : '保存'}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          {problem !== '' && <p role="alert" className="text-xs text-destructive">{problem}</p>}
          {save.isError && (
            <p role="alert" className="text-xs text-destructive">
              保存失败。{connectorErrorMessage(save.error, '请检查配置后重试。', draftSecrets)}
            </p>
          )}
        </div>
      </form>

      {/* Edit-mode danger zone with secondary confirmation AlertDialog */}
      {isEditing && connector && (
        <section
          data-danger-zone=""
          className="mt-1 flex flex-col gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm font-medium text-destructive">删除连接</span>
              <span className="text-xs text-muted-foreground">
                删除后该平台的消息不再进入工坊，已保存在本机的凭据会一并清除。
              </span>
            </div>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              删除连接
            </Button>
          </div>
          {remove.isError && (
            <p role="alert" className="text-xs text-destructive">
              删除失败。{connectorErrorMessage(remove.error, '请稍后重试。')}
            </p>
          )}

          <AlertDialog
            open={deleteDialogOpen}
            onOpenChange={(open, event) => {
              if (!open && event.reason === 'escape-key') return;
              if (!remove.isPending) setDeleteDialogOpen(open);
            }}
          >
            <AlertDialogContent size="sm" className={DIALOG_CONFIRM_CLASS}>
              <AlertDialogHeader>
                <AlertDialogTitle>删除 {platformLabel(connector.platform)} 连接？</AlertDialogTitle>
                <AlertDialogDescription>
                  删除后该平台的消息不再进入工坊，已保存在本机的凭据会一并清除，且无法恢复。
                </AlertDialogDescription>
              </AlertDialogHeader>
              {remove.isError && (
                <p role="alert" className="text-xs text-destructive">
                  删除失败。{connectorErrorMessage(remove.error, '请稍后重试。')}
                </p>
              )}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={remove.isPending}>取消</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={remove.isPending}
                  onClick={handleConfirmDelete}
                >
                  {remove.isPending ? '正在删除…' : '确认删除'}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </section>
      )}
    </div>
  );
}

export interface BotConnectorEditorPageProps {
  botId: string;
  /** Existing connector when editing; omit when adding a new connector. */
  connector?: ConnectorRecord;
  /** Optional initial platform when adding a new connector (e.g. from quick-add cards). */
  initialPlatform?: string;
  /** Return to the Level 3 connectors list page. */
  onBack: () => void;
  /** Called after saving succeeds; defaults to returning via `onBack`. */
  onSaved?: (connector: ConnectorRecord) => void;
  /** Called after deleting succeeds in edit mode; defaults to returning via `onBack`. */
  onDeleted?: (connectorId: string) => void;
  className?: string;
}

/**
 * Level 4 wizard page for adding or editing an external connector under a Bot.
 */
export function BotConnectorEditorPage({
  botId,
  connector,
  initialPlatform,
  onBack,
  onSaved,
  onDeleted,
  className,
}: BotConnectorEditorPageProps) {
  const title = connector ? `编辑 ${platformLabel(connector.platform)} 连接` : '添加外部连接';

  return (
    <Page data-page="bot-connector-editor" className={className}>
      <PageHeader>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="返回" onClick={onBack}>
          <ArrowLeft className="size-4" aria-hidden="true" />
        </Button>
        <PageTitle>{title}</PageTitle>
      </PageHeader>
      <PageContent>
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <ConnectorEditorForm
            botId={botId}
            connector={connector}
            initialPlatform={initialPlatform}
            onCancel={onBack}
            onSaved={saved => {
              if (onSaved) onSaved(saved);
              else onBack();
            }}
            onDeleted={deletedId => {
              if (onDeleted) onDeleted(deletedId);
              else onBack();
            }}
          />
        </div>
      </PageContent>
    </Page>
  );
}
