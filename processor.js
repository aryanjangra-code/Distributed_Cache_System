'use strict';

const STOP_WORDS = new Set([
    'the', 'and', 'is', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'with',
    'this', 'that', 'it', 'as', 'are', 'be', 'by', 'or', 'at', 'from'
]);

// Keep internal technical tokens like "node.js", "c++", "c#", "well-known",
// while stripping sentence punctuation attached to token edges ("easier.", "(design)").
const EDGE_PUNCTUATION = /^[.\-()]+|[.\-()]+$/g;

function processText(text) {
    if (typeof text !== 'string') return [];

    return text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}\s\.\+\-\(\)#]/gu, ' ')
        .split(/\s+/)
        .map(word => word.replace(EDGE_PUNCTUATION, ''))
        .filter(word => word.length > 0 && !STOP_WORDS.has(word));
}

module.exports = { processText, STOP_WORDS };
