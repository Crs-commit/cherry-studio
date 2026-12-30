import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { agentDataDirectoryPath } from '@main/ai/agents/agentDataDirectory'
import { skillService } from '@main/ai/skills/SkillService'
import type { AgentEntity } from '@shared/data/api/schemas/agents'

import { computeLocalAgentSignaturesAsync } from '../../agentSession/localContext'
import { LocalConnection } from '../LocalConnection'
import type { AgentRuntimeUserInput } from '../types'

class TestLocalConnection extends LocalConnection {
  async send(_input: AgentRuntimeUserInput): Promise<void> {}
  protected async stop(): Promise<void> {}
  setTestSignatures(signatures: Awaited<ReturnType<typeof computeLocalAgentSignaturesAsync>>) {
    this.setProfileSignatures(signatures)
  }
  getTestCapabilityHost() {
    return this.capabilityHost
  }
}

describe('local profile split signatures and D2 hot-reload', () => {
  let agentsRoot: string

  beforeEach(async () => {
    agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-local-sig-'))
    MockApplicationUtils.resetServices()
    vi.spyOn(application, 'getPath').mockImplementation((key: string) =>
      key === 'feature.agents.data' ? agentsRoot : path.join(agentsRoot, key)
    )
    vi.spyOn(mcpServerService, 'findByIdOrName').mockReturnValue(undefined)
    vi.spyOn(skillService, 'listSync').mockReturnValue([])
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await fs.rm(agentsRoot, { recursive: true, force: true })
  })

  const makeAgent = (overrides: Partial<AgentEntity> = {}): AgentEntity =>
    ({
      id: 'agent-local-1',
      name: 'Local Agent',
      type: 'local',
      instructions: 'Be helpful',
      mcps: [],
      knowledgeBaseIds: [],
      disabledTools: [],
      configuration: { local_profile: true, env_vars: { FOO: '1' } },
      ...overrides
    }) as AgentEntity

  it('excludes memory/FACT.md and disabledTools from both signatures while tracking persona and env changes', async () => {
    const agent = makeAgent()
    const agentDir = agentDataDirectoryPath(agentsRoot, agent.id)
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'SOUL.md'), 'initial soul')
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'fact v1')

    const base = await computeLocalAgentSignaturesAsync(agent)

    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'fact v2 with much more text')
    const afterFact = await computeLocalAgentSignaturesAsync(agent)
    expect(afterFact.launchProfileSignature).toBe(base.launchProfileSignature)
    expect(afterFact.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    const afterDisabled = await computeLocalAgentSignaturesAsync(
      makeAgent({ disabledTools: ['mcp__workspace__memory'] })
    )
    expect(afterDisabled.launchProfileSignature).toBe(base.launchProfileSignature)
    expect(afterDisabled.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    const afterEnv = await computeLocalAgentSignaturesAsync(
      makeAgent({ configuration: { local_profile: true, env_vars: { FOO: '2' } } })
    )
    expect(afterEnv.launchProfileSignature).not.toBe(base.launchProfileSignature)
    expect(afterEnv.gatewayCapabilitySignature).toBe(base.gatewayCapabilitySignature)

    await fs.writeFile(path.join(agentDir, 'SOUL.md'), 'updated soul content')
    const afterSoul = await computeLocalAgentSignaturesAsync(agent)
    expect(afterSoul.launchProfileSignature).not.toBe(base.launchProfileSignature)

    const afterKb = await computeLocalAgentSignaturesAsync(makeAgent({ knowledgeBaseIds: ['kb-1'] }))
    expect(afterKb.launchProfileSignature).toBe(afterSoul.launchProfileSignature)
    expect(afterKb.gatewayCapabilitySignature).not.toBe(base.gatewayCapabilitySignature)
  })

  it('does not spuriously rebuild a Base agent with active browser control gateway', async () => {
    const baseAgent = makeAgent({
      id: 'base-local',
      configuration: { local_profile: false }
    })
    vi.spyOn(agentService, 'getAgent').mockReturnValue(baseAgent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'inherit',
      env: {},
      args: [],
      encryptedEnv: null
    })
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    const connection = new TestLocalConnection(
      'session-1',
      baseAgent.id,
      { enabled: true, providerId: 'local-backend', browserControl: 'inherit', env: {}, args: [] },
      target
    )
    const initial = await computeLocalAgentSignaturesAsync(baseAgent)
    expect(initial.skillSignature).toBeTruthy()
    connection.setTestSignatures(initial)

    // Simulate active browser control lease on Base agent.
    vi.spyOn(connection.getTestCapabilityHost(), 'hasGateway', 'get').mockReturnValue(true)

    expect(await connection.reconcile({ headless: false })).toBe('current')
  })

  it('hot-reloads gateway capability changes only when an active SSE subscriber exists, else rebuilds', async () => {
    let currentAgent = makeAgent({ knowledgeBaseIds: [] })
    vi.spyOn(agentService, 'getAgent').mockImplementation(() => currentAgent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      encryptedEnv: null
    } as ReturnType<typeof agentProviderService.getBinding>)
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    const connection = new TestLocalConnection(
      'session-2',
      currentAgent.id,
      { enabled: true, providerId: 'local-backend', browserControl: 'disabled', env: {}, args: [] },
      target
    )
    connection.setTestSignatures(await computeLocalAgentSignaturesAsync(currentAgent))

    const host = connection.getTestCapabilityHost()
    vi.spyOn(host, 'hasGateway', 'get').mockReturnValue(true)
    const notifySpy = vi.spyOn(host, 'notifyToolsChanged').mockResolvedValue(undefined)
    const sseSpy = vi.spyOn(host, 'canHotReloadTools').mockReturnValue(true)

    currentAgent = makeAgent({ knowledgeBaseIds: ['kb-new'] })
    expect(await connection.reconcile({ headless: false })).toBe('current')
    expect(notifySpy).toHaveBeenCalledTimes(1)

    // Without active SSE subscriber, fall back conservatively to rebuild.
    sseSpy.mockReturnValue(false)
    currentAgent = makeAgent({ knowledgeBaseIds: ['kb-new', 'kb-2'] })
    expect(await connection.reconcile({ headless: false })).toBe('rebuild')
    expect(notifySpy).toHaveBeenCalledTimes(1)
  })

  it('refreshes attached skills on skillSignature change with active SSE and ignores ephemeral turn KB selections', async () => {
    let currentAgent = makeAgent({ knowledgeBaseIds: ['kb-1'] })
    vi.spyOn(agentService, 'getAgent').mockImplementation(() => currentAgent)
    const target = {
      kind: 'new' as const,
      providerId: 'local-backend',
      model: { kind: 'native-default' as const },
      sessionModelOverride: false,
      env: {},
      encryptedEnv: null
    }
    vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      encryptedEnv: null
    } as ReturnType<typeof agentProviderService.getBinding>)
    vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    const connection = new TestLocalConnection(
      'session-3',
      currentAgent.id,
      { enabled: true, providerId: 'local-backend', browserControl: 'disabled', env: {}, args: [] },
      target
    )
    connection.setTestSignatures(await computeLocalAgentSignaturesAsync(currentAgent))

    // Ephemeral turn-level KB IDs passed to reconcile must not trigger hot-reload or rebuild (F14).
    const host = connection.getTestCapabilityHost()
    vi.spyOn(host, 'hasGateway', 'get').mockReturnValue(true)
    const skillBridgeSpy = vi.spyOn(host, 'hasSkillBridge', 'get').mockReturnValue(false)
    const notifySpy = vi.spyOn(host, 'notifyToolsChanged').mockResolvedValue(undefined)
    vi.spyOn(host, 'canHotReloadTools').mockReturnValue(true)
    const refreshSpy = vi.spyOn(host, 'refreshSkills')

    expect(await connection.reconcile({ headless: false, knowledgeBaseIds: ['ephemeral-kb'] })).toBe('current')
    expect(notifySpy).not.toHaveBeenCalled()

    // 0 -> >=1 skill change without a mounted SkillsProvider must rebuild instead of dropping the skill.
    vi.spyOn(skillService, 'listSync').mockReturnValue([
      { id: 'skill-1', name: 'Demo', folderName: 'demo', isEnabled: true }
    ] as ReturnType<typeof skillService.listSync>)
    vi.spyOn(skillService, 'list').mockResolvedValue([
      { id: 'skill-1', name: 'Demo', folderName: 'demo', description: '', isEnabled: true }
    ] as Awaited<ReturnType<typeof skillService.list>>)
    vi.spyOn(skillService, 'getInstalledSkillDirectory').mockReturnValue('/tmp/skills/demo')
    currentAgent = makeAgent({ knowledgeBaseIds: ['kb-1'] })
    expect(await connection.reconcile({ headless: false })).toBe('rebuild')
    expect(notifySpy).not.toHaveBeenCalled()

    // When SkillsProvider is already mounted with active SSE, refresh attachedSkills before pushing list_changed.
    skillBridgeSpy.mockReturnValue(true)
    expect(await connection.reconcile({ headless: false })).toBe('current')
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(notifySpy).toHaveBeenCalledTimes(1)
  })

  it('produces identical launchProfileSignature regardless of persona fs.stat completion order', async () => {
    const agent = makeAgent()
    const statSpy = vi.spyOn(fs, 'stat')

    // Run 1: SOUL.md resolves before USER.md.
    statSpy.mockImplementation(async (target) => {
      const name = path.basename(String(target))
      if (name === 'USER.md') await new Promise((resolve) => setTimeout(resolve, 15))
      return { isFile: () => true, size: name === 'SOUL.md' ? 10 : 20, mtimeMs: 1000 } as Awaited<
        ReturnType<typeof fs.stat>
      >
    })
    const soulFirst = await computeLocalAgentSignaturesAsync(agent)

    // Run 2: USER.md resolves before SOUL.md.
    statSpy.mockImplementation(async (target) => {
      const name = path.basename(String(target))
      if (name === 'SOUL.md') await new Promise((resolve) => setTimeout(resolve, 15))
      return { isFile: () => true, size: name === 'SOUL.md' ? 10 : 20, mtimeMs: 1000 } as Awaited<
        ReturnType<typeof fs.stat>
      >
    })
    const userFirst = await computeLocalAgentSignaturesAsync(agent)

    expect(userFirst.launchProfileSignature).toBe(soulFirst.launchProfileSignature)
  })
})
