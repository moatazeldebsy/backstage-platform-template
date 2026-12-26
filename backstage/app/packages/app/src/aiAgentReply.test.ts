import { findCompletedReply, parseA2ABody } from './aiAgentReply';
import { findFailedTurn } from './aiAgentErrors';

// Shape of a real provisioning-agent response to message/send, called directly
// on the agent pod (2026-12-26). The Go runtime sent it as text/plain.
const failedBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  result: {
    kind: 'task',
    id: '01a2b3e6-36ba-7c01-9985-19ace70da029',
    contextId: '01a2b3e6-36ba-7c01-9985-19ace70da029',
    history: [{ role: 'user', parts: [{ kind: 'text', text: 'hi' }] }],
    status: {
      state: 'failed',
      timestamp: '2026-12-26T19:49:00.190842471Z',
      message: { role: 'agent', parts: [{ kind: 'text', text: 'Your credit balance is too low' }] },
    },
  },
});

describe('parseA2ABody', () => {
  it('parses JSON labelled text/plain, as the Go agent runtime sends it', () => {
    const body = parseA2ABody('text/plain; charset=utf-8', failedBody);
    expect(body.result.contextId).toBe('01a2b3e6-36ba-7c01-9985-19ace70da029');
  });

  it('parses JSON labelled application/json', () => {
    expect(parseA2ABody('application/json', failedBody).result.kind).toBe('task');
  });

  it('does not read an event stream', () => {
    expect(parseA2ABody('text/event-stream', 'data: {}\n\n')).toBeNull();
  });

  it('returns null for a body that is not JSON', () => {
    expect(parseA2ABody('text/plain', 'upstream connect error')).toBeNull();
  });

  it('lets the existing failure check see a failed direct-path turn', () => {
    const body = parseA2ABody('text/plain; charset=utf-8', failedBody);
    expect(findFailedTurn([body.result], Date.parse('2026-12-26T19:48:58Z'))).toBe(
      'Your credit balance is too low',
    );
  });
});

describe('findCompletedReply', () => {
  const completed = (extra: object) => ({ status: { state: 'completed' }, ...extra });

  it('takes the text of the artifacts', () => {
    const task = completed({
      artifacts: [{ parts: [{ kind: 'text', text: 'Approval filed: ' }, { kind: 'text', text: 'apr-1' }] }],
    });
    expect(findCompletedReply(task)).toBe('Approval filed: apr-1');
  });

  it('falls back to the final status message', () => {
    const task = { status: { state: 'completed', message: { role: 'agent', parts: [{ text: 'Done.' }] } } };
    expect(findCompletedReply(task)).toBe('Done.');
  });

  it('falls back to the last agent message in the history', () => {
    const task = completed({
      history: [
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'agent', parts: [{ text: 'first' }] },
        { role: 'agent', parts: [{ text: 'last' }] },
      ],
    });
    expect(findCompletedReply(task)).toBe('last');
  });

  it('returns null for a task that is not completed', () => {
    expect(findCompletedReply(JSON.parse(failedBody).result)).toBeNull();
    expect(findCompletedReply({ status: { state: 'working' } })).toBeNull();
    expect(findCompletedReply(null)).toBeNull();
  });

  it('returns null for a completed task with no text', () => {
    expect(findCompletedReply(completed({ artifacts: [{ parts: [{ kind: 'data' }] }] }))).toBeNull();
  });
});
