#!/usr/bin/env node
// preprocess.js
// Usage: OPENROUTER_API_KEY=sk-... node preprocess.js
// Optional: LLM_MODEL=deepseek/deepseek-v3.2 (default)

const fs = require('fs');
const crypto = require('crypto');
const { load } = require('cheerio');
const { sectionRankingPrompt, sentenceRankingPrompt } = require('./prompts');

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.LLM_MODEL || 'deepseek/deepseek-v3.2';
const HTML_PATH = './downloaded_htmls/Apollo 6 - Wikipedia.html';
const OUTPUT_PATH = './article.json';
const PASS2_CONCURRENCY = 3; // parallel LLM calls for sentence ranking

const SKIP_SECTIONS = new Set([
  'References', 'External links', 'See also', 'Notes',
  'Further reading', 'Bibliography', 'Footnotes'
]);

// ── LLM cache ──

const CACHE_DIR = './llm_cache';
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR);

function cacheKey(model, prompt) {
  return crypto.createHash('sha256').update(model + '\x00' + prompt).digest('hex');
}
function readCache(key) {
  const path = `${CACHE_DIR}/${key}.json`;
  return fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, 'utf8')) : null;
}
function writeCache(key, value) {
  fs.writeFileSync(`${CACHE_DIR}/${key}.json`, JSON.stringify(value, null, 2));
}

