// Ported verbatim from websites/studio-web-app app/components/studio/canvas/workflow/graph-wiring/server-config-rules.ts
// at studio-integration commit bcfb88c2 (pure, dependency-free; keep in sync with Studio).
// @ts-nocheck -- Studio compiles without noUncheckedIndexedAccess; behaviour is pinned by the parity fixture test.
/**
 * Required node configuration, mirrored from the backend NodeConfigValidator
 * (agents-service, `core/v2/workflow/validation/NodeConfigValidator.java`).
 * The server enforces these at create / execute / `/validate` only (never on
 * save or publish), so the canvas surfaces them live and blocks Run/Publish.
 *
 * An entry is a field name, or an array of alternatives of which any one
 * satisfies the rule (`['model','modelId']`). Keys are canonical node types.
 * Framework-free, shared with Cortex.
 */
export type RequiredConfig = ReadonlyArray<string | ReadonlyArray<string>>

export const SERVER_CONFIG_RULES: Readonly<Record<string, RequiredConfig>> = {
  llm: [['model', 'modelId'], 'prompt'],
  model: [['model', 'modelId', 'model_id'], 'capability'],
  httprequest: ['url'],
  ifelse: [['condition', 'cases', 'leftOperand']],
  code: ['code'],
  questionclassifier: [['classes', 'classConfigs']],
  agent: [['agentId', 'agentName']],
  subworkflow: ['workflowId'],
  knowledgeretrieval: [['datasetIds', 'knowledgeId']],
  datasource: [['datasourceId', 'connectionString']],
  iteration: [['collection', 'collectionVariable', 'items']],
}
