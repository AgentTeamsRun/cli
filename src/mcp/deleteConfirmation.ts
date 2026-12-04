/**
 * The delete confirmation gate, SDK-agnostic: when to ask, what to ask, and how
 * to read the answer. `server.ts` owns the MCP envelopes (`inputRequired`,
 * `inputResponses`, client capabilities) and feeds plain values in here.
 *
 * The gate is on only where a person can answer: the client advertises form
 * elicitation, the session was not started by a runner, and the client is one
 * whose runner sessions we have measured to be detectable. Headless engines
 * answer every elicitation on their own (`claude -p` with `cancel`, `codex
 * exec` with `decline`), so gating a runner blocks every runner delete.
 * Everywhere else deletes behave as before.
 *
 * The answer gates this one call only. It is never treated as authorization or
 * audit evidence; the API's own permission checks still decide.
 */

/** The `inputRequests` key, and the boolean field inside the form. */
export const DELETE_CONFIRMATION_KEY = 'confirm';

/**
 * Clients (MCP `clientInfo.name`) whose runner sessions are known to reach the
 * server with `AGENTTEAMS_RUNNER_TYPE` set, so a runner can be told apart from
 * a person. Runner detection rests on that variable alone, and some engines do
 * not pass it to their MCP servers: Codex 0.172.0 forwards only an allowlist of
 * variables, advertises form elicitation and declines every request in `codex
 * exec`. Add a client only after measuring both its headless answer and that
 * the variable arrives; until then it keeps the ungated behaviour.
 *
 * - `claude-code`: 2.1.336, `claude -p` forwards the variable (measured 2026-12-05).
 */
export const DELETE_CONFIRMATION_CLIENTS: ReadonlySet<string> = new Set(['claude-code']);

export interface DeleteConfirmationGateInput {
  elicitationFormAdvertised: boolean;
  isRunnerSession: boolean;
  /** MCP `clientInfo.name`, or undefined when the client sent none. */
  clientName: string | undefined;
}

export type DeleteConfirmationGateDecision =
  | { confirm: true }
  | { confirm: false; reason: 'runner-session' | 'no-form-elicitation' | 'unverified-client' };

export function decideDeleteConfirmation({
  elicitationFormAdvertised,
  isRunnerSession,
  clientName,
}: DeleteConfirmationGateInput): DeleteConfirmationGateDecision {
  if (isRunnerSession) return { confirm: false, reason: 'runner-session' };
  if (!elicitationFormAdvertised) return { confirm: false, reason: 'no-form-elicitation' };
  if (clientName === undefined || !DELETE_CONFIRMATION_CLIENTS.has(clientName)) {
    return { confirm: false, reason: 'unverified-client' };
  }
  return { confirm: true };
}

/**
 * Whether client capabilities include form elicitation. An empty
 * `elicitation: {}` means form (the pre-modes spelling, which the SDK also
 * accepts); `{ url: {} }` alone does not.
 */
export function advertisesFormElicitation(capabilities: unknown): boolean {
  const elicitation = (capabilities as { elicitation?: unknown } | undefined)?.elicitation;
  if (typeof elicitation !== 'object' || elicitation === null) return false;
  return 'form' in elicitation || !('url' in elicitation);
}

export function deleteConfirmationRequest(toolName: string, targetId: string) {
  return {
    message: `Permanently delete ${targetId}? (${toolName}) This cannot be undone.`,
    requestedSchema: {
      type: 'object' as const,
      properties: {
        [DELETE_CONFIRMATION_KEY]: {
          type: 'boolean' as const,
          title: 'Delete permanently',
          description: 'Check to delete. Leave unchecked, decline or cancel to keep it.',
        },
      },
      required: [DELETE_CONFIRMATION_KEY],
    },
  };
}

export type DeleteConfirmationOutcome = 'accepted' | 'declined' | 'cancelled' | 'unconfirmed' | 'invalid';

/** A plain view of one input response (mirrors the SDK's `inputResponse` view). */
export interface ConfirmationResponseView {
  kind: string;
  action?: string;
  content?: Record<string, unknown>;
}

/** Only `accept` with a boolean `true` counts; an `accept` action alone does not. */
export function classifyDeleteConfirmation(response: ConfirmationResponseView): DeleteConfirmationOutcome {
  if (response.kind !== 'elicit') return 'invalid';
  if (response.action === 'decline') return 'declined';
  if (response.action === 'cancel') return 'cancelled';
  if (response.action !== 'accept') return 'invalid';
  const confirmed = response.content?.[DELETE_CONFIRMATION_KEY];
  if (confirmed === true) return 'accepted';
  if (confirmed === false) return 'unconfirmed';
  return 'invalid';
}

const REJECTION_REASONS: Record<Exclude<DeleteConfirmationOutcome, 'accepted'>, string> = {
  declined: 'the user declined the confirmation',
  cancelled: 'the confirmation was cancelled or dismissed',
  unconfirmed: 'the confirmation was submitted without the delete box checked',
  invalid: 'the confirmation response was not an acceptance with confirm set to true',
};

export function deleteRejectionMessage(outcome: Exclude<DeleteConfirmationOutcome, 'accepted'>): string {
  return `Not deleted: ${REJECTION_REASONS[outcome]}. Nothing was changed. Ask the user before trying again.`;
}