async function callLLM(prompt) {
  const key = cacheKey(MODEL, prompt);
  const cached = readCache(key);
  if (cached) { console.log('    (cache hit)'); return cached; }

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENROUTER_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.2,
    })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenRouter ${res.status}: ${text.substring(0, 300)}`);
  }

  const data = await res.json();
  const content = data.choices[0].message.content;

  // Greedy match to capture the full JSON object
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) throw new Error(`No JSON in response:\n${content.substring(0, 400)}`);
    parsed = JSON.parse(match[0]);
  }
  writeCache(key, parsed);
  return parsed;
}

// ── URL helpers ──

function fixUrls($, $el) {
  $el.find('a[href]').each((_, a) => {
    const href = $(a).attr('href');
    if (href && href.startsWith('/')) $(a).attr('href', 'https://en.wikipedia.org' + href);
    $(a).attr('target', '_blank').attr('rel', 'noopener');
  });
  $el.find('img').each((_, img) => {
    ['src', 'srcset'].forEach(attr => {
      const val = $(img).attr(attr);
      if (val) $(img).attr(attr, val.replace(/^\/\//g, 'https://'));
    });
  });
}

// ── Sentence splitting ──
// Splits the inner HTML of a <p> at sentence boundaries (.?!) that appear
// in text nodes (not inside HTML tags). Returns array of sentence strings.
// The space after each sentence boundary is consumed; callers add a leading
// space prefix when building spans (so hiding a span removes its leading space).

function splitIntoSentences(innerHtml) {
  const segments = [];
  let buf = '';
  let inTag = false;

  for (let i = 0; i < innerHtml.length; i++) {
    const ch = innerHtml[i];

    if (ch === '<') { inTag = true; buf += ch; continue; }
    if (ch === '>') { inTag = false; buf += ch; continue; }

    buf += ch;

    if (!inTag && (ch === '.' || ch === '?' || ch === '!')) {
      // Sentence boundary: next char must be a space, and the char after that uppercase.
      // This correctly handles <sup>[N]</sup> after a period (since period is followed by
      // '<', not ' '), avoiding false splits on citation footnotes.
      if (
        i + 2 < innerHtml.length &&
        innerHtml[i + 1] === ' ' &&
        /[A-Z]/.test(innerHtml[i + 2])
      ) {
        segments.push(buf);
        buf = '';
        i++; // consume the space; next sentence's span will include it as a prefix
      }
    }
  }

  if (buf.trim()) segments.push(buf);
  return segments.length > 0 ? segments : [innerHtml];
}

// ── Item ID counter (global, reset per run) ──

let globalId = 0;
function nextId(prefix) { return `${prefix}${globalId++}`; }

// ── Paragraph tagging ──
// Wraps each sentence in a <span data-item="sN">, with the leading space
// included in the span (except the first sentence) so hiding a span also
// removes the space before it.
// If the paragraph has only one sentence, data-item goes on the <p> itself.

function tagParagraph($p) {
  const inner = $p.html() || '';
  const sentences = splitIntoSentences(inner);

  if (sentences.length <= 1) {
    const id = nextId('s');
    $p.attr('data-item', id);
    const text = $p.text().replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
    return [{ id, text: text.substring(0, 250) }];
  }

  const items = [];
  const parts = sentences.map((sent, i) => {
    const id = nextId('s');
    const prefix = i === 0 ? '' : ' ';
    const text = (prefix + sent).replace(/<[^>]+>/g, '').replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
    items.push({ id, text: text.substring(0, 250) });
    return `<span data-item="${id}">${prefix}${sent}</span>`;
  });
  $p.html(parts.join(''));
  return items;
}

// ── Section extraction ──

function extractSections($) {
  globalId = 0;

  const content = $('.mw-parser-output');
  content.find(
    '.mw-editsection, .navbox, .navbox-styles, .catlinks, .mw-empty-elt,' +
    ' script, .hatnote, div.shortdescription, link[rel="mw-deduplicated-inline-style"]'
  ).remove();

  // Collect template <style> tags before removing them
  const stylesHtml = content.find('style[data-mw-deduplicate]')
    .map((_, el) => $.html($(el))).get().join('\n');
  content.find('style[data-mw-deduplicate]').remove();

  const sections = []; // final output: { id, heading_html, base_html, items, removal_sequence }

  // ── Infobox ──
  const infoboxEl = content.find('table.infobox').first();
  if (infoboxEl.length) {
    fixUrls($, infoboxEl);
    const items = [];
    infoboxEl.find('tr').each((_, tr) => {
      const $tr = $(tr);
      if (!$tr.find('td').length) return; // skip pure-<th> section-header rows
      const text = $tr.text().replace(/\s+/g, ' ').trim();
      if (!text) return;
      const id = nextId('r');
      $tr.attr('data-item', id);
      items.push({ id, text: text.substring(0, 150) });
    });
    if (items.length) {
      sections.push({
        id: 'infobox',
        heading_html: null,
        base_html: $.html(infoboxEl),
        items,
        removal_sequence: [],
      });
    }
    infoboxEl.remove();
  }

  // ── Walk body content, grouping children into sections ──
  // Elements that appear before the first heading go into an implicit "intro" section.
  const rawSections = []; // { id, heading_html, elements: [{tag, $el}] }
  let current = null;
  let skipRest = false;

  content.children().each((_, el) => {
    if (skipRest) return;
    const $el = $(el);
    const tag = el.name;

    if ($el.hasClass('mw-heading')) {
      const headingEl = $el.find('h2, h3, h4').first();
      if (!headingEl.length) return;
      const headingText = headingEl.text().trim();
      if (SKIP_SECTIONS.has(headingText)) { skipRest = true; return; }
      if (current) rawSections.push(current);
      fixUrls($, $el);
      current = {
        id: headingEl.attr('id') ||
            headingText.replace(/\s+/g, '_').toLowerCase().replace(/[^a-z0-9_]/g, ''),
        heading_html: $.html($el),
        elements: [],
      };
    } else if (tag === 'p' || tag === 'figure' || tag === 'ul' || tag === 'ol') {
      if (!current) {
        current = { id: 'intro', heading_html: null, elements: [] };
      }
      fixUrls($, $el);
      current.elements.push({ tag, $el });
    }
    // other tags (div, table, etc.) not matching the above are skipped
  });
  if (current) rawSections.push(current);

  // ── Build base_html + items for each text section ──
  for (const raw of rawSections) {
    const items = [];
    let baseHtml = '';

    for (const { tag, $el } of raw.elements) {
      if (tag === 'p') {
        const text = $el.text().replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
        if (text.length < 20) continue;
        const sentItems = tagParagraph($el);
        items.push(...sentItems);
        baseHtml += $.html($el);
      } else if (tag === 'figure') {
        const id = nextId('f');
        $el.attr('data-item', id);
        const caption = $el.find('figcaption').text().replace(/\s+/g, ' ').trim();
        items.push({ id, text: (caption || '[figure]').substring(0, 150) });
        baseHtml += $.html($el);
      } else if (tag === 'ul' || tag === 'ol') {
        const text = $el.text().replace(/\s+/g, ' ').trim();
        if (text.length < 15) continue;
        const id = nextId('l');
        $el.attr('data-item', id);
        items.push({ id, text: text.substring(0, 150) });
        baseHtml += $.html($el);
      }
    }

    if (!items.length) continue;

    sections.push({
      id: raw.id,
      heading_html: raw.heading_html || null,
      base_html: baseHtml,
      items,
      removal_sequence: [],
    });
  }

  return { sections, stylesHtml };
}

// ── Pass 1: rank sections by importance ──

async function rankSections(sections) {
  const prompt = sectionRankingPrompt({ sections });
  const result = await callLLM(prompt);
  const order = Array.isArray(result.order) ? result.order : [];

  // Map returned indices back to sections; support both integer indices and string IDs
  const ranked = [];
  for (const item of order) {
    if (typeof item === 'number' && sections[item]) {
      ranked.push(sections[item]);
    } else if (typeof item === 'string') {
      const found = sections.find(s => s.id === item);
      if (found) ranked.push(found);
    }
  }

  // Append any sections the LLM omitted (treat as more important → keep them last)
  for (const s of sections) {
    if (!ranked.includes(s)) ranked.push(s);
  }

  return ranked;
}

// ── Pass 2: rank sentences within each section ──

async function rankSectionItems(section) {
  if (section.items.length <= 1) {
    section.removal_sequence = section.items.map(i => i.id);
    return;
  }

  const prompt = sentenceRankingPrompt({ section });
  let result;
  try {
    result = await callLLM(prompt);
  } catch (err) {
    console.error(`    Error ranking [${section.id}]: ${err.message} — using original order`);
    section.removal_sequence = section.items.map(i => i.id);
    return;
  }

  const validIds = new Set(section.items.map(i => i.id));
  const seq = (Array.isArray(result.removal_sequence) ? result.removal_sequence : [])
    .map(String)
    .filter(id => validIds.has(id));

  // Append any IDs the LLM omitted (treat as most important → removed last)
  for (const item of section.items) {
    if (!seq.includes(item.id)) seq.push(item.id);
  }

  section.removal_sequence = seq;
}

// Run an array of async tasks with a concurrency cap
async function mapConcurrent(arr, limit, fn) {
  let i = 0;
  async function worker() {
    while (i < arr.length) {
      await fn(arr[i++]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, arr.length) }, worker));
}

// ── Main ──

async function main() {
  if (!OPENROUTER_KEY) {
    console.error('Error: OPENROUTER_API_KEY not set');
    process.exit(1);
  }

  console.log(`Model: ${MODEL}`);
  console.log('Reading HTML...');
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const $ = load(html);

  console.log('Extracting sections...\n');
  const { sections, stylesHtml } = extractSections($);

  console.log(`Extracted ${sections.length} sections:`);
  sections.forEach(s =>
    console.log(`  [${s.id}] ${s.items.length} items`)
  );

  const titleHtml =
    '<h1 id="firstHeading" class="firstHeading mw-first-heading">' +
    '<span class="mw-page-title-main">Apollo 6</span></h1>';

  // Record original extraction order before ranking shuffles the array
  sections.forEach((s, i) => { s.original_index = i; });

  // Pass 1: rank sections
  console.log('\nPass 1: ranking sections by importance...');
  const ranked = await rankSections(sections);
  console.log('Removal order (least → most important):');
  ranked.forEach((s, i) => console.log(`  ${i + 1}. [${s.id}]`));

  // Pass 2: rank sentences within each section (parallel)
  console.log('\nPass 2: ranking sentences within each section...');
  await mapConcurrent(ranked, PASS2_CONCURRENCY, async (section) => {
    console.log(`  [${section.id}] (${section.items.length} items)...`);
    await rankSectionItems(section);
    console.log(`  [${section.id}] removal_sequence: [${section.removal_sequence.join(', ')}]`);
  });

  const totalSteps = ranked.reduce((sum, s) => sum + s.removal_sequence.length, 0);
  console.log(`\nTotal scroll steps: ${totalSteps}`);

  const output = {
    title: 'Apollo 6',
    title_html: titleHtml,
    styles_html: stylesHtml,
    total_steps: totalSteps,
    generated_at: new Date().toISOString(),
    model: MODEL,
    // sections ordered least → most important (index 0 = removed first)
    sections: ranked.map(({ id, heading_html, base_html, removal_sequence, original_index }) => ({
      id, heading_html, base_html, removal_sequence, original_index,
    })),
  };

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2));
  console.log(`\nWritten ${OUTPUT_PATH}`);
}

main().catch(err => { console.error(err); process.exit(1); });
