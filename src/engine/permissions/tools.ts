// The one rule for which kinds of tool a step's permissions offer. Both harness adapters build a session's tools from
// it and the dry run prints it, so what is printed can't drift from what a session is offered.
import type { Permissions } from './types';

/** Whether the permissions offer the write and edit tools: any write glob. */
export function offersWrites(permissions: Permissions): boolean {
  return permissions.write.length > 0;
}

/** Whether the permissions offer a shell: any listed command. */
export function offersShell(permissions: Permissions): boolean {
  return permissions.commands.length > 0;
}

/** The tools the permissions offer, as sail's kinds: read, write and edit, execute, then the listed tools. */
export function offeredTools(permissions: Permissions): string[] {
  const tools = ['read'];
  if (offersWrites(permissions)) tools.push('write', 'edit');
  if (offersShell(permissions)) tools.push('execute');
  for (const name of permissions.tools ?? []) if (!tools.includes(name)) tools.push(name);
  return tools;
}
