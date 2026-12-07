import { renderContext, selectPieces } from '../loader/index.js';

/**
 * Result of handling one event.
 *
 * @typedef {object} HandlerResult
 * @property {'allow'|'block'} decision
 * @property {string} [reason] Shown to the agent when blocking.
 * @property {string} [additionalContext] Guidance injected into the agent's context.
 * @property {unknown[]} [checks] Check results, logged.
 * @property {number} [tokens]
 * @property {string} [escalation]
 */

/**
 * @typedef {object} HandlerContext
 * @property {string} event
 * @property {Record<string, any>} data Event data from the adapter.
 * @property {Record<string, any>} payload Raw hook payload.
 * @property {string} cwd
 * @property {() => import('../loader/index.js').Piece[]} getPieces Pieces from the configured pack and profile (loaded lazily, once).
 */

/**
 * Default handlers by event name. Callers may override or extend via `config.handlers`.
 * @type {Record<string, (ctx: HandlerContext) => HandlerResult | Promise<HandlerResult>>}
 */
export const defaultHandlers = {
  // TODO(BEP-22): the Definition-of-Done gate (run checks of matching pieces, block on failure)
  // replaces this allow. Until then closing is never blocked, so the hook can ship and be logged
  // before any gate exists.
  'task.closing': () => ({ decision: 'allow' }),
};

/**
 * Fallback for events with no registered handler: surface the matching pieces as context.
 * @param {HandlerContext} ctx
 * @returns {HandlerResult}
 */
export function contextHandler({ event, data, getPieces }) {
  const selected = selectPieces(getPieces(), { event, changedFiles: data.changedFiles ?? [] });
  const additionalContext = renderContext(selected);
  return additionalContext ? { decision: 'allow', additionalContext } : { decision: 'allow' };
}
