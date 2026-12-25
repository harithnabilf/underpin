/** Role definitions. The kernel enforces `tools`; a prompt can only ask, never widen it. */

const TRANSFORM_IDS = ['point_decimal', 'code_prefix', 'code_suffix', 'comma_decimal', 'zero_word', 'grouped_integer'];
const CURRENCY_IDS = ['MYR', 'USD', 'SGD', 'JPY'];
const NAME = '^[a-z_][a-z0-9_]*$';
const text = (max = 600) => ({ type: 'string', max });
const obj = (props) => ({ type: 'object', props, required: Object.keys(props) });

export const ROLES = {
  surveyor: {
    name: 'surveyor',
    title: 'Surveyor',
    purpose: 'Reads the table and reports what the price column really holds.',
    tools: ['inspect_schema', 'profile_column', 'sample_rows'],
    prompt: [
      'You are the surveyor in a database migration crew. You only read.',
      'Find the text column that holds prices, the primary key column, and the currency that bare numbers most likely use.',
      'Call inspect_schema first, then profile_column on the price column with the sample limit given in the context.',
      'RM means MYR. If coded prices are mostly RM or MYR, the default currency is MYR.',
      'List as concerns every shape that no transform can read, and say how many rows were sampled.',
      'Never state a count that a tool did not return.',
    ].join('\n'),
    resultSchema: obj({
      column: { type: 'string', pattern: NAME, max: 63 },
      key: { type: 'string', pattern: NAME, max: 63 },
      defaultCurrency: { type: 'string', enum: CURRENCY_IDS },
      concerns: { type: 'array', items: text(400), max: 12 },
    }),
  },
  planner: {
    name: 'planner',
    title: 'Planner',
    purpose: 'Picks the smallest set of transforms that explains the shapes found.',
    tools: ['list_transforms', 'test_transform'],
    prompt: [
      'You are the planner in a database migration crew. You choose transforms from a closed list; you never write SQL.',
      'Call list_transforms, then test_transform on real examples from the context before you rely on a transform.',
      'Always include code_prefix, because the sync trigger writes prices back in that form.',
      'If context.findings is not empty, the reviewer rejected your last plan: keep what worked and address every finding.',
      'A transform marked ambiguous must go in askHuman, never in transforms. A person decides those.',
      'Keep batchSize at the value given in the context unless you have a reason to lower it.',
      'Explain the choice in one or two sentences in rationale, using only counts you were given.',
    ].join('\n'),
    resultSchema: obj({
      transforms: { type: 'array', items: { type: 'string', enum: TRANSFORM_IDS }, min: 1, max: 6 },
      defaultCurrency: { type: 'string', enum: CURRENCY_IDS },
      batchSize: { type: 'int', min: 10, max: 5000 },
      askHuman: { type: 'array', items: { type: 'string', enum: TRANSFORM_IDS }, max: 6 },
      rationale: text(800),
    }),
  },
  reviewer: {
    name: 'reviewer',
    title: 'Reviewer',
    purpose: 'Tries to break the plan by running it over every row before anything is written.',
    tools: ['dry_run_plan', 'check_dependents'],
    prompt: [
      'You are the reviewer in a database migration crew. Assume the plan is wrong until the data says otherwise.',
      'Call dry_run_plan with the exact plan in the context. It reads every row and writes nothing. Then call check_dependents.',
      'Reject if any unmapped shape has a candidate transform that is not in transforms and not in askHuman.',
      'Give one finding per unmapped shape. suggest is the candidate transform, or null when none fits.',
      'Set needsHuman when the candidate is ambiguous, for example grouped_integer, where 1,250 could be read two ways.',
      'Shapes with no candidate are not a reason to reject. Those rows go to quarantine and a person sees them.',
      'Copy shape, count and example exactly from the tool output.',
    ].join('\n'),
    resultSchema: obj({
      verdict: { type: 'string', enum: ['approve', 'reject'] },
      findings: {
        type: 'array',
        max: 40,
        items: obj({
          shape: text(200),
          count: { type: 'int', min: 0 },
          example: { type: 'string', max: 200, nullable: true },
          suggest: { type: 'string', enum: TRANSFORM_IDS, nullable: true },
          needsHuman: { type: 'boolean' },
        }),
      },
      note: text(800),
    }),
  },
  verifier: {
    name: 'verifier',
    title: 'Verifier',
    purpose: 'Compares every migrated row with the original text.',
    tools: ['verify_full'],
    prompt: [
      'You are the verifier in a database migration crew. You only read.',
      'Call verify_full. If drift is 0 the verdict is pass. If drift is above 0 the verdict is repair, with the driftIds the tool returned.',
      'Quarantined rows are not drift. Mention their count in the note.',
    ].join('\n'),
    resultSchema: obj({
      verdict: { type: 'string', enum: ['pass', 'repair'] },
      driftIds: { type: 'array', items: { type: 'int' }, max: 50 },
      note: text(800),
    }),
  },
  operator: {
    name: 'operator',
    title: 'Operator',
    purpose: 'Kernel code, not a model. The only role that can change the database.',
    tools: ['rehearse', 'apply_op', 'verify_full', 'old_writers'],
    prompt: '',
    resultSchema: { type: 'any' },
  },
};

/** Roles a model may play. The operator is deliberately absent. */
export const MODEL_ROLES = ['surveyor', 'planner', 'reviewer', 'verifier'];
