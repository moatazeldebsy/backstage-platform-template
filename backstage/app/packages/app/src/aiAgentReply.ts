/**
 * Reading an agent's answer straight from the A2A `message/send` response.
 *
 * Since #793 the AI Assistant calls the agent pod directly (through
 * /api/idp-ai-identity) so the user's identity reaches the MCP servers. On that
 * path the agent answers `message/send` with the finished task, but:
 * - the Go agent runtime sends that JSON as `Content-Type: text/plain`, and
 * - KAgent stores the session under `user_id = A2A_USER_<contextId>`, so the
 *   page's session polling through /api/proxy/kagent (which lists and reads
 *   sessions as the default user) gets an empty list and 404s.
 * The page therefore showed "No session created after waiting" for every turn,
 * hiding both answers and errors. Observed 2026-12-26 with provisioning-agent.
 */
import type { A2ATask } from './aiAgentErrors';

type Part = { text?: string; kind?: string };

export interface A2AReplyTask extends A2ATask {
  kind?: string;
  contextId?: string;
  status?: A2ATask['status'] & { message?: { role?: string; parts?: Part[] } };
  artifacts?: Array<{ parts?: Part[] }>;
  history?: Array<{ role?: string; parts?: Part[] }>;
}

/**
 * Parses an A2A response body. Returns null for an event stream (reading it
 * would wait for the whole turn) or for a body that isn't JSON. Doesn't trust
 * the content type, because the Go agent runtime labels its JSON text/plain.
 */
export function parseA2ABody(contentType: string, text: string): any | null {
  if (contentType.includes('text/event-stream')) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const joinText = (parts?: Part[]) =>
  (parts ?? [])
    .map(p => p.text ?? '')
    .join('')
    .trim();

/**
 * The answer of a completed task, or null if the task isn't completed or has no
 * text. Looks in the artifacts first, then the final status message, then the
 * last agent message in the history.
 */
export function findCompletedReply(task: A2AReplyTask | null | undefined): string | null {
  if (task?.status?.state !== 'completed') return null;
  const fromArtifacts = (task.artifacts ?? []).map(a => joinText(a.parts)).filter(Boolean).join('\n\n');
  if (fromArtifacts) return fromArtifacts;
  const fromStatus = joinText(task.status.message?.parts);
  if (fromStatus) return fromStatus;
  const lastAgent = [...(task.history ?? [])].reverse().find(m => m.role === 'agent');
  return joinText(lastAgent?.parts) || null;
}
