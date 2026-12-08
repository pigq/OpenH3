export type ApprovalScope =
  | { kind: 'category'; category: 'read' | 'edit' | 'fetch' }
  | { kind: 'command'; command: string }
  | { kind: 'mcp_tool'; server_id: string; server_name: string; tool_name: string }
  | { kind: 'mcp_server'; server_id: string; server_name: string }
  | { kind: 'tool'; backend: string; tool_name: string };

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export type RememberedApproval = {
  id: string;
  scope: ApprovalScope;
  label: string;
  params?: Record<string, string>;
  created_at: number;
};

/** Recognize the persistent allow values used by existing confirmation adapters. */
export const isAlwaysPermissionValue = (value: unknown): boolean =>
  value === 'proceed_always' ||
  value === 'proceed_always_tool' ||
  value === 'proceed_always_server' ||
  value === 'allow_always';
