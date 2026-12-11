import { GoogleGenerativeAI } from '@google/generative-ai';
import { buildCatalogAnswer, detectCatalogIntent } from './catalog.js';

export const DEFAULT_MODEL = 'gemini-3.6-flash';
export const CURRENT_YEAR = 2026;

export function isGeminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function getModel() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const modelName = process.env.GEMINI_MODEL?.trim() || DEFAULT_MODEL;
  return new GoogleGenerativeAI(apiKey).getGenerativeModel({ model: modelName }, { timeout: 45000 });
}

export function toCitations(rows) {
  return rows.map((r) => ({
    id: r.id,
    locationName: r.locationName,
    locationCode: r.locationCode,
    country: r.country,
    region: r.region,
    reasonCode: r.reasonCode,
    reasonLabel: r.reasonLabel,
    period: r.period,
    status: r.status,
    salesDiscrepancy: r.salesDiscrepancy,
    notes: r.notes,
  }));
}

export function buildSchema(rows) {
  const uniq = (key) => [...new Set(rows.map((r) => r[key]).filter(Boolean))];
  return {
    countries: uniq('country').sort(),
    regions: uniq('region').sort(),
    statuses: uniq('status').sort(),
    years: uniq('year').sort((a, b) => b - a),
    reasonCodes: uniq('reasonCode').map((code) => ({
      code,
      label: rows.find((r) => r.reasonCode === code)?.reasonLabel || code,
    })),
    currentYear: CURRENT_YEAR,
    rowCount: rows.length,
  };
}

export function applyFilters(rows, filters = {}) {
  return rows.filter((row) => {
    if (filters.country && row.country !== filters.country) return false;
    if (filters.region && row.region !== filters.region) return false;
    if (filters.status && row.status !== filters.status) return false;
    if (filters.year && row.year !== filters.year) return false;
    if (filters.salesDiscrepancy === true && !row.salesDiscrepancy) return false;
    if (filters.excludeRegion && row.region === filters.excludeRegion) return false;
    if (filters.excludeCountry && row.country === filters.excludeCountry) return false;
    if (Array.isArray(filters.reasonCodes) && filters.reasonCodes.length) {
      if (!filters.reasonCodes.includes(row.reasonCode)) return false;
    }
    if (Array.isArray(filters.keywords) && filters.keywords.length) {
      const hay = [
        row.id,
        row.locationName,
        row.locationCode,
        row.country,
        row.region,
        row.reasonLabel,
        row.notes,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!filters.keywords.some((kw) => hay.includes(String(kw).toLowerCase()))) {
        return false;
      }
    }
    return true;
  });
}

export function sanitizeFilters(raw, schema) {
  const filters = {};
  const validCodes = new Set(schema.reasonCodes.map((r) => r.code));

  if (raw?.country && schema.countries.includes(raw.country)) filters.country = raw.country;
  if (raw?.region && schema.regions.includes(raw.region)) filters.region = raw.region;
  if (raw?.status && schema.statuses.includes(raw.status)) filters.status = raw.status;
  if (raw?.year && schema.years.includes(raw.year)) filters.year = raw.year;
  if (raw?.salesDiscrepancy === true) filters.salesDiscrepancy = true;
  if (raw?.excludeRegion && schema.regions.includes(raw.excludeRegion)) {
    filters.excludeRegion = raw.excludeRegion;
  }
  if (raw?.excludeCountry && schema.countries.includes(raw.excludeCountry)) {
    filters.excludeCountry = raw.excludeCountry;
  }
  if (Array.isArray(raw?.reasonCodes)) {
    const codes = raw.reasonCodes.filter((c) => validCodes.has(c));
    if (codes.length) filters.reasonCodes = codes;
  }
  if (Array.isArray(raw?.keywords)) {
    const keywords = raw.keywords
      .map((k) => String(k).toLowerCase().trim())
      .filter((k) => k.length >= 2)
      .slice(0, 4);
    if (keywords.length) filters.keywords = keywords;
  }
  return filters;
}

