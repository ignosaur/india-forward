/**
 * Strict JSON contract validators for India Forward's multi-agent editorial pipeline.
 * Ensures every stage handoff matches the expected schema before downstream processing.
 */

import { ALLOWED_CATEGORIES } from '../validate-stories.mjs';

const VALID_TIERS = new Set(['primary', 'reporting', 'discovery']);
const VALID_DISCOVERY_METHODS = new Set(['rss', 'web-grounded']);
const VALID_SOURCE_ORIGINS = new Set(['feed', 'corroboration']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertString(value, field, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid field "${field}": expected string`);
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new Error(`Invalid field "${field}": must not be empty`);
  }
}

function assertNonNegativeInt(value, field) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid field "${field}": expected non-negative integer`);
  }
}

function assertHttpUrl(value, field) {
  assertString(value, field);
  if (!/^https?:\/\//i.test(value)) {
    throw new Error(`Invalid field "${field}": expected http(s) URL, got "${value}"`);
  }
}

/**
 * Validates Phase 1 output: scripts/agents/research-pillar.mjs -> pillar-<id>.json
 */
export function validatePillarResearchOutput(data) {
  if (!isPlainObject(data)) {
    throw new Error('Pillar research output must be a JSON object');
  }
  if (!ALLOWED_CATEGORIES.has(data.pillar)) {
    throw new Error(`Invalid pillar "${String(data.pillar)}"`);
  }
  assertString(data.generatedAt, 'generatedAt');
  assertNonNegativeInt(data.feedsChecked, 'feedsChecked');
  if (typeof data.webDiscoveryEnabled !== 'boolean') {
    throw new Error('Invalid field "webDiscoveryEnabled": expected boolean');
  }
  if (!isPlainObject(data.stats)) {
    throw new Error('Invalid field "stats": expected object');
  }
  if (!Array.isArray(data.candidates)) {
    throw new Error('Invalid field "candidates": expected array');
  }

  for (let i = 0; i < data.candidates.length; i++) {
    const c = data.candidates[i];
    const prefix = `candidates[${i}]`;
    if (!isPlainObject(c)) {
      throw new Error(`${prefix} must be an object`);
    }
    assertString(c.title, `${prefix}.title`);
    assertHttpUrl(c.link, `${prefix}.link`);
    assertHttpUrl(c.canonicalUrl, `${prefix}.canonicalUrl`);
    assertString(c.pubDate, `${prefix}.pubDate`, { allowEmpty: true });
    assertString(c.description, `${prefix}.description`, { allowEmpty: true });
    assertString(c.articleText, `${prefix}.articleText`, { allowEmpty: true });
    assertString(c.feedId, `${prefix}.feedId`);
    assertString(c.feedName, `${prefix}.feedName`);
    if (!VALID_TIERS.has(c.tier)) {
      throw new Error(`Invalid ${prefix}.tier "${String(c.tier)}"`);
    }
    if (!ALLOWED_CATEGORIES.has(c.defaultCategory)) {
      throw new Error(`Invalid ${prefix}.defaultCategory "${String(c.defaultCategory)}"`);
    }
    assertNonNegativeInt(c.signalHits, `${prefix}.signalHits`);
    if (!VALID_DISCOVERY_METHODS.has(c.discoveryMethod)) {
      throw new Error(`Invalid ${prefix}.discoveryMethod "${String(c.discoveryMethod)}"`);
    }
  }

  return data;
}

/**
 * Validates Phase 2 output: scripts/agents/review-corroborate.mjs -> reviewed-dossier.json
 */
export function validateReviewedDossier(data) {
  if (!isPlainObject(data)) {
    throw new Error('Reviewed dossier must be a JSON object');
  }
  assertString(data.generatedAt, 'generatedAt');
  assertNonNegativeInt(data.maxDrafts, 'maxDrafts');
  if (!Array.isArray(data.approved)) {
    throw new Error('Invalid field "approved": expected array');
  }
  if (!Array.isArray(data.rejected)) {
    throw new Error('Invalid field "rejected": expected array');
  }

  for (let i = 0; i < data.approved.length; i++) {
    const item = data.approved[i];
    const prefix = `approved[${i}]`;
    if (!isPlainObject(item)) {
      throw new Error(`${prefix} must be an object`);
    }
    assertString(item.title, `${prefix}.title`);
    if (!ALLOWED_CATEGORIES.has(item.pillar)) {
      throw new Error(`Invalid ${prefix}.pillar "${String(item.pillar)}"`);
    }
    assertString(item.pubDate, `${prefix}.pubDate`, { allowEmpty: true });
    assertString(item.description, `${prefix}.description`, { allowEmpty: true });
    assertString(item.articleText, `${prefix}.articleText`, { allowEmpty: true });
    if (!VALID_TIERS.has(item.tier)) {
      throw new Error(`Invalid ${prefix}.tier "${String(item.tier)}"`);
    }
    assertNonNegativeInt(item.signalHits, `${prefix}.signalHits`);
    if (!VALID_DISCOVERY_METHODS.has(item.discoveryMethod)) {
      throw new Error(`Invalid ${prefix}.discoveryMethod "${String(item.discoveryMethod)}"`);
    }
    if (!Array.isArray(item.sources) || item.sources.length < 1) {
      throw new Error(`${prefix}.sources must be a non-empty array`);
    }
    for (let j = 0; j < item.sources.length; j++) {
      const src = item.sources[j];
      const sp = `${prefix}.sources[${j}]`;
      if (!isPlainObject(src)) {
        throw new Error(`${sp} must be an object`);
      }
      assertString(src.title, `${sp}.title`);
      assertString(src.publisher, `${sp}.publisher`);
      assertHttpUrl(src.url, `${sp}.url`);
      if (!VALID_TIERS.has(src.tier)) {
        throw new Error(`Invalid ${sp}.tier "${String(src.tier)}"`);
      }
      if (!VALID_SOURCE_ORIGINS.has(src.origin)) {
        throw new Error(`Invalid ${sp}.origin "${String(src.origin)}"`);
      }
    }
    assertNonNegativeInt(item.independentDomainCount, `${prefix}.independentDomainCount`);
    if (typeof item.corroborated !== 'boolean') {
      throw new Error(`Invalid ${prefix}.corroborated: expected boolean`);
    }
    if (!Array.isArray(item.verifiedFacts) || item.verifiedFacts.some((f) => typeof f !== 'string')) {
      throw new Error(`Invalid ${prefix}.verifiedFacts: expected string array`);
    }
  }

  for (let i = 0; i < data.rejected.length; i++) {
    const r = data.rejected[i];
    const prefix = `rejected[${i}]`;
    if (!isPlainObject(r)) {
      throw new Error(`${prefix} must be an object`);
    }
    assertString(r.title, `${prefix}.title`);
    assertString(r.reason, `${prefix}.reason`);
  }

  return data;
}

