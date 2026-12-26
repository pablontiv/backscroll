import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import defaults from './routing.json' with { type: 'json' };
import { EXIT, KitError, options, requireThat } from './runtime.mjs';

export const record = value => value && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[\w][\w.:-]*$/.test(value);
export const pause = message => new KitError(EXIT.unavailable, `Routing paused: ${message}. Escalate to Pones.`);
const piRoles = Object.freeze({ implementation: 'IMPL', probe_author: 'PROBE_AUTHOR', repair: 'REPAIR',
  qa: 'QA', rca: 'RCA', escalation: 'ESCALATION' });
const efforts = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const isPiRole = role => Object.hasOwn(piRoles, role);
const own = (object, key) => Object.hasOwn(object ?? {}, key) ? object[key] : undefined;

function findLane(project) {
  for (let dir = resolve(project); ; dir = dirname(dir)) {
    const file = join(dir, '.dagu', 'lane.env');
    if (existsSync(file)) return { dir, env: parseEnv(readFileSync(file, 'utf8')) };
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) return { dir: project, env: {} };
  }
}

export function loadRouting(project = process.cwd(), env = undefined) {
  try {
    if (env === undefined) ({ dir: project, env } = findLane(project));
    const config = env.ROUTING_CONFIG
      ? JSON.parse(readFileSync(resolve(project, env.ROUTING_CONFIG), 'utf8')) : defaults;
    const { providers, targets, pools } = config;
    if (![providers, targets, pools].every(record)) throw new Error('expected providers, targets and pools');
    const families = new Map();
    for (const [provider, entry] of Object.entries(providers)) {
      if (!record(entry) || !Array.isArray(entry.instances) || !entry.instances.length ||
          (entry.aliases !== undefined && !Array.isArray(entry.aliases))) throw new Error(`invalid provider ${provider}`);
      for (const name of new Set([provider, ...entry.instances, ...entry.aliases ?? [], ...entry.pi ? [entry.pi] : []])) {
        if (!id(name) || families.has(name)) throw new Error(`invalid or duplicate provider alias ${name}`);
        families.set(name, provider);
      }
    }
    for (const [name, target] of Object.entries(targets)) {
      const provider = families.get(target?.instanceId);
      if (!id(name) || !own(providers, provider)?.instances.includes(target?.instanceId) || !id(target.model) ||
          (target.piProvider !== undefined && families.get(target.piProvider) !== provider) ||
          !record(target.options) || !Object.keys(target.options).length ||
          !Object.entries(target.options).every(([key, value]) => id(key) && id(value))) throw new Error(`invalid target ${name}`);
    }
    for (const [role, pool] of Object.entries(pools)) {
      if (!id(role) || !Array.isArray(pool) || !pool.every(name => own(targets, name))) throw new Error(`invalid pool ${role}`);
    }
    const family = name => {
      if (!name) return undefined;
      const provider = families.get(name);
      if (!provider) throw pause(`unknown provider ${name}`);
      return provider;
    };
    return { providers, targets, pools, env, family };
  } catch (error) {
    throw pause(`cannot load routing config (${error.code ?? error.message})`);
  }
}

const piProviderFor = (routing, target) => target.piProvider ?? routing.providers[routing.family(target.instanceId)].pi;
const escalationModel = 'anthropic/claude-fable-5-2';

// Central technical RCA supplies just the shared escalation target to older
// lane tables. An explicit pool (including []) is authoritative. The lane's
// provider table must still admit the shared instance; do not merge providers.
export function resolveEscalationRoute(config) {
  const routing = loadRouting(config.root, config.env);
  const [name] = defaults.pools.escalation;
  const target = defaults.targets[name];
  const implicit = !Object.hasOwn(routing.pools, 'escalation') &&
    Object.values(routing.providers).some(provider => provider.pi === 'anthropic' && provider.instances.includes(target.instanceId))
    ? target : undefined;
  return selectRoute(routing, 'escalation', { parent: routing.env.ROUTING_PARENT_PROVIDER, transport: 'pi' }, implicit);
}

function preferred(routing, pool, override, transport) {
  const parts = override.split('/');
  if (parts.length > 2 || !parts.every(id)) throw pause(`invalid model override ${override}`);
  const model = parts.at(-1);
  const provider = parts.length === 2 ? routing.family(parts[0]) : undefined;
  const known = [...Object.values(routing.targets), ...pool].filter(target => target.model === model &&
    (!provider || routing.family(target.instanceId) === provider));
  const families = new Set(known.map(target => routing.family(target.instanceId)));
  if (families.size !== 1) throw pause(`unknown or ambiguous model override ${override}`);
  const family = [...families][0];
  const template = pool.find(target => routing.family(target.instanceId) === family && target.model === model) ??
    pool.find(target => routing.family(target.instanceId) === family);
  if (!template) throw pause(`model override requires a ${family} target in the role pool`);
  if (transport === 'pi') {
    const providers = new Set(known.map(target => piProviderFor(routing, target)).filter(Boolean));
    if (providers.has(parts[0])) return { ...template, model, piProvider: parts[0] };
    if (providers.size !== 1) throw pause(`no unambiguous Pi provider for model override ${override}`);
    return { ...template, model, piProvider: [...providers][0] };
  }
  return { ...template, model };
}

