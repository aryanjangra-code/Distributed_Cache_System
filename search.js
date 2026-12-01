'use strict';

const { processText } = require('./processor');
const { invertedIndex, documentStore, documentLengths, titleTokenSets } = require('./engine');

const TITLE_BOOST = 1.5;

/**
 * Canonicalize query tokens in sorted order so equivalent word orders
 * ("react hooks" vs "hooks react") produce identical scores and cache keys.
 */
function normalizeQuery(query) {
    return Array.from(new Set(processText(query))).sort();
}

function search(query) {
    const uniqueTokens = Array.from(new Set(normalizeQuery(query)));
    if (uniqueTokens.length === 0) return [];

    const totalDocs = documentStore.size;
    if (totalDocs === 0) return [];

    const documentScores = new Map();
    const matchedTermsByDoc = new Map();

    for (const token of uniqueTokens) {
        const docMap = invertedIndex.get(token);
        if (!docMap || docMap.size === 0) continue;

        // Smoothed IDF stays > 0 even when a term appears in every document.
        const idf = Math.log(1 + totalDocs / docMap.size);

        for (const [docId, termCount] of docMap.entries()) {
            const totalWordsInDoc = documentLengths.get(docId) || 1;
            const tf = termCount / totalWordsInDoc;
            let contribution = tf * idf;

            if (titleTokenSets.get(docId)?.has(token)) {
                contribution *= TITLE_BOOST;
            }

            documentScores.set(docId, (documentScores.get(docId) || 0) + contribution);

            let matched = matchedTermsByDoc.get(docId);
            if (!matched) {
                matched = new Set();
                matchedTermsByDoc.set(docId, matched);
            }
            matched.add(token);
        }
    }

    if (documentScores.size === 0) return [];

    return Array.from(documentScores.entries())
        .map(([docId, rawScore]) => {
            const matched = matchedTermsByDoc.get(docId);
            const coverage = matched.size / uniqueTokens.length;
            const finalScore = rawScore * (0.5 + 0.5 * coverage);
            return {
                id: docId,
                score: Number(finalScore.toFixed(4)),
                matchedTerms: Array.from(matched).sort()
            };
        })
        .sort((a, b) => (b.score - a.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

module.exports = { search, normalizeQuery };
