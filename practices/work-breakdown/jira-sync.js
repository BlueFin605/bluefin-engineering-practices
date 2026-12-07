import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseDocument } from 'yaml';
import { createJiraClient, DEFAULT_REQUEST_TIMEOUT_MS } from '../../core/jira/client.js';
import { getAuthHeader } from '../../core/jira/credential.js';
import { validatePlanFile } from './validate.js';

const KEY = /^[A-Z][A-Z0-9]+-\d+$/;

/** @param {string} text @returns {any[]} */
function inline(text) {
  /** @type {any[]} */
  const nodes = [];
  text.split(/(`[^`]+`)/).forEach((part) => {
    if (!part) return;
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      nodes.push({ type: 'text', text: part.slice(1, -1), marks: [{ type: 'code' }] });
    } else {
      nodes.push({ type: 'text', text: part });
    }
  });
  return nodes;
}

/**
 * Convert simple text (paragraphs, "- " bullet lists, `inline code`) to ADF.
 * @param {string} text
 * @returns {{type: 'doc', version: 1, content: any[]}}
 */
export function toAdf(text) {
  /** @type {any[]} */
  const content = [];
  for (const block of String(text).split(/\n\s*\n/)) {
    /** @type {string[]} */
    let para = [];
    /** @type {string[]} */
    let bullets = [];
    const flushPara = () => {
      if (para.length === 0) return;
      /** @type {any[]} */
      const nodes = [];
      para.forEach((line, i) => {
        if (i > 0) nodes.push({ type: 'hardBreak' });
        nodes.push(...inline(line));
      });
      content.push({ type: 'paragraph', content: nodes });
      para = [];
    };
    const flushBullets = () => {
      if (bullets.length === 0) return;
      content.push({
        type: 'bulletList',
        content: bullets.map((b) => ({ type: 'listItem', content: [{ type: 'paragraph', content: inline(b) }] })),
      });
      bullets = [];
    };
    for (const raw of block.split('\n')) {
      const line = raw.trimEnd();
      if (line.trim() === '') continue;
      const m = /^\s*[-*]\s+(.*)$/.exec(line);
      if (m) {
        flushPara();
        bullets.push(m[1]);
      } else {
        flushBullets();
        para.push(line.trim());
      }
    }
    flushPara();
    flushBullets();
  }
  if (content.length === 0) content.push({ type: 'paragraph', content: [] });
  return { type: 'doc', version: 1, content };
}

/**
 * @typedef {object} SyncResult
 * @property {{path: string, key: string}[]} created
 * @property {string[]} updated
 * @property {string[]} errors A non-empty list means the sync stopped there.
 * @property {string[]} orphans Issues under the epic (stories, and subtasks of plan stories) that are no longer in the plan. Reported only, never deleted.
 * @property {string[]} warnings Problems that did not stop the sync.
 * @property {boolean} [deferred] Stopped early because the deadline was near; the rest syncs next time.
 */

/**
 * Sync a plan.yaml to Jira: create items without a key, update items with one (summary,
 * description, labels, parent), write each new key back into the file as soon as it exists, and
 * report issues under the epic that the plan no longer has.
 * @param {string} planPath
 * @param {{site: string, credential: string, fetch?: typeof fetch, getAuth?: () => string | Promise<string>, humanOwner?: string, humanLabel?: string, deadline?: number, writeFile?: typeof writeFileSync}} opts
 *   `humanOwner` names the human owner in tickets (default "human owner"). `deadline` (absolute `Date.now()` time):
 *   no item is started with less than one request timeout left; the result is then `deferred`. `writeFile` is for tests.
 * @returns {Promise<SyncResult>}
 */
export async function syncPlan(planPath, { site, credential, fetch: f, getAuth, humanOwner = 'human owner', humanLabel = 'human', deadline, writeFile = writeFileSync }) {
  /** @type {SyncResult} */
  const result = { created: [], updated: [], errors: [], orphans: [], warnings: [] };
  const timeLeft = () => deadline === undefined || deadline - Date.now() >= DEFAULT_REQUEST_TIMEOUT_MS + 1000;
  const v = validatePlanFile(planPath);
  if (!v.ok) {
    result.errors.push(...v.errors.map((e) => `plan invalid: ${e}`));
    return result;
  }
  const doc = parseDocument(readFileSync(planPath, 'utf8'));
  const plan = doc.toJS();
  const client = createJiraClient({ site, fetch: f, getAuth: getAuth ?? (() => getAuthHeader(credential)) });
  const labels = [plan.initiative];

  const epic = { path: 'epic', yamlPath: ['epic'], key: plan.epic.key };
  /** @type {any[]} */
  const stories = [];
  /** @type {any[]} */
  const tasks = [];
  /** @type {Map<string, any>} */
  const byTitle = new Map();
  plan.stories.forEach((/** @type {any} */ s, i) => {
    const story = { path: `stories[${i}]`, yamlPath: ['stories', i], key: s.key, s };
    stories.push(story);
    s.tasks.forEach((/** @type {any} */ t, j) => {
      const task = { path: `stories[${i}].tasks[${j}]`, yamlPath: ['stories', i, 'tasks', j], key: t.key, t, story };
      tasks.push(task);
      byTitle.set(t.title, task);
    });
  });
  const keyOfAfter = (/** @type {string} */ after) => (KEY.test(after) ? after : (byTitle.get(after)?.key ?? after));

  const taskDescription = (/** @type {any} */ t) => {
    let text = '';
    if (t.owner === 'human') text += `needs: ${humanOwner}.${t.after ? ` After: ${keyOfAfter(t.after)}.` : ''}\n\n`;
    text += t.description;
    if (t.files.length > 0) text += `\n\nFiles\n${t.files.map((/** @type {string} */ x) => `- \`${x}\``).join('\n')}`;
    text += `\n\nAcceptance\n${t.acceptance.map((/** @type {string} */ x) => `- ${x}`).join('\n')}`;
    return text;
  };

  // `removeLabels` keeps an owner change in step: a task that is no longer human's loses the human label.
  const ordered = [
    { ref: epic, path: epic.path, yamlPath: epic.yamlPath, summary: plan.epic.title, text: () => `${plan.epic.description}\n\nSpec: ${plan.spec}`, type: 'Epic', extra: () => ({}), labels: () => labels, removeLabels: () => [] },
    ...stories.map((x) => ({
      ref: x, path: x.path, yamlPath: x.yamlPath, summary: x.s.title, text: () => x.s.scope, type: 'Story', labels: () => labels, removeLabels: () => [],
      extra: () => ({ parent: { key: epic.key } }),
    })),
    ...[...tasks.filter((x) => x.t.owner !== 'human'), ...tasks.filter((x) => x.t.owner === 'human')].map((x) => ({
      ref: x, path: x.path, yamlPath: x.yamlPath, summary: x.t.title, text: () => taskDescription(x.t), type: 'Subtask',
      labels: () => (x.t.owner === 'human' ? [...labels, humanLabel] : labels),
      removeLabels: () => (x.t.owner === 'human' ? [] : [humanLabel]),
      extra: () => ({ parent: { key: x.story.key } }),
    })),
  ];

  /** Write plan.yaml, retrying once. @returns {string|undefined} the error message when both attempts fail */
  const writeBack = () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        writeFile(planPath, doc.toString());
        return undefined;
      } catch (err) {
        if (attempt >= 2) return err instanceof Error ? err.message : String(err);
      }
    }
  };

  for (const item of ordered) {
    if (!timeLeft()) {
      result.deferred = true;
      break;
    }
    const description = toAdf(item.text());
    try {
      if (item.ref.key) {
        // Labels go through `update` add/remove, so labels people added in Jira are kept.
        const update = { labels: [...item.labels().map((l) => ({ add: l })), ...item.removeLabels().map((l) => ({ remove: l }))] };
        const fields = { summary: item.summary, description, ...item.extra() };
        try {
          await client.updateIssue(item.ref.key, fields, update);
        } catch (err) {
          if (!('parent' in fields) || !/parent/i.test(err instanceof Error ? err.message : String(err))) throw err;
          // Some workflows refuse a parent edit (e.g. moving a subtask): keep the rest, report it.
          const rest = { ...fields };
          delete rest.parent;
          await client.updateIssue(item.ref.key, rest, update);
          result.warnings.push(`${item.ref.key}: parent not updated (${err instanceof Error ? err.message : String(err)})`);
        }
        result.updated.push(item.ref.key);
      } else {
        const created = await client.createIssue({
          project: { key: plan.project },
          issuetype: { name: item.type },
          summary: item.summary,
          description,
          labels: item.labels(),
          ...item.extra(),
        });
        item.ref.key = created.key;
        doc.setIn(item.yamlPath.concat('key'), created.key);
        result.created.push({ path: item.path, key: created.key });
        const failed = writeBack();
        if (failed) {
          result.errors.push(`created ${created.key} for ${item.path} (${item.summary}) but could not write the key back to ${planPath}: ${failed}. Add "key: ${created.key}" to that item by hand before syncing again, or it will be created twice.`);
          break;
        }
      }
    } catch (err) {
      result.errors.push(`${item.path} (${item.summary}): ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
  }

  if (result.errors.length === 0 && !result.deferred && epic.key && timeLeft()) {
    try {
      result.orphans = await findOrphans(client, epic.key, stories.map((s) => s.key).filter(Boolean), new Set([epic.key, ...stories.map((s) => s.key), ...tasks.map((t) => t.key)].filter(Boolean)));
    } catch (err) {
      result.warnings.push(`could not check for issues no longer in the plan: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

/**
 * Keys of issues under the epic (its children, and the subtasks of the plan's stories) that are not in the plan.
 * @param {ReturnType<typeof createJiraClient>} client
 * @param {string} epicKey
 * @param {string[]} storyKeys
 * @param {Set<string>} planKeys
 * @returns {Promise<string[]>}
 */
async function findOrphans(client, epicKey, storyKeys, planKeys) {
  const jql = storyKeys.length > 0 ? `parent = ${epicKey} OR parent in (${storyKeys.join(', ')})` : `parent = ${epicKey}`;
  const data = await client.search(jql, ['summary']);
  const issues = Array.isArray(data?.issues) ? data.issues : [];
  return issues.map((/** @type {any} */ i) => i?.key).filter((/** @type {unknown} */ k) => typeof k === 'string' && !planKeys.has(k)).sort();
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const flags = {};
  /** @type {string[]} */
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i];
    else positional.push(argv[i]);
  }
  return { flags, positional };
}

/** @param {string[]} argv */
export async function main(argv) {
  const { flags, positional } = parseArgs(argv);
  const usage = 'usage: jira-sync.js <plan.yaml> [--site URL] [--credential NAME] [--config <json file> --config-path <dotted.path>]';
  if (positional.length !== 1) {
    console.error(usage);
    return 1;
  }
  let { site, credential } = flags;
  if (flags.config) {
    let cfg;
    try {
      cfg = JSON.parse(readFileSync(flags.config, 'utf8'));
    } catch (err) {
      console.error(`cannot read config ${flags.config}: ${err instanceof Error ? err.message : err}`);
      return 1;
    }
    const block = (flags['config-path'] ?? 'practices.jira').split('.').reduce((o, k) => o?.[k], cfg);
    site ??= block?.site;
    credential ??= block?.credential;
  }
  if (!site || !credential) {
    console.error(`site and credential are required (via flags or config).\n${usage}`);
    return 1;
  }
  const r = await syncPlan(positional[0], { site, credential });
  for (const c of r.created) console.log(`created ${c.key}  ${c.path}`);
  for (const k of r.updated) console.log(`updated ${k}`);
  for (const e of r.errors) console.error(`error: ${e}`);
  return r.errors.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
