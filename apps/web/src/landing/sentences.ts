// How the landing page's tests measure its copy: the page's text, cut into
// sentences, and each sentence's word count. The owner's rule is short
// sentences; the tests fail on any sentence over MAX_SENTENCE_WORDS.

/** The most words any sentence on the landing page may have. */
export const MAX_SENTENCE_WORDS = 20;

/** The elements whose text is one block: a heading, a line, a cell, a link. */
const BLOCKS = "h1, h2, h3, p, li, th, td, figcaption, a";

/** Cuts text into sentences, at an end mark (and a closing quote) before a space or line break. */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?]["')]?)\s+|\n+/)
    .map((sentence) => sentence.replace(/\s+/g, " ").trim())
    .filter((sentence) => sentence !== "");
}

/** The number of words in a sentence. */
export function words(sentence: string): number {
  return sentence.split(/\s+/).filter((word) => /\w/.test(word)).length;
}

/** Every sentence under `root`: each innermost block's text, and each image's alt text. */
export function sentences(root: Element): string[] {
  const blocks = [...root.querySelectorAll(BLOCKS)].filter(
    (block) => block.querySelector(BLOCKS) === null,
  );
  const alts = [...root.querySelectorAll("img[alt]")].map((img) => img.getAttribute("alt") ?? "");
  return [...blocks.map((block) => block.textContent ?? ""), ...alts].flatMap(splitSentences);
}
