import { FunctionCallingMode, GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import {
  CURRENT_YEAR,
  DEFAULT_MODEL,
  applyFilters,
  buildSchema,
  sanitizeFilters,
  toCitations,
} from './unified-ask.js';

// Free-tier quotas are per model, so several fallbacks keep the demo running.
const DEFAULT_FALLBACK_MODELS = ['gemini-3.5-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
const MAX_TOOL_ROUNDS = 6;
const REQUEST_TIMEOUT_MS = 30000;
const RETRY_DELAYS_MS = [1500];
const MAX_ROWS_PER_SEARCH = 30;
const MAX_CITATIONS = 20;
const GROUP_FIELDS = ['region', 'country', 'status', 'reasonCode', 'year', 'period'];

const filterSchema = {
  type: SchemaType.OBJECT,
  description:
    'Optional filters. Use only values from the dataset schema. Omit a key to not filter on it.',
  properties: {
    country: { type: SchemaType.STRING },
    region: { type: SchemaType.STRING },
    status: { type: SchemaType.STRING },
    year: { type: SchemaType.INTEGER },
    salesDiscrepancy: {
      type: SchemaType.BOOLEAN,
      description: 'true = only rows with a sales discrepancy',
    },
    excludeRegion: { type: SchemaType.STRING },
    excludeCountry: { type: SchemaType.STRING },
    reasonCodes: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
    keywords: {
      type: SchemaType.ARRAY,
      items: { type: SchemaType.STRING },
      description: 'Free-text match on location name, code, id and notes (max 4).',
    },
  },
};

const TOOL_DECLARATIONS = [
  {
    name: 'search_rows',
    description:
      'Search verified Organic Growth rows with filters. Returns total match count and up to 30 rows.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: { filters: filterSchema },
      required: ['filters'],
    },
  },
  {
    name: 'count_by',
    description:
      'Count verified rows grouped by a field (optionally filtered). Use for rankings, "which has most", and comparisons.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        field: { type: SchemaType.STRING, enum: GROUP_FIELDS },
        filters: filterSchema,
      },
      required: ['field'],
    },
  },
  {
    name: 'get_rows',
    description: 'Get full details (including notes) for specific row IDs like OG-1001. Max 10 IDs.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        ids: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
      },
      required: ['ids'],
    },
  },
  {
    name: 'ask_user',
    description:
      'Ask the user ONE short clarifying question when the request is ambiguous in a way that changes the result. Ends the turn.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: { question: { type: SchemaType.STRING } },
      required: ['question'],
    },
  },
  {
    name: 'final_answer',
    description: 'Return the final grounded answer. Ends the turn.',
    parameters: {
      type: SchemaType.OBJECT,
      properties: {
        answerType: { type: SchemaType.STRING, enum: ['answer', 'refuse'] },
        summary: { type: SchemaType.STRING },
        citedIds: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
        confidence: { type: SchemaType.STRING, enum: ['high', 'medium', 'low'] },
      },
      required: ['answerType', 'summary', 'citedIds'],
    },
  },
];

function buildSystemPrompt(schema) {
  return `You are the Organic Growth (OG) Ask agent for Location Management (AI-014).
You answer questions about the Organic Growth dataset ONLY by calling tools. Tools run on verified backend data; you have no other data source.

Dataset schema (the ONLY valid filter values):
${JSON.stringify(schema, null, 2)}

How to work:
- Plan the steps the question needs. Comparisons need one search or count per group. "Which has most / least / ranking" -> count_by. A specific ID -> get_rows.
- If a search returns 0 rows, you may retry ONCE with one relaxed filter. Keep the main subject (the reason code / topic) and relax the narrowest qualifier instead: drop year, status or keyword, or widen country to its region or all countries. The answer must say clearly that the original search had no match and what was relaxed. Cite only rows from the relaxed search you report.
- If a tool result lists ignoredFilters, correct the value using the schema and retry.
- If the question is ambiguous in a way that changes the result (e.g. "pending" could be several statuses, or no clear subject), call ask_user with one short question that offers options from the schema. Do not ask when a reasonable reading exists.
- If the question is not about Organic Growth data, call final_answer with answerType "refuse" and a one-line explanation.
- "this year" = ${CURRENT_YEAR}; "last year" = ${CURRENT_YEAR - 1}. shops/stores/outlets = locations; closed/shut = DISCONTINUED; M&A = MA_* reason codes.
- You have at most ${MAX_TOOL_ROUNDS} tool rounds.

final_answer rules:
- Use ONLY facts from tool results. Never invent locations, IDs or counts.
- Start with the direct answer (count, comparison or ranking).
- Cite supporting IDs like OG-1001 in the text and list them in citedIds (max ${MAX_CITATIONS}).
- Under 180 words, plain business language; short bullets are fine.
- End with: "Open citations below to review on the grid."`;
}

