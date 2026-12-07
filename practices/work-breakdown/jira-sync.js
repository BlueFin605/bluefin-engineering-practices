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
 * Sync a plan.yaml to Jira: create items without a key, update items with one,
 * and write each new key back into the file as soon as it exists.
 * @param {string} planPath
 * @param {{site: string, credential: string, fetch?: typeof fetch, getAuth?: () => string | Promise<string>, humanOwner?: string, deadline?: number}} opts
 *   `humanOwner` names the human owner in tickets (default "human owner"). `deadline` (absolute `Date.now()` time):
 *   no item is started with less than one request timeout left; the result is then `deferred`.
 * @returns {Promise<{created: {path: string, key: string}[], updated: string[], errors: string[], deferred?: boolean}>}
 */
export async function syncPlan(planPath, { site, credential, fetch: f, getAuth, humanOwner = 'human owner', deadline }) {
  /** @type {{created: {path: string, key: string}[], updated: string[], errors: string[], deferred?: boolean}} */
  const result = { created: [], updated: [], errors: [] };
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
    if (t.owner === 'dean') text += `needs: ${humanOwner}.${t.after ? ` After: ${keyOfAfter(t.after)}.` : ''}\n\n`;
    text += t.description;
    if (t.files.length > 0) text += `\n\nFiles\n${t.files.map((/** @type {string} */ x) => `- \`${x}\``).join('\n')}`;
    text += `\n\nAcceptance\n${t.acceptance.map((/** @type {string} */ x) => `- ${x}`).join('\n')}`;
    return text;
  };

  const ordered = [
    { ref: epic, path: epic.path, yamlPath: epic.yamlPath, summary: plan.epic.title, text: () => `${plan.epic.description}\n\nSpec: ${plan.spec}`, type: 'Epic', extra: () => ({}), labels: () => labels },
    ...stories.map((x) => ({
      ref: x, path: x.path, yamlPath: x.yamlPath, summary: x.s.title, text: () => x.s.scope, type: 'Story', labels: () => labels,
      extra: () => ({ parent: { key: epic.key } }),
    })),
    ...[...tasks.filter((x) => x.t.owner !== 'dean'), ...tasks.filter((x) => x.t.owner === 'dean')].map((x) => ({
      ref: x, path: x.path, yamlPath: x.yamlPath, summary: x.t.title, text: () => taskDescription(x.t), type: 'Subtask',
      labels: () => (x.t.owner === 'dean' ? [...labels, 'dean'] : labels),
      extra: () => ({ parent: { key: x.story.key } }),
    })),
  ];

  for (const item of ordered) {
    if (deadline !== undefined && deadline - Date.now() < DEFAULT_REQUEST_TIMEOUT_MS + 1000) {
      result.deferred = true;
      break;
    }
    const description = toAdf(item.text());
    try {
      if (item.ref.key) {
        await client.updateIssue(item.ref.key, { summary: item.summary, description });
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
        writeFileSync(planPath, doc.toString());
        result.created.push({ path: item.path, key: created.key });
      }
    } catch (err) {
      result.errors.push(`${item.path} (${item.summary}): ${err instanceof Error ? err.message : String(err)}`);
      break;
    }
  }
  return result;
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
