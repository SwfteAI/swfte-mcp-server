import type { ToolDefinition, ToolGroup } from './_types.js';

// Task-shaped tools — the reason this server exists.
import { guidanceTools } from './guidance.js';
import { whoamiTools } from './whoami.js';
import { shipTools } from './ship.js';
import { verifyTools } from './verify.js';
import { preflightTools } from './preflight.js';
import { solutionTools } from './solution.js';
import { orchestrateTools } from './orchestrate.js';
import { codeTools } from './code.js';

// Domain tools.
import { widgetTools } from './widgets.js';
import { agentTools } from './agents.js';
import { chatFlowTools } from './chatflows.js';
import { workflowTools } from './workflows.js';
import { conversationTools } from './conversations.js';
import { datasetTools } from './datasets.js';
import { fileTools } from './files.js';
import { ragTools } from './rag.js';
import { mcpTools } from './mcp.js';
import { moduleTools } from './modules.js';
import { marketplaceTools } from './marketplace.js';
import { solutionPublishTools } from './solution-publish.js';
import { voiceTools } from './voice.js';
import { auditTools } from './audit.js';
import { costControlTools } from './cost-control.js';
import { analyticsTools } from './analytics.js';
import { experimentTools } from './experiments.js';
import { connectTools } from './connect.js';
import { deploymentTools } from './deployments.js';
import { agentMailTools } from './agent-mail.js';
import { appWizardTools } from './app-wizard.js';
import { customNodeWizardTools } from './custom-node-wizard.js';
import { journeyTools } from './journeys.js';
import { relayRunTools } from './relay-runs.js';
import { relayMailboxTools } from './relay-mailboxes.js';
import { environmentTools } from './environments.js';
import { lifecycleTools } from './lifecycle.js';
import { reviewTools } from './review.js';
// Studio as source of truth: reuse-first, code bridge, approval-gated wiring.
import { catalogTools } from './catalog.js';
import { scaffoldTools } from './scaffold.js';
import { actionTools } from './actions.js';
import { wireTools } from './wire.js';
import { hubTools } from './hub.js';
import { complianceTools } from './compliance.js';
import { decisionTools } from './decisions.js';
import { contractExtraTools } from './contract-extras.js';

/**
 * Tag a whole module's tools with a group, so `SWFTE_TOOLS` can trim them
 * without every tool file having to repeat the label. An explicit `group` on an
 * individual tool wins.
 */
const tag = (group: ToolGroup, tools: ToolDefinition[]): ToolDefinition[] =>
  tools.map((t) => ({ ...t, group: t.group ?? group }));

export const allTools: ToolDefinition[] = [
  ...guidanceTools(() => allTools),
  ...whoamiTools,
  ...shipTools,
  ...verifyTools,
  ...preflightTools,
  ...solutionTools,
  ...orchestrateTools,
  // `core` so no SWFTE_TOOLS filter hides them: reuse-before-build only works if
  // the reuse tools are always in front of the model.
  ...tag('core', catalogTools),
  ...tag('core', scaffoldTools),
  ...tag('core', actionTools),
  ...tag('core', wireTools),
  ...tag('core', hubTools),
  // Compliance control plane (CONTRACT rev 7): assess, scan code, evidence records.
  ...tag('core', complianceTools),
  ...tag('core', decisionTools),
  ...tag('core', contractExtraTools),
  ...tag('apps', appWizardTools),
  ...tag('custom-nodes', customNodeWizardTools),

  ...tag('widgets', widgetTools),
  ...tag('agents', agentTools),
  ...tag('chatflows', chatFlowTools),
  ...tag('workflows', workflowTools),
  ...tag('workflows', codeTools),
  ...tag('conversations', conversationTools),
  ...tag('datasets', datasetTools),
  ...tag('files', fileTools),
  ...tag('rag', ragTools),
  ...tag('mcp', mcpTools),
  ...tag('modules', moduleTools),
  ...tag('marketplace', marketplaceTools),
  ...tag('marketplace', solutionPublishTools),
  ...tag('voice', voiceTools),
  ...tag('audit', auditTools),
  ...tag('cost', costControlTools),
  ...tag('analytics', analyticsTools),
  ...tag('experiments', experimentTools),
  ...tag('connect', connectTools),
  ...tag('deployments', deploymentTools),
  ...tag('agent-mail', agentMailTools),

  // Grouped rather than left untagged so SWFTE_TOOLS can trim them like
  // everything else — an untagged tool is advertised unconditionally.
  ...tag('journeys', journeyTools),
  ...tag('relay', relayRunTools),
  ...tag('relay', relayMailboxTools),
  // Agency loop (MCP-GAPS P0/P1). Their own groups, deliberately outside DEFAULT_GROUPS: the default
  // surface sits at its ceiling, and these are reached with SWFTE_TOOLS=…,environments,review.
  ...tag('environments', environmentTools),
  ...tag('environments', lifecycleTools),
  ...tag('review', reviewTools),
];

export type { ToolDefinition, ToolContext } from './_types.js';
