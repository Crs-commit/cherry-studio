import { application } from '@application'
import { FallbackSystemPromptTracker } from '@cherrystudio/agent-runtime/stdio'
import type { IssueSessionMcpGatewayInput, SessionMcpGatewayLease } from '@main/ai/mcp/gateway/types'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import { BaseService } from '@main/core/lifecycle'
import { type LocalAgentConfiguration, resolveLocalAgentBrowserControl } from '@shared/ai/localAgent'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { expandCustomLocalSkillPrompt } from './localAgentSkillMount'

export function isSessionMcpGatewayAvailable(): boolean {
  const apiGateway = application.getExisting('ApiGatewayService')
  return Boolean(
    apiGateway &&
    typeof apiGateway.issueSessionMcpGateway === 'function' &&
    (!(apiGateway instanceof BaseService) || apiGateway.isReady)
  )
}

export function isHostBrowserControlAllowed(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>
): boolean {
  if (resolveLocalAgentBrowserControl(config) === 'disabled') return false
  return Boolean(application.getExisting('PreferenceService')?.get('app.browser.agent_control.enabled'))
}

export function isHostBrowserControlReadOnly(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>,
  permissionMode: AgentPermissionMode | undefined
): boolean {
  return resolveLocalAgentBrowserControl(config) === 'readonly' || permissionMode === 'plan'
}

/**
 * Shared capability host owned by each local protocol connection (Claude Code, Codex, ACP, Cursor).
 * Acquires at most one single-entry `cherry_studio` Session MCP Gateway lease from `ApiGatewayService`,
 * handles skill prompt expansion consistently across `send` and `steer`, and tracks fallback prompts.
 */
export class LocalSessionCapabilityHost {
  private activeLease?: SessionMcpGatewayLease
  private attachedSkills?: readonly AttachedLocalSkillDescriptor[]
  private useSkillBridge = false
  readonly fallbackPrompt = new FallbackSystemPromptTracker()

  get lease(): SessionMcpGatewayLease | undefined {
    return this.activeLease
  }

  get hasGateway(): boolean {
    return this.activeLease !== undefined
  }

  get hasSkillBridge(): boolean {
    return this.useSkillBridge
  }

  configureSkills(skills: readonly AttachedLocalSkillDescriptor[] | undefined, useSkillBridge: boolean): void {
    this.attachedSkills = skills
    this.useSkillBridge = useSkillBridge
  }

  refreshSkills(skills: readonly AttachedLocalSkillDescriptor[]): void {
    this.attachedSkills = skills
  }

  async acquireGateway(input: IssueSessionMcpGatewayInput): Promise<SessionMcpGatewayLease | undefined> {
    if (!isSessionMcpGatewayAvailable()) return undefined
    const apiGateway = application.getExisting('ApiGatewayService')!
    const lease = await apiGateway.issueSessionMcpGateway({
      ...input,
      getAttachedSkills: input.getAttachedSkills ?? (() => this.attachedSkills ?? [])
    })
    if (input.signal.aborted) {
      await lease?.dispose()
      input.signal.throwIfAborted()
    }
    this.activeLease = lease
    return lease
  }

  canHotReloadTools(): boolean {
    return Boolean(this.activeLease?.hasActiveSseSubscriber())
  }

  async notifyToolsChanged(): Promise<void> {
    await this.activeLease?.notifyToolsChanged()
  }

  expandPrompt(message: AgentSessionMessageEntity): Promise<AgentSessionMessageEntity> {
    return expandCustomLocalSkillPrompt(message, this.attachedSkills, this.useSkillBridge)
  }

  async dispose(): Promise<void> {
    const lease = this.activeLease
    this.activeLease = undefined
    this.fallbackPrompt.clear()
    await lease?.dispose()
  }
}
