import type { DispatcherConfig } from '../config/schema.js';
import type { ApprovalItems } from './command-approval.js';
import { runDefinition } from './run-definition.js';

export const DISPATCHER_APPROVAL_SCOPE = 'dispatcher';

/**
 * What a repository can make a fix/implement run do on this machine: the check
 * commands (configured or auto-detected) and settings that widen privileges.
 */
export function dispatcherApprovalItems(
  config: DispatcherConfig,
  project: { commands?: Record<string, unknown> } | undefined,
  directory: string,
): ApprovalItems {
  const items: ApprovalItems = {};
  const commands: Record<string, unknown> = {};
  for (const stage of ['typecheck', 'lint', 'build', 'test'] as const) {
    const command = config.validation.commands[stage] ?? (project?.commands?.[stage] as string[] | undefined);
    if (command?.length) commands[stage] = command;
  }
  if (Object.keys(commands).length) {
    items['commands'] = commands;
    items['definition'] = runDefinition(directory, Object.values(commands) as string[][]);
  }
  if (config.execution.sandbox === 'danger-full-access') items['sandbox'] = config.execution.sandbox;
  if (config.safety.autoApply.enabled) items['autoApply'] = true;
  if (!config.safety.workspaceIsolation.enabled) items['workspaceIsolation'] = false;
  return items;
}