/**
 * Validates Phase 3 output: scripts/agents/template-drafts.mjs -> templated-drafts.json
 */
export function validateTemplatedManifest(data) {
  if (!isPlainObject(data)) {
    throw new Error('Templated manifest must be a JSON object');
  }
  assertString(data.generatedAt, 'generatedAt');
  if (typeof data.dryRun !== 'boolean') {
    throw new Error('Invalid field "dryRun": expected boolean');
  }
  if (!Array.isArray(data.drafts)) {
    throw new Error('Invalid field "drafts": expected array');
  }

  for (let i = 0; i < data.drafts.length; i++) {
    const d = data.drafts[i];
    const prefix = `drafts[${i}]`;
    if (!isPlainObject(d)) {
      throw new Error(`${prefix} must be an object`);
    }
    assertString(d.slug, `${prefix}.slug`);
    assertString(d.filename, `${prefix}.filename`);
    assertString(d.draftPath, `${prefix}.draftPath`);
    if (!ALLOWED_CATEGORIES.has(d.pillar)) {
      throw new Error(`Invalid ${prefix}.pillar "${String(d.pillar)}"`);
    }
    assertString(d.title, `${prefix}.title`);
    if (d.primarySourceUrl !== undefined) {
      assertHttpUrl(d.primarySourceUrl, `${prefix}.primarySourceUrl`);
    }
    assertNonNegativeInt(d.sourceCount, `${prefix}.sourceCount`);
    if (!VALID_DISCOVERY_METHODS.has(d.discoveryMethod)) {
      throw new Error(`Invalid ${prefix}.discoveryMethod "${String(d.discoveryMethod)}"`);
    }
    if (typeof d.hasTodo !== 'boolean') {
      throw new Error(`Invalid ${prefix}.hasTodo: expected boolean`);
    }
    if (
      !Array.isArray(d.preValidationErrors) ||
      d.preValidationErrors.some((e) => typeof e !== 'string')
    ) {
      throw new Error(`Invalid ${prefix}.preValidationErrors: expected string array`);
    }
  }

  return data;
}

/**
 * Validates Phase 4a output: scripts/agents/gemini-gate.mjs -> gate-report.json
 */
export function validateGateReport(data) {
  if (!isPlainObject(data)) {
    throw new Error('Gate report must be a JSON object');
  }
  assertString(data.generatedAt, 'generatedAt');
  assertString(data.mode, 'mode');
  if (!Array.isArray(data.passed)) {
    throw new Error('Invalid field "passed": expected array');
  }
  if (!Array.isArray(data.quarantined)) {
    throw new Error('Invalid field "quarantined": expected array');
  }
  assertString(data.summaryMarkdown, 'summaryMarkdown');

  for (let i = 0; i < data.passed.length; i++) {
    const p = data.passed[i];
    const prefix = `passed[${i}]`;
    if (!isPlainObject(p)) {
      throw new Error(`${prefix} must be an object`);
    }
    assertString(p.filename, `${prefix}.filename`);
    assertString(p.title, `${prefix}.title`);
    if (!ALLOWED_CATEGORIES.has(p.pillar)) {
      throw new Error(`Invalid ${prefix}.pillar "${String(p.pillar)}"`);
    }
  }

  for (let i = 0; i < data.quarantined.length; i++) {
    const q = data.quarantined[i];
    const prefix = `quarantined[${i}]`;
    if (!isPlainObject(q)) {
      throw new Error(`${prefix} must be an object`);
    }
    assertString(q.filename, `${prefix}.filename`);
    assertString(q.title, `${prefix}.title`);
    assertString(q.reason, `${prefix}.reason`);
  }

  return data;
}
