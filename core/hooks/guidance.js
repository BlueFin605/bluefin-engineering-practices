import { selectPieces } from '../loader/index.js';

// Delivery of piece guidance text on events whose handler only runs the pieces' checks.
//
// Claude Code gives each hook type one channel to the model: SessionStart and PostToolUse take
// `additionalContext`; PreToolUse has only the deny reason; Stop and SubagentStop only the block
// reason. The guidance for the gated events (task.closing, action.requested, push.requested) is
// therefore delivered once, at SessionStart, and repeated in a deny or block reason, so an allowed
// tool call or stop never pays for it.

/** Characters of guidance at SessionStart (Claude Code shortens hook output over 10000 characters). */
export const SESSION_GUIDANCE_MAX = 8000;

/** Characters of guidance appended to one deny or block reason. */
export const REASON_GUIDANCE_MAX = 3000;

/**
 * Events whose pieces are delivered at SessionStart, in this order, under these headings.
 * @type {ReadonlyArray<readonly [string, string]>}
 */
export const SESSION_EVENTS = [
  ['session.started', 'For the whole session'],
  ['task.closing', 'Before you finish a turn (checked when you stop)'],
  ['action.requested', 'Before you run a command (checked before each Bash or PowerShell call)'],
  ['push.requested', 'Before you push (checked before each git push)'],
];

const SESSION_EVENT_NAMES = new Set(SESSION_EVENTS.map(([e]) => e));

/** Events whose default handler delivers its own text pieces (as context or as reviewer checklist items). */
const SELF_DELIVERED = new Set(['plan.drafted', 'pr.changed']);

/**
 * Whether the text pieces of `event`, handled by a registered handler on `hookType`, go out as
 * `additionalContext` beside the handler's result. Session events are delivered at SessionStart instead.
 * @param {string} hookType
 * @param {string} event
 * @returns {boolean}
 */
export function deliversAsContext(hookType, event) {
  return (hookType === 'PostToolUse' || hookType === 'SessionStart') && !SESSION_EVENT_NAMES.has(event) && !SELF_DELIVERED.has(event);
}

/**
 * Whether a deny or block reason for `event` carries that event's text pieces.
 * @param {string} hookType
 * @param {string} event
 * @returns {boolean}
 */
export function deliversInReason(hookType, event) {
  return (hookType === 'PreToolUse' || hookType === 'Stop' || hookType === 'SubagentStop') && SESSION_EVENT_NAMES.has(event);
}

/**
 * Render pieces as `## Practice: <id>` blocks, skipping ids already in `seen` (and adding the rest),
 * within `max` characters. Pieces that do not fit are named in a closing note.
 * @param {import('../loader/index.js').Piece[]} pieces
 * @param {{max: number, seen: Set<string>, scoped?: boolean}} opts `scoped` adds each path-scoped piece's globs.
 * @returns {string}
 */
export function renderGuidance(pieces, { max, seen, scoped = false }) {
  /** @type {string[]} */
  const blocks = [];
  /** @type {string[]} */
  const left = [];
  let size = 0;
  for (const p of pieces) {
    if (seen.has(p.id) || !p.body) continue;
    seen.add(p.id);
    const where = scoped && p.paths.length > 0 ? `Applies when you change files matching ${p.paths.map((g) => `\`${g}\``).join(', ')}.\n\n` : '';
    const block = `## Practice: ${p.id}\n\n${where}${p.body}`;
    if (left.length > 0 || size + block.length > max) {
      left.push(p.id);
      continue;
    }
    blocks.push(block);
    size += block.length + 2;
  }
  if (left.length > 0) blocks.push(`(${left.length} more practice${left.length === 1 ? '' : 's'} not shown, to keep this short: ${left.join(', ')}. Read them in the configured pack or profile.)`);
  return blocks.join('\n\n');
}

/**
 * SessionStart guidance: the text of every piece on the session events, checked or not, grouped by
 * event and deduplicated by id. `paths` cannot be matched yet, so path-scoped pieces say where they apply.
 * @param {import('../loader/index.js').Piece[]} pieces
 * @returns {string} '' when there is nothing to say.
 */
export function sessionGuidance(pieces) {
  const seen = new Set();
  /** @type {string[]} */
  const sections = [];
  let budget = SESSION_GUIDANCE_MAX;
  for (const [event, heading] of SESSION_EVENTS) {
    const text = renderGuidance(pieces.filter((p) => p.events.includes(event)), { max: Math.max(budget, 0), seen, scoped: true });
    if (!text) continue;
    const section = `# ${heading}\n\n${text}`;
    sections.push(section);
    budget -= section.length;
  }
  if (sections.length === 0) return '';
  return `Engineering practices for this session. Hooks check some of them when you stop, run a command or push; follow all of them.\n\n${sections.join('\n\n')}`;
}

/**
 * Text for a deny or block reason: the text-only pieces (no `check`) of `event`, matched against
 * `changedFiles` when the event has them, else by event alone. Ids in `seen` are skipped.
 * @param {import('../loader/index.js').Piece[]} pieces
 * @param {string} event
 * @param {{changedFiles?: string[], seen: Set<string>}} opts
 * @returns {string} '' when there is nothing to add.
 */
export function reasonGuidance(pieces, event, { changedFiles, seen }) {
  const selected = changedFiles ? selectPieces(pieces, { event, changedFiles }) : pieces.filter((p) => p.events.includes(event));
  const text = renderGuidance(selected.filter((p) => !p.check), { max: REASON_GUIDANCE_MAX, seen });
  return text ? `Practice guidance:\n\n${text}` : '';
}

/**
 * Context for a handled event on a hook that takes `additionalContext`: its text-only pieces,
 * matched against `changedFiles` as the context handler does.
 * @param {import('../loader/index.js').Piece[]} pieces
 * @param {string} event
 * @param {{changedFiles?: string[], seen: Set<string>}} opts
 * @returns {string}
 */
export function eventGuidance(pieces, event, { changedFiles = [], seen }) {
  return renderGuidance(selectPieces(pieces, { event, changedFiles }).filter((p) => !p.check), { max: SESSION_GUIDANCE_MAX, seen });
}
