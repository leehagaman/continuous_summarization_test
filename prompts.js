// prompts.js

/**
 * Pass 1 — rank sections from least important (removed first) to most important (kept longest).
 * Returns: {"order": [<index_least_important>, ..., <index_most_important>]}
 */
function sectionRankingPrompt({ sections }) {
  const list = sections.map((s, i) => {
    const heading = s.heading_html
      ? s.heading_html.replace(/<[^>]+>/g, '').trim()
      : s.id;
    const preview = s.items.slice(0, 3).map(item => item.text).join(' ').substring(0, 300);
    return `[${i}] ${heading}\n    ${preview}`;
  }).join('\n\n');

  return `You are determining the removal order for sections of a Wikipedia article about "Apollo 6" during progressive summarization.

Rank the following ${sections.length} sections from LEAST important to MOST important.
The least important section will be compressed and hidden first; the most important will be preserved longest.

Sections:
${list}

Respond with ONLY this JSON (use the integer index, not the section name):
{"order": [<least_important_index>, ..., <most_important_index>]}`;
}

/**
 * Pass 2 — rank the items (sentences / rows / figures) within one section.
 * Items will be hidden one by one in the returned order.
 * Returns: {"removal_sequence": ["<least_important_id>", ..., "<most_important_id>"]}
 */
function sentenceRankingPrompt({ section }) {
  const heading = section.heading_html
    ? section.heading_html.replace(/<[^>]+>/g, '').trim()
    : section.id;
  const itemList = section.items.map(item => `(${item.id}) ${item.text}`).join('\n');

  return `You are ordering items in the "${heading}" section of a Wikipedia article about "Apollo 6" for progressive removal during summarization.

Rank these ${section.items.length} items from LEAST important to MOST important.
They will be hidden one by one in this exact order. After each removal the remaining text must still read coherently and make logical sense — so consider both importance and readability when choosing the order.

Items:
${itemList}

Respond with ONLY this JSON. All ${section.items.length} IDs must appear exactly once:
{"removal_sequence": ["<least_important_id>", ..., "<most_important_id>"]}`;
}

module.exports = { sectionRankingPrompt, sentenceRankingPrompt };
