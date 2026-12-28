import { loadUserTrust } from '../config/user-trust.js';
import { maskText } from './pii-guard.mjs';
import { scrubSecrets } from './redaction.js';

// Code values that look like personal data and would break the task if replaced:
// package versions, git remotes, and unseparated epoch timestamps (but not the
// ones shaped like a resident registration number).
const CODE_VALUES = /(?:@[\w.-]+\/)?(?<![\w.-])[\w.-]+@[\^~]?\d+\.\d+(?:\.\d+)?[\w.-]*|\bgit@[\w.-]+|(?<![\d-])(?!1[5-9](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[34]\d{6}(?!\d))1[5-9]\d{8}(?:\d{3})?(?![\d-])/g;

/** The last step before text leaves this machine for a cloud provider. */
export function maskOutbound(text: string): string {
  const scrubbed = scrubSecrets(text);
  if (!loadUserTrust().maskPersonalData) return scrubbed;
  const kept: string[] = [];
  const masked = maskText(scrubbed.replace(CODE_VALUES, (value) => `<kept:${kept.push(value) - 1}>`));
  return masked.replace(/<kept:(\d+)>/g, (match, index) => kept[Number(index)] ?? match);
}
