import type { UserTrust } from '../config/user-trust.js';
import type { ApprovalItems } from '../safety/command-approval.js';
import type { HarnessConfig } from './config.js';
import { DEFAULT_JEV_ORIGINS } from './jev-client.js';
import { normalizeCommand } from './quality-gate.js';
import { runDefinition } from '../safety/run-definition.js';

export const DEFAULT_HERDR_EXECUTABLE = 'herdr';
export const HARNESS_APPROVAL_SCOPE = 'harness';
const DEFAULT_JEV_ENDPOINT = 'https://www.jevai.org/api/v1/decisions';
const DEFAULT_JEV_KEY_ENV = 'TYPESAFE_API_KEY';

export interface JevAccess {
  endpoint: string;
  allowedOrigins: string[];
  apiKey?: string;
  /** Set when the repository asked for an endpoint or variable the user has not allowed. */
  rejected?: string;
}

/**
 * The repository chooses the endpoint and the variable name, so both are checked
 * against lists only the user can widen. A rejected choice sends nothing.
 */
export function resolveJevAccess(jev: HarnessConfig['jev'], trust: UserTrust, env: NodeJS.ProcessEnv = process.env): JevAccess {
  const allowedOrigins = [...DEFAULT_JEV_ORIGINS, ...trust.jev.allowedEndpointOrigins.map((value) => new URL(value).origin)];
  const allowedKeys = [DEFAULT_JEV_KEY_ENV, ...trust.jev.allowedKeyEnvs];
  const origin = new URL(jev.endpoint).origin;
  if (!allowedOrigins.includes(origin) || !allowedKeys.includes(jev.api_key_env)) {
    const what = !allowedOrigins.includes(origin) ? `endpoint origin ${origin}` : `key variable ${jev.api_key_env}`;
    return {
      endpoint: DEFAULT_JEV_ENDPOINT,
      allowedOrigins,
      rejected: `Jev ${what} is not allowed by your user settings; Jev is disabled for this repository.`,
    };
  }
  return { endpoint: jev.endpoint, allowedOrigins, apiKey: jev.enabled ? env[jev.api_key_env] : undefined };
}

/** What a harness repository configuration can make this machine run. */
export function harnessApprovalItems(config: HarnessConfig, directory: string): ApprovalItems {
  const items: ApprovalItems = {};
  if (Object.values(config.quality).some(Boolean)) items['quality'] = config.quality;
  if (config.herdr.executable !== DEFAULT_HERDR_EXECUTABLE) items['herdrExecutable'] = config.herdr.executable;
  if (Object.keys(items).length) {
    const commands = Object.values(config.quality).filter(Boolean).map((command) => normalizeCommand(command!));
    if (items['herdrExecutable']) commands.push([config.herdr.executable]);
    items['definition'] = runDefinition(directory, commands);
  }
  return items;
}
