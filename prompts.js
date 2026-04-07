// prompts.js

/**
 * Prompt for a single iterative compression step.
 * The LLM should return only the modified HTML, nothing else.
 */
function compressionPrompt({ html, wordCount, attempt = 1 }) {
  const targetWords = Math.round(wordCount * 0.95);

  const urgencyPrefix = attempt === 1 ? '' :
    `RETRY ATTEMPT ${attempt}: A previous attempt returned content that was not shorter. ` +
    `You MUST delete actual content this time — remove at least one full sentence or element.\n\n`;

  return `${urgencyPrefix}You are shortening a Wikipedia article. Remove approximately 5% of the content from the HTML below.

Rules:
1. You MUST make the output shorter than the input (current: ~${wordCount} words, target: ~${targetWords} words).
2. You may remove: individual words, phrases, clauses, whole sentences, figures/images, table rows, list items, entire paragraphs.
3. Prefer removing less important details first: exact numbers, parenthetical asides, redundant elaborations, image captions, minor figures.
4. Keep the remaining HTML valid and well-formed.
5. Do NOT add, rearrange, or paraphrase content — only remove.
6. Return ONLY the modified HTML. No explanation, no commentary, no markdown fences.

${html}`;
}

module.exports = { compressionPrompt };
