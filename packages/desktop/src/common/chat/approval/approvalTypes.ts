export type ApprovalScope =
  | { kind: 'category'; category: 'read' | 'edit' | 'fetch' }
  | { kind: 'command'; command: string }
  | {
      kind: 'mcp_tool';
      server_id: string;
      server_name: string;
      tool_name: string;
    }
  | { kind: 'mcp_server'; server_id: string; server_name: string }
  | { kind: 'tool'; backend: string; tool_name: string };

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

/** The live Core stream normalizes map keys; REST recovery retains label params. */
export const permissionLabelParams = (params?: Record<string, string> | null): Record<string, string> => {
  if (!params) return {};
  const normalized = { ...params };
  const aliases = {
    persistence_unavailable: 'persistenceUnavailable',
    manual_interaction: 'manualInteraction',
    agent_name: 'agentName',
    server_name: 'serverName',
    tool_name: 'toolName',
  };
  for (const [wire, label] of Object.entries(aliases)) {
    if (normalized[label] === undefined && normalized[wire] !== undefined) normalized[label] = normalized[wire];
  }
  return normalized;
};

/** Display only. Core still owns the invocation, available decisions and grant scope. */
export type ConfirmationPresentation = {
  title_key: string;
  title_params: Record<string, string>;
  operation: 'execute' | 'read' | 'edit' | 'fetch' | 'tool';
  detail: string;
  detail_label_key: string;
};

export type RememberedApproval = {
  id: string;
  scope: ApprovalScope;
  label: string;
  params?: Record<string, string>;
  created_at: number;
  current_config_matches?: boolean;
};

/** Saved grants describe their scope; request choices retain their action labels. */
export const rememberedApprovalLabel = (scope: ApprovalScope): { key: string; params?: Record<string, string> } => {
  const prefix = 'settings.rememberedApprovals.scope';
  switch (scope.kind) {
    case 'category':
      return { key: `${prefix}.${scope.category}` };
    case 'command':
      return { key: `${prefix}.command`, params: { command: scope.command } };
    case 'mcp_tool':
      return {
        key: `${prefix}.mcpTool`,
        params: { serverName: scope.server_name, toolName: scope.tool_name },
      };
    case 'mcp_server':
      return {
        key: `${prefix}.mcpServer`,
        params: { serverName: scope.server_name },
      };
    case 'tool':
      return {
        key: `${prefix}.tool`,
        params: { backend: scope.backend, toolName: scope.tool_name },
      };
  }
};

/** Recognize the persistent allow values used by existing confirmation adapters. */
export const isAlwaysPermissionValue = (value: unknown): boolean =>
  value === 'proceed_always' ||
  value === 'proceed_always_tool' ||
  value === 'proceed_always_server' ||
  value === 'allow_always';