function buildUserPrompt(question, periodHint, followUp) {
  const lines = [];
  if (followUp?.question && followUp?.clarification) {
    lines.push(
      'This message replies to your clarifying question.',
      `Original question: "${followUp.question}"`,
      `You asked: "${followUp.clarification}"`,
      `User reply: "${question}"`
    );
  } else {
    lines.push(`Question: "${question}"`);
  }
  lines.push(`Period hint: ${periodHint ? `"${periodHint}"` : 'none'}`);
  return lines.join('\n');
}

function compactRow(r) {
  return {
    id: r.id,
    locationName: r.locationName,
    country: r.country,
    region: r.region,
    reasonCode: r.reasonCode,
    period: r.period,
    status: r.status,
    salesDiscrepancy: r.salesDiscrepancy,
  };
}

function cleanFilters(raw, schema) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const normalized = { ...input };
  if (normalized.year != null) normalized.year = Number(normalized.year);
  const filters = sanitizeFilters(normalized, schema);

  const ignored = {};
  for (const [key, value] of Object.entries(input)) {
    if (value == null || (Array.isArray(value) && !value.length)) continue;
    const kept = filters[key];
    if (kept === undefined || (Array.isArray(value) && kept.length < value.length)) {
      ignored[key] = value;
    }
  }
  return { filters, ignored };
}

function describeFilters(filters, schema) {
  const labelFor = (code) => schema.reasonCodes.find((r) => r.code === code)?.label || code;
  const parts = [];
  if (filters.country) parts.push(filters.country);
  if (filters.region) parts.push(filters.region);
  if (filters.excludeRegion) parts.push(`not ${filters.excludeRegion}`);
  if (filters.excludeCountry) parts.push(`not ${filters.excludeCountry}`);
  if (filters.reasonCodes) parts.push(filters.reasonCodes.map(labelFor).join(' / '));
  if (filters.year) parts.push(String(filters.year));
  if (filters.status) parts.push(filters.status);
  if (filters.salesDiscrepancy) parts.push('sales discrepancy');
  if (filters.keywords) parts.push(filters.keywords.map((k) => `"${k}"`).join(', '));
  return parts.length ? parts.join(' · ') : 'all rows';
}

function runSearch(args, ctx) {
  const { filters, ignored } = cleanFilters(args?.filters, ctx.schema);
  const rows = applyFilters(ctx.rows, filters);
  rows.forEach((r) => ctx.seen.add(r.id));
  ctx.lastFilters = filters;

  const ignoredNote = Object.keys(ignored).length ? ` (ignored invalid: ${Object.keys(ignored).join(', ')})` : '';
  return {
    label: `Searched ${describeFilters(filters, ctx.schema)} → ${rows.length} row(s)${ignoredNote}`,
    response: {
      totalMatches: rows.length,
      appliedFilters: filters,
      ignoredFilters: ignored,
      rows: rows.slice(0, MAX_ROWS_PER_SEARCH).map(compactRow),
      truncated: rows.length > MAX_ROWS_PER_SEARCH,
    },
  };
}

