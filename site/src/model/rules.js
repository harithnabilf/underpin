/**
 * Rule-based provider: a policy over history and context, no LLM and no recorded answers.
 * Different data gives different tool calls, findings and plans.
 */
const PRICE_NAME = /(price|amount|cost|fee|total)/i;
const AMBIGUOUS_FALLBACK = ['grouped_integer'];

const last = (history, tool) => [...history].reverse().find((h) => h.tool === tool && h.output)?.output ?? null;
const act = (tool, args, thought) => ({ thought, action: 'tool', tool, args });
const finish = (result, thought) => ({ thought, action: 'finish', result });
const uniq = (list) => [...new Set(list)];
const n = (v) => Number(v).toLocaleString('en-US');
const plural = (count, one, many = `${one}s`) => `${n(count)} ${Number(count) === 1 ? one : many}`;

function dominantCurrency(shapes) {
  const votes = {};
  for (const s of shapes) {
    const code = /\b(RM|MYR|USD|SGD|JPY)\b/i.exec(s.shape)?.[1]?.toUpperCase();
    if (code) votes[code === 'RM' ? 'MYR' : code] = (votes[code === 'RM' ? 'MYR' : code] ?? 0) + Number(s.count);
  }
  return Object.entries(votes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'MYR';
}

function surveyor({ context, history }) {
  const schema = last(history, 'inspect_schema');
  if (!schema) return act('inspect_schema', {}, 'I need the column types and the primary key before I sample anything.');
  const texts = schema.columns.filter((c) => /char|text/i.test(c.type) && c.name !== schema.key);
  const column = (texts.find((c) => c.name === context.column) ?? texts.find((c) => PRICE_NAME.test(c.name)) ?? texts[0])?.name;
  if (!column) throw new Error('No text column to migrate');
  const limit = Math.min(context.sampleLimit ?? 2000, 5000);
  const profile = last(history, 'profile_column') ?? last(history, 'sample_rows');
  if (!profile) {
    return act('profile_column', { column, limit },
      `${column} is text in a table of ${plural(schema.rowCount, 'row')}, so I will profile the first ${n(limit)}.`);
  }
  const unread = profile.shapes.filter((s) => !s.candidates.length);
  const concerns = unread.slice(0, 8).map((s) => `${plural(s.count, 'row')} like "${s.example ?? 'null'}" match no known transform`);
  if (profile.sampled < schema.rowCount) concerns.unshift(`Only ${n(profile.sampled)} of ${plural(schema.rowCount, 'row')} sampled`);
  return finish({ column, key: schema.key, defaultCurrency: dominantCurrency(profile.shapes), concerns },
    `${plural(profile.shapes.length, 'shape')} in ${plural(profile.sampled, 'sampled row')}, and ${unread.length} of them match no transform.`);
}

function planner({ context, history }) {
  const listed = last(history, 'list_transforms');
  if (!listed) {
    return act('list_transforms', {}, context.findings?.length
      ? `The reviewer sent back ${plural(context.findings.length, 'finding')}, so I will check which transforms could cover them.`
      : 'I will look at the closed list of transforms before choosing any.');
  }
  const catalog = Array.isArray(listed) ? listed : listed.transforms;
  const ambiguous = new Set(catalog.filter((t) => t.ambiguous).map((t) => t.id));
  const known = new Set(catalog.map((t) => t.id));
  const previous = context.previousPlan;
  const isAmbiguous = (id) => ambiguous.has(id) || (!known.has(id) && AMBIGUOUS_FALLBACK.includes(id));

  // What evidence asks for: survey shapes, then reviewer findings on later rounds.
  const wants = new Map();
  const want = (id, example) => wants.set(id, [...(wants.get(id) ?? []), example].filter((e) => e !== null && e !== undefined));
  if (previous) {
    for (const f of context.findings ?? []) if (f.suggest) want(f.suggest, f.example);
  } else {
    for (const s of context.shapes ?? []) {
      const pick = s.candidates.find((id) => !isAmbiguous(id)) ?? s.candidates[0];
      if (pick) want(pick, s.example);
    }
  }
  const currency = context.defaultCurrency ?? 'MYR';
  const tested = new Map(history.filter((h) => h.tool === 'test_transform' && h.output).map((h) => [h.args.transform, h.output.results]));
  const next = [...wants.keys()].find((id) => known.has(id) && !tested.has(id));
  if (next) {
    const examples = uniq(wants.get(next)).slice(0, 8);
    return act('test_transform', { transform: next, examples, defaultCurrency: currency },
      `Testing ${next} on ${plural(examples.length, 'real example')}, starting with "${examples[0]}".`);
  }
  // A transform that read none of its own examples is not evidence based, so it is left out.
  const works = (id) => (tested.get(id) ?? []).some((r) => r.minor !== null && r.minor !== undefined);
  const good = [...wants.keys()].filter(works);
  const transforms = uniq([...(previous?.transforms ?? []), 'code_prefix', ...good.filter((id) => !isAmbiguous(id))]);
  const askHuman = uniq([...(previous?.askHuman ?? []), ...good.filter(isAmbiguous)]);
  const added = transforms.filter((id) => !(previous?.transforms ?? []).includes(id));
  const rationale = previous
    ? `Added ${added.join(', ') || 'no transform'} after review.${askHuman.length ? ` ${askHuman.join(', ')} can be read two ways, so a person decides.` : ''}`
    : `Covers the ${plural((context.shapes ?? []).filter((s) => s.candidates.length).length, 'readable shape')} in the survey with ${plural(transforms.length, 'transform')}.`;
  return finish({ transforms, defaultCurrency: currency, batchSize: context.batchSize ?? 500, askHuman, rationale },
    previous
      ? `Plan now has ${plural(transforms.length, 'transform')}, ${added.length} of them new, with ${plural(askHuman.length, 'question')} for a person.`
      : `${plural(transforms.length, 'transform')} cover every readable shape I was shown.`);
}

function reviewer({ context, history }) {
  const { transforms, defaultCurrency, askHuman = [] } = context.plan;
  const dry = last(history, 'dry_run_plan');
  if (!dry) {
    return act('dry_run_plan', { transforms, defaultCurrency },
      `The survey only sampled rows, so I will run all ${plural(transforms.length, 'transform')} over the whole table without writing.`);
  }
  const deps = last(history, 'check_dependents');
  if (!deps) {
    return act('check_dependents', {},
      `${n(dry.mapped)} of ${plural(dry.rows, 'row')} map and ${n(dry.unmapped)} do not; next I check what else depends on the old column.`);
  }
  const findings = dry.unmappedShapes.slice(0, 40).map((s) => {
    const suggest = s.candidates.find((id) => !transforms.includes(id)) ?? null;
    return { shape: s.shape, count: Number(s.count), example: s.example, suggest, needsHuman: AMBIGUOUS_FALLBACK.includes(suggest) };
  });
  const open = findings.filter((f) => f.suggest && !askHuman.includes(f.suggest));
  const openRows = open.reduce((sum, f) => sum + f.count, 0);
  const dependents = deps.dependents ?? [];
  const depNote = dependents.length ? ` ${plural(dependents.length, 'object')} depend on the old column.` : ' Nothing else depends on the old column.';
  if (open.length) {
    return finish({ verdict: 'reject', findings, note: `${plural(openRows, 'row')} would be left behind although a transform exists for them.${depNote}` },
      `Rejecting: the plan misses ${plural(openRows, 'row')} such as "${open[0].example}" that ${open[0].suggest} could read.`);
  }
  const stuck = findings.filter((f) => !f.suggest).reduce((sum, f) => sum + f.count, 0);
  return finish({ verdict: 'approve', findings, note: `${plural(stuck, 'row')} cannot be read by any transform and will be quarantined.${depNote}` },
    `Approving: ${n(dry.mapped)} of ${plural(dry.rows, 'row')} map, and ${n(stuck)} go to quarantine.`);
}

function verifier({ history }) {
  const v = last(history, 'verify_full');
  if (!v) return act('verify_full', {}, 'I will compare every row with its original text rather than trust the batch counts.');
  const note = `${plural(v.rows, 'row')} compared, ${n(v.drift)} differ, ${n(v.quarantined)} in quarantine.`;
  return v.drift > 0
    ? finish({ verdict: 'repair', driftIds: v.driftIds.map(Number).slice(0, 20), note }, `${plural(v.drift, 'row')} do not match the original text, starting with id ${v.driftIds[0]}.`)
    : finish({ verdict: 'pass', driftIds: [], note }, `All ${plural(v.rows, 'row')} agree with the original text, with ${n(v.quarantined)} in quarantine.`);
}

const POLICY = { surveyor, planner, reviewer, verifier };

export function createRules() {
  return {
    name: 'rules',
    label: 'Rule-based agents (no LLM)',
    live: false,
    async decide({ role, context = {}, history = [] }) {
      const policy = POLICY[typeof role === 'string' ? role : role?.name];
      if (!policy) throw new Error(`No rules for role ${role}`);
      return policy({ context, history });
    },
  };
}
