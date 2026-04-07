#!/usr/bin/env node
// preprocess.js — iterative LLM summarization
// Usage: OPENROUTER_API_KEY=sk-... node preprocess.js

const fs = require('fs');
const crypto = require('crypto');
const { load } = require('cheerio');
const { compressionPrompt } = require('./prompts');

const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
const MODEL = process.env.LLM_MODEL || 'deepseek/deepseek-v3.2';
const HTML_PATH = './downloaded_htmls/Apollo 6 - Wikipedia.html';
const OUTPUT_PATH = './article.json';
const MIN_WORDS = 5;            // stop when fewer words remain
const MAX_STEPS = 100;          // safety cap
const MAX_RETRIES = 3;
const MAX_REDUCTION_PCT = 0.10; // reject if a single step removes more than 10%
const MAX_REDUCTION_WORDS = 10; // …unless it's only 10 words removed (handles short content)

const SKIP_SECTIONS = new Set([
  'References', 'External links', 'See also', 'Notes',
  'Further reading', 'Bibliography', 'Footnotes'
]);

// ── LLM cache (stores raw HTML strings) ──

const CACHE_DIR = './llm_cache';
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR);

function cacheKey(model, prompt) {
  return crypto.createHash('sha256').update(model + '\x00' + prompt).digest('hex');
}
function readCache(key) {
  const path = `${CACHE_DIR}/${key}.txt`;
  return fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
}
function writeCache(key, value) {
  fs.writeFileSync(`${CACHE_DIR}/${key}.txt`, value);
}

// ── Helpers ──

// Strip non-essential attributes before sending to LLM.
// Keeps: class (for context), src/srcset on img (LLM needs to know images exist).
// Removes: href, id, style, data-*, width, height, decoding, typeof, resource, lang, dir, etc.
const KEEP_ATTRS = new Set(['class', 'src', 'srcset', 'colspan', 'rowspan', 'scope']);
function stripForLLM(html) {
  // load with isDocument=false so $.html() returns the fragment, not <html><body>...
  const $d = load(html, null, false);
  $d('*').each((_, el) => {
    if (!el.attribs) return;
    for (const attr of Object.keys(el.attribs)) {
      if (!KEEP_ATTRS.has(attr)) delete el.attribs[attr];
    }
  });
  return $d.html();
}

function countWords(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    .split(' ').filter(w => w.length > 0).length;
}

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

// ── Article extraction ──

function extractArticle($) {
  const content = $('#mw-content-text .mw-parser-output');

  // Remove navigation, editing, and reference clutter
  content.find(
    '.mw-editsection, .navbox, .navbox-styles, .catlinks, .mw-empty-elt,' +
    ' script, .hatnote, div.shortdescription, link[rel="mw-deduplicated-inline-style"],' +
    ' .reflist, ol.references, .mw-references-wrap, sup.reference'
  ).remove();

  // Collect Wikipedia template styles before removing them
  const stylesHtml = content.find('style[data-mw-deduplicate]')
    .map((_, el) => $.html($(el))).get().join('\n');
  content.find('style[data-mw-deduplicate]').remove();

  // Fix relative URLs
  fixUrls($, content);

  // Remove sections that should never appear (references, external links, etc.)
  let skipRest = false;
  content.children().each((_, el) => {
    if (skipRest) { $(el).remove(); return; }
    const $el = $(el);
    if ($el.hasClass('mw-heading')) {
      const headingText = $el.find('h2, h3, h4').first().text().trim();
      if (SKIP_SECTIONS.has(headingText)) {
        skipRest = true;
        $el.remove();
      }
    }
  });

  const bodyHtml = content.html() || '';
  return { bodyHtml: bodyHtml.trim(), stylesHtml };
}

// ── LLM call ──

async function callLLM(html, wordCount, attempt = 1) {
  const stripped = stripForLLM(html);
  const prompt = compressionPrompt({ html: stripped, wordCount, attempt });
  const temperature = Math.min(0.2 + (attempt - 1) * 0.2, 0.8);

  // Only read/write cache for attempt 1 — retries need fresh, varied calls
  const key = cacheKey(MODEL, prompt);
  if (attempt === 1) {
    const cached = readCache(key);
    if (cached !== null) {
      process.stdout.write('(cached) ');
      return cached;
    }
  }

  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENROUTER_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature,
    })
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenRouter ${res.status}: ${text.substring(0, 300)}`);
  }

  const data = await res.json();
  let content = data.choices[0].message.content;

  // Strip markdown code fences if the LLM wrapped its output
  content = content.replace(/^```(?:html)?\n/, '').replace(/\n```\s*$/, '').trim();

  // Strip any preamble before the first HTML tag
  const firstTag = content.indexOf('<');
  if (firstTag > 0) content = content.substring(firstTag);

  writeCache(key, content);
  return content;
}

// ── Main ──

async function main() {
  if (process.argv.includes('--clear-cache')) {
    const files = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.txt'));
    files.forEach(f => fs.unlinkSync(`${CACHE_DIR}/${f}`));
    console.log(`Cleared ${files.length} cache entries.`);
  }

  if (!OPENROUTER_KEY) {
    console.error('Error: OPENROUTER_API_KEY not set');
    process.exit(1);
  }

  console.log(`Model: ${MODEL}`);
  console.log('Reading HTML...');
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const $ = load(html);

  console.log('Extracting article body...');
  const { bodyHtml, stylesHtml } = extractArticle($);

  const titleHtml =
    '<h1 id="firstHeading" class="firstHeading mw-first-heading">' +
    '<span class="mw-page-title-main">Apollo 6</span></h1>';

  const steps = [bodyHtml];
  let current = bodyHtml;
  let wordCount = countWords(current);
  console.log(`Starting word count: ${wordCount} words`);
  console.log(`Generating up to ${MAX_STEPS} steps (~5% reduction each)...\n`);

  for (let step = 1; step <= MAX_STEPS; step++) {
    if (wordCount <= MIN_WORDS) {
      console.log(`Stopping: only ${wordCount} words remain.`);
      break;
    }

    process.stdout.write(`Step ${step} (${wordCount} words) → `);

    let shortened = null;
    let newWordCount = wordCount;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        shortened = await callLLM(current, wordCount, attempt);
        newWordCount = countWords(shortened);
        const removed = wordCount - newWordCount;
        if (newWordCount < wordCount && (removed <= wordCount * MAX_REDUCTION_PCT || removed <= MAX_REDUCTION_WORDS)) break;
        if (newWordCount < wordCount) process.stdout.write(`[attempt ${attempt}: removed too much (${newWordCount})] `);
        else process.stdout.write(`[attempt ${attempt}: not shorter (${newWordCount})] `);
        shortened = null;
      } catch (err) {
        process.stdout.write(`[attempt ${attempt} error: ${err.message}] `);
      }
    }

    if (shortened === null || newWordCount >= wordCount) {
      console.log(`\nCould not shorten further. Stopping.`);
      break;
    }

    console.log(`${newWordCount} words (−${wordCount - newWordCount})`);
    steps.push(shortened);
    current = shortened;
    wordCount = newWordCount;
  }

  // Final step: empty body (title only)
  steps.push('');
  console.log(`\nDone. Generated ${steps.length} steps (including title-only).`);

  const output = {
    title: 'Apollo 6',
    title_html: titleHtml,
    styles_html: stylesHtml,
    generated_at: new Date().toISOString(),
    model: MODEL,
    steps,
  };

  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2));
  console.log(`Written to ${OUTPUT_PATH}`);
}

main().catch(err => { console.error(err); process.exit(1); });
