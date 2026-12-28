import { describe, expect, it } from 'vitest';
import { ticketSessionTitle } from '@wrenyard/protocol/common';
import { ROLE_LABELS, actorRoleLabel, normalizeRoleText, sessionRoleLabel } from '../src/renderer/lib/role-labels';

describe('role-labels', () => {
  it('maps session kinds to unified Chinese role names', () => {
    expect(ROLE_LABELS).toEqual({ worker: '执行员', reviewer: '评审员', planner: '规划员' });
    expect(sessionRoleLabel('router-worker')).toBe('执行员');
    expect(sessionRoleLabel('worker')).toBe('执行员');
    expect(sessionRoleLabel('reviewer')).toBe('评审员');
    expect(sessionRoleLabel('planner')).toBe('规划员');
    expect(sessionRoleLabel('manual')).toBe('你');
    expect(sessionRoleLabel('story-bot')).toBe('Story Bot');
  });

  it('formats actor identifiers while preserving unrelated actors', () => {
    expect(actorRoleLabel('worker')).toBe('执行员');
    expect(actorRoleLabel('Worker')).toBe('执行员');
    expect(actorRoleLabel('worker:abc')).toBe('执行员');
    expect(actorRoleLabel('reviewer')).toBe('评审员');
    expect(actorRoleLabel('Reviewer')).toBe('评审员');
    expect(actorRoleLabel('reviewer:code')).toBe('评审员');
    expect(actorRoleLabel('planner')).toBe('规划员');
    expect(actorRoleLabel('planner:DEMO-1')).toBe('规划员');
    expect(actorRoleLabel('owner')).toBe('owner');
    expect(actorRoleLabel('#demo')).toBe('#demo');
  });

  it('normalizes legacy English role copy without corrupting device names', () => {
    expect(normalizeRoleText('Worker')).toBe('执行员');
    expect(normalizeRoleText('Worker 返工')).toBe('执行员返工');
    expect(normalizeRoleText('Worker 正在执行')).toBe('执行员正在执行');
    expect(normalizeRoleText('Reviewer 正在复核')).toBe('评审员正在复核');
    expect(normalizeRoleText('已让 Worker 继续处理，要求见会话记录。')).toBe('已让执行员继续处理，要求见会话记录。');
    expect(normalizeRoleText('规划员正在拆解任务')).toBe('规划员正在拆解任务');
    expect(normalizeRoleText('Worker-A 离线')).toBe('Worker-A 离线');
  });

  it('returns Chinese titles from ticketSessionTitle for worker sessions', () => {
    expect(ticketSessionTitle({ kind: 'router-worker', sessionId: 'router-1-1' })).toBe('执行员');
    expect(ticketSessionTitle({ kind: 'router-worker', sessionId: 'router-1-1-r1' })).toBe('执行员返工');
    expect(ticketSessionTitle({ kind: 'worker', sessionId: 'w1' })).toBe('执行员');
    expect(ticketSessionTitle({ kind: 'planner', sessionId: 'p1' })).toBe('规划员');
  });
});
