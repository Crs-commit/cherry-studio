import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { describe, expect, it } from 'vitest'

import { FallbackSystemPromptTracker } from '@cherrystudio/agent-runtime/stdio'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { projectBuiltinToolCall } from '@main/utils/builtinToolAdapter'
import { unwrapCherryGatewayToolName } from '@shared/ai/tools/cherryToolIdentity'

import { isCherryGatewayWireTool, normalizeGatewayWireToolName } from '../acpPermissionPolicy'

describe('AcpConnection custom profile contracts', () => {
  const dbh = setupTestDatabase()

  it('enforces strict P0-1 gateway wire-prefix matching and rejects bare/foreign tool names', () => {
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__cherry_studio__knowledge__kb_search', kind: 'other' },
        'cherry_studio',
        undefined
      )
    ).toBe(true)
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__cherry_studio_deadbeef__automation__js', kind: 'other' },
        'cherry_studio_deadbeef',
        undefined
      )
    ).toBe(true)
    expect(isCherryGatewayWireTool({ title: 'files_delete', kind: 'other' }, 'cherry_studio', undefined)).toBe(false)
    expect(isCherryGatewayWireTool({ title: 'workspace:exec', kind: 'other' }, 'cherry_studio', undefined)).toBe(false)
    expect(isCherryGatewayWireTool({ title: 'web_search_query', kind: 'other' }, 'cherry_studio', undefined)).toBe(
      false
    )
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__other_server__knowledge__kb_search', kind: 'other' },
        'cherry_studio',
        undefined
      )
    ).toBe(false)
    expect(
      isCherryGatewayWireTool(
        { title: 'mcp__cherry_studio_deadbeef__automation__js', kind: 'other' },
        'cherry_studio_12345678',
        undefined
      )
    ).toBe(false)
  })

  it('normalizes unique-session-mcp and colon wire server names before builtin tool unwrapping', () => {
    const normalized = normalizeGatewayWireToolName(
      'mcp__cherry_studio_deadbeef__automation__js',
      'cherry_studio_deadbeef'
    )
    expect(normalized).toBe('mcp__cherry_studio__automation__js')
    expect(unwrapCherryGatewayToolName(normalized!)).toBe('mcp__automation__js')
    expect(projectBuiltinToolCall(normalized!, { code: 'return 1' })).toBeDefined()

    expect(normalizeGatewayWireToolName('cherry_studio:redaction__redaction_status', 'cherry_studio')).toBe(
      'mcp__cherry_studio__redaction__redaction_status'
    )
  })

  it('persists fallback system prompt hash in agent_session_context.runtimeMeta and skips duplicate injection on resume', () => {
    const workspaceId = randomUUID()
    const agentId = randomUUID()
    const sessionId = randomUUID()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', type: 'user', path: '/tmp/acp-custom-ws', orderKey: 'a0' })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'local-acp', presetId: 'opencode', args: [], env: {} }).run()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, name: 'Custom ACP', type: 'local', instructions: 'Be concise', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: sessionId,
        agentId,
        workspaceId,
        name: 'Fallback Prompt',
        orderKey: 'a0'
      })
      .run()
    const context = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'local',
      localProviderId: 'local-acp',
      nativeThreadId: 'thread-1',
      status: 'active'
    })

    const controller = new FallbackSystemPromptTracker()
    const first = controller.plan({
      systemPrompt: 'Follow repository guidelines.',
      isResume: false,
      previousHash: undefined
    })
    expect(first?.block).toContain('<agent_instructions>')
    const committedHash = controller.consumeCommitHash()
    expect(committedHash).toBeTruthy()
    agentSessionContextService.setInjectedPromptHash(context.id, committedHash!)

    const persisted = agentSessionContextService.context(context.id)
    expect(persisted?.runtimeMeta?.injectedPromptHash).toBe(committedHash)

    // Resume with the same prompt skips re-injecting the block.
    const second = controller.plan({
      systemPrompt: 'Follow repository guidelines.',
      isResume: true,
      previousHash: persisted?.runtimeMeta?.injectedPromptHash
    })
    expect(second?.block).toBeUndefined()

    // Resume with changed prompt emits a refreshed block and new hash.
    const third = controller.plan({
      systemPrompt: 'Updated instructions.',
      isResume: true,
      previousHash: persisted?.runtimeMeta?.injectedPromptHash
    })
    expect(third?.block).toContain('Updated instructions.')
    expect(third?.nextHash).not.toBe(committedHash)
    expect(dbh.db.select().from(agentSessionContextTable).all()).toHaveLength(1)
  })
})
