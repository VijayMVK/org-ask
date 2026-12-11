/**
 * Catalog / metadata questions — about what's in the dataset, not row filters.
 * e.g. "what regions are available except Europe?"
 */

export function detectCatalogIntent(question, rows) {
  const q = (question || '').toLowerCase().trim();
  if (!q) return null;

  const asksAboutRegions =
    /\bregions?\b/.test(q) &&
    (/available|exist|what|which|list|show|other|else|besides|except|excluding|not/.test(q) ||
      /other than/.test(q));

  const asksAboutCountries =
    /\bcountries\b/.test(q) &&
    (/available|exist|what|which|list|show|other|else|besides|except/.test(q) ||
      /other than/.test(q));

  const asksAboutReasons =
    /reason\s*codes?|reason\s*types?/.test(q) &&
    /available|exist|what|which|list/.test(q);

  if (!asksAboutRegions && !asksAboutCountries && !asksAboutReasons) {
    return null;
  }

  const intent = {
    type: asksAboutRegions ? 'regions' : asksAboutCountries ? 'countries' : 'reasonCodes',
    exclude: null,
  };

  const regions = [...new Set(rows.map((r) => r.region).filter(Boolean))];
  const countries = [...new Set(rows.map((r) => r.country).filter(Boolean))];

  if (/except|besides|other than|excluding|not including|outside/.test(q)) {
    for (const region of regions.sort((a, b) => b.length - a.length)) {
      if (q.includes(region.toLowerCase())) {
        intent.exclude = region;
        intent.excludeField = 'region';
        break;
      }
    }
    if (!intent.exclude) {
      for (const country of countries.sort((a, b) => b.length - a.length)) {
        if (q.includes(country.toLowerCase())) {
          intent.exclude = country;
          intent.excludeField = 'country';
          break;
        }
      }
    }
  }

  return intent;
}

export function buildCatalogAnswer(question, intent, rows) {
  if (intent.type === 'regions') {
    return answerRegions(intent, rows);
  }
  if (intent.type === 'countries') {
    return answerCountries(intent, rows);
  }
  return answerReasonCodes(rows);
}

function answerRegions(intent, rows) {
  const counts = countBy(rows, 'region');
  let regions = Object.keys(counts).sort();

  if (intent.exclude && intent.excludeField === 'region') {
    regions = regions.filter((r) => r !== intent.exclude);
  }

  const lines = regions.map((r) => {
    const sample = rows.find((row) => row.region === r);
    return `• ${r} — ${counts[r]} location(s), e.g. ${sample.locationName} (${sample.id})`;
  });

  const summary =
    intent.exclude && intent.excludeField === 'region'
      ? [
          `Besides ${intent.exclude}, ${regions.length} other region(s) exist in this Organic Growth dataset:`,
          '',
          ...lines,
          '',
          'Open citations below to jump to a sample location in each region.',
        ].join('\n')
      : [
          `${regions.length} region(s) in this dataset:`,
          '',
          ...lines,
          '',
          'Open citations below to jump to a sample location in each region.',
        ].join('\n');

  const citations = regions
    .map((region) => rows.find((r) => r.region === region))
    .filter(Boolean);

  return packCatalog(summary, citations, {
    catalog: 'regions',
    exclude: intent.exclude || null,
  });
}

function answerCountries(intent, rows) {
  const counts = countBy(rows, 'country');
  let countries = Object.keys(counts).sort();

  if (intent.exclude && intent.excludeField === 'country') {
    countries = countries.filter((c) => c !== intent.exclude);
  }

  const lines = countries.map(
    (c) => `• ${c} — ${counts[c]} location(s)`
  );

  const summary = [
    intent.exclude
      ? `Besides ${intent.exclude}, these countries appear in the dataset:`
      : 'Countries in this dataset:',
    '',
    ...lines,
  ].join('\n');

  const citations = countries
    .map((country) => rows.find((r) => r.country === country))
    .filter(Boolean)
    .slice(0, 12);

  return packCatalog(summary, citations, {
    catalog: 'countries',
    exclude: intent.exclude || null,
  });
}

function answerReasonCodes(rows) {
  const codes = [...new Set(rows.map((r) => r.reasonCode))];
  const lines = codes.map((code) => {
    const label = rows.find((r) => r.reasonCode === code)?.reasonLabel || code;
    const count = rows.filter((r) => r.reasonCode === code).length;
    return `• ${code} (${label}) — ${count} row(s)`;
  });

  const summary = ['Reason codes in this dataset:', '', ...lines].join('\n');
  const citations = codes
    .map((code) => rows.find((r) => r.reasonCode === code))
    .filter(Boolean);

  return packCatalog(summary, citations, { catalog: 'reasonCodes' });
}

function countBy(rows, field) {
  return rows.reduce((acc, row) => {
    acc[row[field]] = (acc[row[field]] || 0) + 1;
    return acc;
  }, {});
}

function packCatalog(summary, citations, appliedFilters) {
  return {
    summary,
    citations: citations.map((r) => ({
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
    })),
    appliedFilters,
    mode: 'catalog',
  };
}