function hasCriteria(filters) {
  return Object.keys(filters || {}).length > 0;
}

function refuse(message, intents = ['refuse']) {
  return {
    queryType: 'refuse',
    rows: [],
    summary: message,
    citations: [],
    appliedFilters: {},
    intents,
    mode: 'refuse',
    parseMode: 'refuse',
    confidence: 'high',
  };
}

function buildVerifiedTemplate(question, rows, filters) {
  if (!rows.length) {
    return `No Organic Growth rows matched your question using verified filters ${JSON.stringify(filters)}. Try broadening country, region, period, or reason.`;
  }
  const sample = rows
    .slice(0, 8)
    .map((r) => `• ${r.id} — ${r.locationName} (${r.country}, ${r.reasonLabel})`)
    .join('\n');
  const more = rows.length > 8 ? `\n…and ${rows.length - 8} more.` : '';
  return `Found ${rows.length} verified matching row(s) for: “${question.trim()}”.\n\n${sample}${more}\n\nOpen citations below to review on the grid.`;
}

async function summarizeVerified(model, question, rows, filters) {
  const context = rows.slice(0, 40).map((r) => ({
    id: r.id,
    locationName: r.locationName,
    country: r.country,
    region: r.region,
    reasonLabel: r.reasonLabel,
    period: r.period,
    status: r.status,
    salesDiscrepancy: r.salesDiscrepancy,
  }));

  const prompt = `Write a short business answer for Organic Growth Ask.

Question: "${question}"
Verified filters (backend-applied): ${JSON.stringify(filters)}
Verified matching rows (${rows.length} total — ONLY source of truth):
${JSON.stringify(context, null, 2)}

Rules:
- Use ONLY these verified rows. Never invent locations or IDs.
- Start with match count.
- Summarize key locations; cite IDs like OG-1001.
- If 0 rows, say no match and suggest broadening filters.
- Under 180 words.
- End with: "Open citations below to review on the grid."`;

  const result = await model.generateContent(prompt);
  const text = result.response.text()?.trim();
  if (!text) throw new Error('Empty summary');
  return text;
}

/**
 * Hardened ask path:
 * catalog → deterministic data
 * row search → Gemini filters → backend verify → grounded summary
 * unclear → refuse (no guessing)
 */
