import { pathToFileURL } from 'node:url'

import type { CallToolResult, Tool } from '@modelcontextprotocol/server'

import { application } from '@application'
import type { McpTool } from '@cherrystudio/protocol/domain/mcp'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { stripCatalogFields } from '@main/ai/mcp/createMcpBridgeServer'
import { bindHostedMount, type HostedMount } from '@main/ai/mcp/hostedMount'
import { mcpLegacyResult } from '@main/ai/mcp/toolResult'
import { isLocalExternalMcpToolVisible } from '@main/ai/toolApproval/mcpApproval'
import { stripIncompatibleSchemaPatterns } from '@main/ai/utils/toolSchema'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import { isBrowserMcpServer, isHostedMcpServer } from '@shared/utils/mcp'

import { buildExternalGatewayWirePrefix } from '../toolNameMapper'
import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'

const logger = loggerService.withContext('ExternalMcpProvider')

interface BoundExternalServer {
  readonly server: McpServerEntity
  readonly wirePrefix: string
  readonly mount?: HostedMount
}

export interface ExternalMcpProviderInput {
  readonly sessionId: string
  readonly agentId: string
}

function toSdkTool(tool: McpTool): Tool {
  const sdkTool = stripCatalogFields(tool) as Tool
  delete sdkTool.outputSchema
  if (sdkTool.inputSchema && typeof sdkTool.inputSchema === 'object') {
    sdkTool.inputSchema = stripIncompatibleSchemaPatterns(sdkTool.inputSchema)
  }
  return sdkTool
}

/**
 * Dynamically aggregates user-attached external `agent.mcps` inside the single `cherry_studio`
 * gateway, respecting live `disabledTools`, headless read-only filtering, and hosted mounts.
 */
export class ExternalMcpProvider implements SessionMcpCapabilityProvider {
  readonly id = 'external-mcps'

  constructor(private readonly input: ExternalMcpProviderInput) {}

  private resolveBoundServers(options?: { readonly bindHosted?: boolean }): BoundExternalServer[] {
    const agent = agentService.getAgent(this.input.agentId)
    if (!agent?.mcps?.length) return []

    const bindHosted = options?.bindHosted !== false
    const result: BoundExternalServer[] = []
    const seenIds = new Set<string>()
    for (const mcpId of agent.mcps) {
      const server = mcpServerService.findByIdOrName(mcpId)
      if (!server || !server.isActive || isBrowserMcpServer(server)) continue
      if (seenIds.has(server.id)) continue
      seenIds.add(server.id)

      let mount: HostedMount | undefined
      if (isHostedMcpServer(server) && bindHosted) {
        mount = bindHostedMount(server, this.input.sessionId, this.input.agentId)
        if (!mount) {
          logger.debug('Skipping hosted MCP server without active mount', {
            agentId: this.input.agentId,
            serverId: server.id
          })
          continue
        }
      }
      result.push({ server, wirePrefix: buildExternalGatewayWirePrefix(server.name), mount })
    }
    return result
  }

  hasPotentialTools(): boolean {
    return this.resolveBoundServers().length > 0
  }

  async listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]> {
    const catalog = application.getExisting('McpCatalogService')
    if (!catalog) return []

    const bound = this.resolveBoundServers()
    const descriptors: GatewayToolDescriptor[] = []
    for (const entry of bound) {
      const allowed = entry.mount?.live()
      if (entry.mount && !allowed) continue
      const tools = catalog.listTools(entry.server.id, { includeDisabled: false, audience: 'model' })
      for (const tool of tools) {
        if (allowed && !allowed(tool.name)) continue
        const visible = isLocalExternalMcpToolVisible(
          entry.wirePrefix,
          entry.server.id,
          { id: tool.id, name: tool.name, readOnlyHint: tool.annotations?.readOnlyHint },
          {
            headless: ctx.headless,
            disabled: ctx.disabledTools
          }
        )
        if (!visible) continue
        descriptors.push({
          canonicalKey: `ext:${entry.server.id}/${tool.name}`,
          wirePrefix: entry.wirePrefix,
          rawToolName: tool.name,
          serverDisplayName: entry.server.name,
          displayName: `${entry.server.name}: ${tool.title ?? tool.name}`,
          target: {
            kind: 'external',
            serverId: entry.server.id,
            wireServerName: entry.wirePrefix,
            resolvePolicyTool: (toolName) => {
              const latest = catalog
                .listTools(entry.server.id, { includeDisabled: true, audience: 'model' })
                .find((item) => item.name === toolName)
              return latest
                ? { id: latest.id, name: latest.name, readOnlyHint: latest.annotations?.readOnlyHint }
                : { name: toolName }
            }
          },
          tool: toSdkTool(tool),
          providerId: this.id
        })
      }
    }
    return descriptors
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult> {
    if (descriptor.target.kind !== 'external') {
      return { isError: true, content: [{ type: 'text', text: 'Invalid external MCP descriptor' }] }
    }
    const serverId = descriptor.target.serverId
    const server = mcpServerService.findByIdOrName(serverId)
    if (!server || !server.isActive) {
      return { isError: true, content: [{ type: 'text', text: `MCP server is no longer active: ${serverId}` }] }
    }
    const mount = isHostedMcpServer(server)
      ? bindHostedMount(server, this.input.sessionId, this.input.agentId)
      : undefined
    if (isHostedMcpServer(server) && (!mount || !mount.current(descriptor.rawToolName))) {
      return { isError: true, content: [{ type: 'text', text: 'Hosted MCP mount expired' }] }
    }

    let workingDirectory: string | undefined
    try {
      const session = agentSessionService.getById(this.input.sessionId)
      workingDirectory = getSessionWorkingDirectory(session)
    } catch {
      workingDirectory = undefined
    }
    const interactionContext = {
      agentId: this.input.agentId,
      sessionId: this.input.sessionId,
      topicId: buildAgentSessionTopicId(this.input.sessionId),
      ...(workingDirectory ? { roots: [{ uri: pathToFileURL(workingDirectory).href, name: 'workspace' }] } : {})
    }

    const mcpRuntime = application.get('McpRuntimeService')
    const taskService = application.getExisting('McpTaskService')
    const call = {
      ...(mount && { mount }),
      name: descriptor.rawToolName,
      args,
      audience: 'model' as const,
      signal: ctx.signal,
      interactionContext,
      ...(ctx.onProgress && { onProgress: ctx.onProgress })
    }
    const result = taskService
      ? await taskService.callToolWithTaskSupport({ serverId, ...call })
      : await mcpRuntime.callTool({ serverId, ...call })
    if (mount && !mount.current(descriptor.rawToolName)) {
      return { isError: true, content: [{ type: 'text', text: 'Hosted MCP mount expired' }] }
    }
    return mcpLegacyResult(result)
  }

  subscribeChanges(onChanged: () => void): () => void {
    const catalog = application.getExisting('McpCatalogService')
    if (!catalog) return () => {}
    const disposable = catalog.onToolsCacheUpdated(({ serverId }) => {
      const bound = this.resolveBoundServers({ bindHosted: false })
      if (bound.some((entry) => entry.server.id === serverId)) onChanged()
    })
    return () => disposable.dispose()
  }
}