function runCount(args, ctx) {
  const field = GROUP_FIELDS.includes(args?.field) ? args.field : null;
  if (!field) {
    return {
      label: `Count rejected: unknown field "${args?.field}"`,
      response: { error: `field must be one of ${GROUP_FIELDS.join(', ')}` },
    };
  }

  const { filters, ignored } = cleanFilters(args?.filters, ctx.schema);
  const rows = applyFilters(ctx.rows, filters);
  const groups = new Map();
  for (const r of rows) {
    const key = r[field];
    if (!groups.has(key)) groups.set(key, { value: key, count: 0, sampleIds: [] });
    const g = groups.get(key);
    g.count += 1;
    if (g.sampleIds.length < 3) {
      g.sampleIds.push(r.id);
      ctx.seen.add(r.id);
    }
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count);
  ctx.lastFilters = filters;

  const top = sorted
    .slice(0, 4)
    .map((g) => `${g.value} ${g.count}`)
    .join(', ');
  return {
    label: `Counted ${describeFilters(filters, ctx.schema)} by ${field} → ${top || 'no rows'}`,
    response: { field, totalRows: rows.length, appliedFilters: filters, ignoredFilters: ignored, groups: sorted },
  };
}

function runGetRows(args, ctx) {
  const ids = Array.isArray(args?.ids) ? [...new Set(args.ids.map((id) => String(id).toUpperCase().trim()))].slice(0, 10) : [];
  const found = ids.map((id) => ctx.byId.get(id)).filter(Boolean);
  found.forEach((r) => ctx.seen.add(r.id));
  const notFound = ids.filter((id) => !ctx.byId.has(id));
  return {
    label: `Looked up ${ids.join(', ') || 'no IDs'} → ${found.length} found`,
    response: { rows: found.map((r) => ({ ...compactRow(r), reasonLabel: r.reasonLabel, notes: r.notes })), notFound },
  };
}

function runTool(name, args, ctx) {
  if (name === 'search_rows') return runSearch(args, ctx);
  if (name === 'count_by') return runCount(args, ctx);
  if (name === 'get_rows') return runGetRows(args, ctx);
  return { label: `Unknown tool ${name}`, response: { error: `Unknown tool ${name}` } };
}

function finishClarify(call, steps) {
  const question = String(call.args?.question || '').trim() || 'Could you add a bit more detail?';
  steps.push({ step: steps.length + 1, tool: 'ask_user', label: 'Asked you to clarify' });
  return {
    queryType: 'clarify',
    rows: [],
    summary: question,
    citations: [],
    appliedFilters: {},
    intents: ['agent', 'clarify'],
    mode: 'agent-clarify',
    parseMode: 'agent-tool-loop',
    confidence: 'medium',
    steps,
    verification: { verifiedCitations: 0, droppedCitations: [], unverifiedMentions: [] },
  };
}

function finishAnswer(call, ctx, steps) {
  const args = call.args || {};
  const refused = args.answerType === 'refuse';
  let summary = String(args.summary || '').trim();

  const cited = Array.isArray(args.citedIds) ? args.citedIds.map((id) => String(id).toUpperCase().trim()) : [];
  const mentioned = summary.match(/OG-\d+/gi)?.map((id) => id.toUpperCase()) || [];
  const candidates = [...new Set([...cited, ...mentioned])];

  const verifiedIds = candidates.filter((id) => ctx.seen.has(id) && ctx.byId.has(id)).slice(0, MAX_CITATIONS);
  const droppedCitations = cited.filter((id) => !verifiedIds.includes(id));
  const unverifiedMentions = [...new Set(mentioned.filter((id) => !ctx.seen.has(id)))];

  if (unverifiedMentions.length) {
    summary += `\n\nVerification note: ${unverifiedMentions.join(', ')} were not returned by any search step, so they are not cited.`;
  }

  const verifiedRows = refused ? [] : verifiedIds.map((id) => ctx.byId.get(id));
  steps.push({ step: steps.length + 1, tool: 'final_answer', label: `Wrote answer · ${verifiedRows.length} verified citation(s)` });

  return {
    queryType: refused ? 'refuse' : 'rows',
    rows: verifiedRows,
    summary,
    citations: toCitations(verifiedRows),
    appliedFilters: ctx.lastFilters || {},
    intents: ['agent', ...new Set(steps.map((s) => s.tool).filter((t) => t !== 'final_answer'))],
    mode: refused ? 'agent-refuse' : 'agent-gemini',
    parseMode: 'agent-tool-loop',
    confidence: args.confidence || 'medium',
    steps,
    verification: { verifiedCitations: verifiedRows.length, droppedCitations, unverifiedMentions },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generateWithRetry(model, contents) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { response } = await model.generateContent({ contents });
      const modelTurn = response.candidates?.[0]?.content;
      if (!modelTurn) throw new Error('Agent got an empty model response');
      contents.push({ ...modelTurn, role: 'model' });
      return response;
    } catch (err) {
      if (err?.status !== 503 || attempt >= RETRY_DELAYS_MS.length) throw err;
      await sleep(RETRY_DELAYS_MS[attempt]);
    }
  }
}

