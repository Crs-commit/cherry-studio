import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { approveLocalLeasedMcpTool } from '@main/ai/toolApproval/mcpApproval'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { resolveLocalBuiltinDomainScope } from '../providers/BuiltinDomainProvider'

function makeAgent(overrides: Partial<AgentEntity> = {}): AgentEntity {
  return {
    id: 'agent-1',
    name: 'Test Agent',
    type: 'local',
    instructions: '',
    description: '',
    modelName: null,
    mcps: [],
    knowledgeBaseIds: [],
    disabledTools: [],
    configuration: {},
    createdAt: '',
    updatedAt: '',
    ...overrides
  } as AgentEntity
}

const emptyNotification = {
  sourceChannel: null,
  channels: [],
  allowAnyOwnedChannel: false
}

describe('Session MCP Gateway D1 policy and real approval gate', () => {
  beforeEach(() => {
    MockApplicationUtils.resetServices()
    MockApplicationUtils.setService('PreferenceService', {
      get: () => true
    })
  })

  it('gives blank Base Local Singletons 0 default domains and only adds knowledge when KBs exist', () => {
    const base = makeAgent({ configuration: {} })
    expect(resolveLocalBuiltinDomainScope(base, [], false, emptyNotification).size).toBe(0)

    const withKb = resolveLocalBuiltinDomainScope(base, ['kb-1'], false, emptyNotification)
    expect([...withKb.keys()]).toEqual([CHERRY_MCP_SERVER.KNOWLEDGE])
  })

  it('gives Custom Local Profiles only restrained non-overlapping Cherry domains by default', () => {
    const custom = makeAgent({ configuration: { local_profile: true } })
    const scope = resolveLocalBuiltinDomainScope(custom, [], false, emptyNotification)

    expect(scope.has(CHERRY_MCP_SERVER.FILES)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.EXTENSIONS)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.WEB_SEARCH)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.IMAGE_GENERATION)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(false)
    expect(scope.has(CHERRY_MCP_SERVER.WORKSPACE)).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.SCHEDULES)).toBe(true)
    expect(scope.has(CHERRY_MCP_SERVER.GEN_UI)).toBe(true)

    const headlessScope = resolveLocalBuiltinDomainScope(custom, ['kb-1'], true, emptyNotification)
    expect(headlessScope.has(CHERRY_MCP_SERVER.GEN_UI)).toBe(false)
    expect(headlessScope.has(CHERRY_MCP_SERVER.KNOWLEDGE)).toBe(true)
  })

  it('allows skills target in Plan and headless turns while honoring live disabledTools', async () => {
    const controller = new AbortController()
    const emit = vi.fn()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'read_skill', { name: 'demo' }, controller.signal, {
        headless: false,
        mode: () => 'plan',
        interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        disabled: () => [],
        emit
      })
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'list_skills', {}, controller.signal, {
        headless: true,
        mode: () => 'default',
        interaction: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
        disabled: () => [],
        emit
      })
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'read_skill_file', { name: 'demo' }, controller.signal, {
        headless: true,
        mode: () => 'plan',
        interaction: () => ({ currentTurn: 'headless', userResponse: 'unavailable', readonlyEventTurn: true }),
        disabled: () => [],
        emit
      })
    ).resolves.toBeUndefined()

    await expect(
      approveLocalLeasedMcpTool('s1', { kind: 'skills' }, 'read_skill', { name: 'demo' }, controller.signal, {
        headless: false,
        mode: () => 'default',
        interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
        disabled: () => ['mcp__skills__read_skill'],
        emit
      })
    ).rejects.toThrow(/disabled/i)

    expect(emit).not.toHaveBeenCalled()
  })

  it('blocks automation and redaction targets on non-interactive turns', async () => {
    const controller = new AbortController()
    const emit = vi.fn()

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        { kind: 'builtin', serverId: CHERRY_MCP_SERVER.AUTOMATION },
        'js',
        { code: '1' },
        controller.signal,
        {
          headless: true,
          mode: () => 'bypassPermissions',
          interaction: () => ({ currentTurn: 'headless', userResponse: 'unavailable' }),
          disabled: () => [],
          emit
        }
      )
    ).rejects.toThrow(/active interactive turn/i)

    await expect(
      approveLocalLeasedMcpTool(
        's1',
        { kind: 'builtin', serverId: CHERRY_MCP_SERVER.APP },
        'redact_text',
        {},
        controller.signal,
        {
          headless: false,
          mode: () => 'bypassPermissions',
          interaction: () => ({ currentTurn: 'none', userResponse: 'unavailable' }),
          disabled: () => [],
          emit
        }
      )
    ).rejects.toThrow(/active interactive turn/i)
  })
})