function roleSelection(routing, role) {
  const prefix = own(piRoles, role);
  const probe = role === 'probe_author' || role === 'repair';
  const model = prefix && routing.env[`${prefix}_MODEL`];
  const effort = prefix && routing.env[`${prefix}_EFFORT`];
  return {
    model: model || (probe ? routing.env.IMPL_MODEL : undefined),
    effort: effort || (probe && !model ? routing.env.IMPL_EFFORT : undefined),
    pool: own(routing.pools, role) ?? (probe ? own(routing.pools, 'implementation') : undefined),
  };
}

/** @typedef {{parent?: string, implementers?: string[], transport?: 't3' | 'pi', instanceIds?: ReadonlySet<string>}} RouteContext */
/** @param {RouteContext} [context] */
export function resolveRoute(routing, role, context = {}) {
  return selectRoute(routing, role, context);
}

/** @param {RouteContext} context */
function selectRoute(routing, role, context, implicit = undefined) {
  const { parent, implementers = [], transport = 't3', instanceIds } = context;
  const excluded = new Set([parent, ...implementers].map(routing.family).filter(Boolean));
  const selection = roleSelection(routing, role);
  const pool = selection.pool?.map(name => routing.targets[name]) ?? (implicit ? [implicit] : []);
  const unifiedT3 = transport === 't3' && routing.env.ROUTING_T3_UNIFIED === '1';
  const override = selection.model;
  const preference = override ? preferred(routing, pool, override, transport) : undefined;
  // Lane model overrides are exact for Pi and legacy T3. In unified T3,
  // independence wins when the preferred family has already participated.
  const candidates = preference && !(unifiedT3 && excluded.has(routing.family(preference.instanceId))) ? [preference] : pool;
  const defaultEffort = role === 'qa' ? 'high' : 'medium';
  if (transport === 'pi' && selection.effort && !efforts.has(selection.effort)) throw pause(`invalid ${role} effort ${selection.effort}`);
  for (const target of candidates) {
    const provider = routing.family(target.instanceId);
    const piProvider = piProviderFor(routing, target);
    const piModel = piProvider ? `${piProvider}/${target.model}` : undefined;
    if (role === 'escalation' && piModel !== escalationModel) continue;
    const instanceId = unifiedT3 ? own(defaults.unifiedT3Instances, provider) : target.instanceId;
    if (excluded.has(provider) || (transport === 'pi' && !piProvider) ||
        !instanceId || (unifiedT3 && !routing.providers[provider].instances.includes(instanceId)) ||
        (instanceIds && !instanceIds.has(instanceId))) continue;
    const piEffort = selection.effort || (role === 'escalation' ? target.options.effort : undefined) || defaultEffort;
    if (transport === 'pi' && !efforts.has(piEffort)) throw pause(`invalid ${role} effort ${piEffort}`);
    return { ...target, instanceId, provider, piModel, piEffort };
  }
  throw pause(`no eligible ${role} provider (${transport}; excludes ${[...excluded].join(', ') || 'none'}${override ? `; explicit model ${override}` : ''})`);
}

// These are the models assigned to content authors, including anyone who
// repaired the content. Aliases and different models do not confer independence.
export function independentReviewRoute(routing, authorModels) {
  if (!authorModels.length) throw pause('missing review author provider');
  const implementers = authorModels.map(model => {
    if (typeof model !== 'string' || !/^[^/]+\/[^/]+$/.test(model)) throw pause('missing review author provider');
    return model.split('/')[0];
  });
  return resolveRoute(routing, 'qa', { parent: routing.env.ROUTING_PARENT_PROVIDER, implementers, transport: 'pi' });
}

export function deliveryRoutes(config) {
  const routing = loadRouting(config.root, config.env);
  const parent = routing.env.ROUTING_PARENT_PROVIDER;
  const impl = resolveRoute(routing, 'implementation', { parent, transport: 'pi' });
  const qa = independentReviewRoute(routing, [impl.piModel]);
  return { impl_model: impl.piModel, qa_model: qa.piModel };
}

export function route(args) {
  const { values } = options(args, { project: { type: 'string' }, role: { type: 'string' },
    parent: { type: 'string' }, implementer: { type: 'string', multiple: true } });
  requireThat(values.role && values.parent, 'route --role ROLE --parent PROVIDER [--implementer PROVIDER] [--project DIR]');
  const routing = loadRouting(values.project ?? process.cwd());
  const implementers = Array.isArray(values.implementer) ? values.implementer : (values.role === 'qa'
    ? [resolveRoute(routing, 'implementation', { parent: values.parent }).provider] : []);
  const { instanceId, model, options: targetOptions, provider } = resolveRoute(routing, values.role, { parent: values.parent, implementers });
  console.log(JSON.stringify({ provider, instanceId, model, options: targetOptions }));
}