export async function resolveAskUnified(question, periodHint, allRows) {
  const catalogIntent = detectCatalogIntent(question, allRows);
  if (catalogIntent) {
    const catalog = buildCatalogAnswer(question, catalogIntent, allRows);
    return {
      queryType: 'catalog',
      rows: [],
      summary: catalog.summary,
      citations: catalog.citations,
      appliedFilters: catalog.appliedFilters,
      intents: ['catalog', catalogIntent.type],
      mode: 'catalog-verified',
      parseMode: 'catalog-deterministic',
      confidence: 'high',
    };
  }

  const schema = buildSchema(allRows);
  const model = getModel();

  const interpretPrompt = `You map Organic Growth questions to structured filters for a verified backend search.

Dataset schema (ONLY valid values):
${JSON.stringify(schema, null, 2)}

User question: "${question}"
Period hint: ${periodHint ? `"${periodHint}"` : 'none'}

Return ONLY JSON:
{
  "action": "filter" | "catalog" | "refuse",
  "catalogType": "regions" | "countries" | "reasonCodes" | null,
  "exclude": string or null,
  "filters": {
    "country": string or null,
    "region": string or null,
    "reasonCodes": string[] or null,
    "year": number or null,
    "status": string or null,
    "salesDiscrepancy": boolean or null,
    "excludeRegion": string or null,
    "excludeCountry": string or null,
    "keywords": string[] or null
  },
  "intents": string[],
  "confidence": "high" | "medium" | "low"
}

Rules:
- Prefer action "filter" for finding locations/rows.
- Prefer action "catalog" for "what values exist / available / except / besides".
- Prefer action "refuse" if outside Organic Growth OR confidence is low.
- NEVER invent countries/regions/codes not in schema.
- "this year" → year ${CURRENT_YEAR}; "last year" → year ${CURRENT_YEAR - 1}.
- Synonyms: shops/stores/outlets → browse; closed/shut → DISCONTINUED; M&A → MA_* codes if in schema.
- Regions/countries except X → action catalog.
- confidence low → action refuse.`;

  const interpretResult = await model.generateContent({
    contents: [{ role: 'user', parts: [{ text: interpretPrompt }] }],
    generationConfig: { responseMimeType: 'application/json' },
  });

  const interpretRaw = interpretResult.response.text()?.trim();
  if (!interpretRaw) throw new Error('Gemini returned empty interpretation');

  const interpreted = JSON.parse(interpretRaw);

  if (interpreted.action === 'refuse' || interpreted.confidence === 'low') {
    return refuse(
      'I can only answer Organic Growth questions that map clearly to this dataset (locations, regions, countries, reason codes, status, period, sales discrepancy). Please rephrase with those details.',
      ['refuse']
    );
  }

  if (interpreted.action === 'catalog') {
    const intent = {
      type: interpreted.catalogType || 'regions',
      exclude: interpreted.exclude || null,
      excludeField:
        interpreted.catalogType === 'countries'
          ? 'country'
          : interpreted.catalogType === 'reasonCodes'
            ? null
            : 'region',
    };
    const catalog = buildCatalogAnswer(question, intent, allRows);
    return {
      queryType: 'catalog',
      rows: [],
      summary: catalog.summary,
      citations: catalog.citations,
      appliedFilters: catalog.appliedFilters,
      intents: ['catalog', intent.type, ...(interpreted.intents || [])],
      mode: 'catalog-verified',
      parseMode: 'gemini-intent+catalog',
      confidence: interpreted.confidence || 'high',
    };
  }

  const filters = sanitizeFilters(interpreted.filters, schema);
  if (!hasCriteria(filters)) {
    return refuse(
      'I understood this as an Organic Growth question, but could not map it to clear filters. Try naming a country/region, reason (new concession, discontinued, M&A), status, or period.',
      ['unclear_filters']
    );
  }

  const verifiedRows = applyFilters(allRows, filters);

  let summary = buildVerifiedTemplate(question, verifiedRows, filters);
  let mode = 'verified-template';
  try {
    summary = await summarizeVerified(model, question, verifiedRows, filters);
    mode = 'verified-gemini';
  } catch (err) {
    console.warn('Verified summary failed, using template:', err.message);
  }

  return {
    queryType: 'rows',
    rows: verifiedRows,
    summary,
    citations: toCitations(verifiedRows),
    appliedFilters: filters,
    intents: Array.isArray(interpreted.intents) ? interpreted.intents.map(String) : [],
    mode,
    parseMode: 'gemini-intent+backend-verify',
    confidence: interpreted.confidence || 'medium',
  };
}

/** Offline: catalog only (no guessing). */
export function resolveAskFallback(question, allRows) {
  const catalogIntent = detectCatalogIntent(question, allRows);
  if (catalogIntent) {
    const catalog = buildCatalogAnswer(question, catalogIntent, allRows);
    return {
      queryType: 'catalog',
      rows: [],
      summary: catalog.summary,
      citations: catalog.citations,
      appliedFilters: catalog.appliedFilters,
      intents: ['catalog', catalogIntent.type],
      mode: 'catalog-verified',
      parseMode: 'catalog-deterministic',
      confidence: 'high',
    };
  }

  return refuse(
    'Gemini is required for free-form questions in this POC. Catalog questions (regions/countries) still work offline. Set GEMINI_API_KEY, or ask e.g. “what regions are available except Europe”.',
    ['offline_limited']
  );
}