function isModelUnavailable(err) {
  return [404, 429, 503].includes(err?.status) || /aborted|timed? ?out/i.test(err?.message || '');
}

/**
 * Agent path: Gemini plans and calls read-only tools in a loop,
 * the backend runs every tool on verified rows and checks citations.
 * If a model is overloaded or out of quota, the whole run is retried on the next fallback model.
 */
export async function resolveAskAgent(question, options = {}, allRows) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');

  const primary = process.env.OG_AGENT_MODEL?.trim() || process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  const fallbacks = process.env.OG_AGENT_FALLBACK_MODELS?.split(',').map((m) => m.trim()).filter(Boolean);
  const models = [...new Set([primary, ...(fallbacks?.length ? fallbacks : DEFAULT_FALLBACK_MODELS)])];

  for (let i = 0; i < models.length; i++) {
    try {
      const result = await runAgent(apiKey, models[i], question, options, allRows);
      return { ...result, agentModel: models[i] };
    } catch (err) {
      const hasNext = i < models.length - 1;
      if (!hasNext || !isModelUnavailable(err)) throw err;
      console.warn(`Agent model ${models[i]} unavailable (${err.message.slice(0, 80)}), trying ${models[i + 1]}`);
    }
  }
}

async function runAgent(apiKey, modelName, question, { periodHint, followUp } = {}, allRows) {
  const schema = buildSchema(allRows);
  const ctx = {
    rows: allRows,
    schema,
    seen: new Set(),
    byId: new Map(allRows.map((r) => [r.id, r])),
    lastFilters: null,
  };

  const model = new GoogleGenerativeAI(apiKey).getGenerativeModel(
    {
      model: modelName,
      systemInstruction: buildSystemPrompt(schema),
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
      toolConfig: { functionCallingConfig: { mode: FunctionCallingMode.ANY } },
    },
    { timeout: REQUEST_TIMEOUT_MS }
  );

  // History is kept manually: the SDK chat sends tool results with role "function",
  // which current Gemini models reject. Model turns are pushed back unchanged so
  // thought signatures on function calls are preserved.
  const contents = [{ role: 'user', parts: [{ text: buildUserPrompt(question, periodHint, followUp) }] }];
  const steps = [];
  let response = await generateWithRetry(model, contents);

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
    const calls = response.functionCalls() || [];
    if (!calls.length) throw new Error('Agent returned no tool call');

    const clarify = calls.find((c) => c.name === 'ask_user');
    if (clarify) return finishClarify(clarify, steps);
    const final = calls.find((c) => c.name === 'final_answer');
    if (final) return finishAnswer(final, ctx, steps);

    const lastRound = round === MAX_TOOL_ROUNDS;
    const parts = calls.map((call) => {
      const out = runTool(call.name, call.args, ctx);
      steps.push({ step: steps.length + 1, tool: call.name, label: out.label });
      const payload = lastRound
        ? { ...out.response, notice: 'Step limit reached. Call final_answer now using the results you have.' }
        : out.response;
      return { functionResponse: { name: call.name, response: payload } };
    });

    contents.push({ role: 'user', parts });
    response = await generateWithRetry(model, contents);
  }

  const calls = response.functionCalls() || [];
  const final = calls.find((c) => c.name === 'final_answer');
  if (final) return finishAnswer(final, ctx, steps);
  throw new Error('Agent exceeded step limit without a final answer');
}
