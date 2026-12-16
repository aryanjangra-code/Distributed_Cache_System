'use strict';

const { processText } = require('./processor');
const crypto = require('node:crypto');

const invertedIndex = new Map();
const documentStore = new Map();
const documentLengths = new Map();
const titleTokenSets = new Map();

let indexVersion = 0;
const documentHashes = new Map();
let fingerprintXor = 0n;
let fingerprintSum = 0n;

function hashDocument(doc) {
    const payload = JSON.stringify([doc.id, doc.title, doc.text]);
    return BigInt(`0x${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16)}`);
}

function getCorpusFingerprint() {
    return `${fingerprintXor.toString(16).padStart(16, '0')}:${fingerprintSum.toString(16)}`;
}

function removeDocument(docId) {
    const existing = documentStore.get(docId);
    if (!existing) return false;

    const hash = documentHashes.get(docId);
    if (hash !== undefined) {
        fingerprintXor ^= hash;
        fingerprintSum = fingerprintSum - hash;
        documentHashes.delete(docId);
    }

    const tokens = new Set(processText(`${existing.title} ${existing.text}`));
    for (const token of tokens) {
        const docMap = invertedIndex.get(token);
        if (!docMap) continue;
        docMap.delete(docId);
        if (docMap.size === 0) {
            invertedIndex.delete(token);
        }
    }

    documentStore.delete(docId);
    documentLengths.delete(docId);
    titleTokenSets.delete(docId);
    indexVersion += 1;
    return true;
}

function indexDocument(doc) {
    if (!doc || typeof doc !== 'object') {
        throw new TypeError('Document must be an object');
    }
    if (doc.id === undefined || doc.id === null) {
        throw new TypeError('Document must have an id');
    }
    if (typeof doc.title !== 'string' || typeof doc.text !== 'string') {
        throw new TypeError(`Document ${doc.id} must have string "title" and "text"`);
    }

    if (documentStore.has(doc.id)) {
        removeDocument(doc.id);
    }

    documentStore.set(doc.id, { id: doc.id, title: doc.title, text: doc.text });
    const hash = hashDocument(doc);
    documentHashes.set(doc.id, hash);
    fingerprintXor ^= hash;
    fingerprintSum += hash;

    const titleTokens = processText(doc.title);
    const bodyTokens = processText(doc.text);
    const allTokens = [...titleTokens, ...bodyTokens];

    // Guard against 0-length documents (e.g. stop-word-only) to prevent division by zero in TF.
    documentLengths.set(doc.id, Math.max(1, allTokens.length));
    titleTokenSets.set(doc.id, new Set(titleTokens));

    for (const token of allTokens) {
        let docMap = invertedIndex.get(token);
        if (!docMap) {
            docMap = new Map();
            invertedIndex.set(token, docMap);
        }
        docMap.set(doc.id, (docMap.get(doc.id) || 0) + 1);
    }

    indexVersion += 1;
}

function clearIndex() {
    invertedIndex.clear();
    documentStore.clear();
    documentLengths.clear();
    titleTokenSets.clear();
    documentHashes.clear();
    fingerprintXor = 0n;
    fingerprintSum = 0n;
    indexVersion += 1;
}

function nextDocumentId() {
    let maxId = 0;
    for (const id of documentStore.keys()) {
        if (typeof id === 'number' && Number.isInteger(id) && id > maxId) {
            maxId = id;
        }
    }
    return maxId + 1;
}

function getIndexStats() {
    let postings = 0;
    let totalTokens = 0;
    for (const docMap of invertedIndex.values()) {
        postings += docMap.size;
    }
    for (const len of documentLengths.values()) {
        totalTokens += len;
    }
    const docs = documentStore.size;
    return {
        documents: docs,
        terms: invertedIndex.size,
        postings,
        averageDocLength: docs === 0 ? 0 : Number((totalTokens / docs).toFixed(1)),
        version: indexVersion
    };
}

function getTermInfo(rawTerm) {
    const tokens = processText(rawTerm);
    const term = tokens[0];
    if (!term) return null;

    const docMap = invertedIndex.get(term);
    if (!docMap) {
        return { term, documentFrequency: 0, postings: [] };
    }

    const totalDocs = Math.max(1, documentStore.size);
    const idf = Math.log(1 + totalDocs / docMap.size);

    const postings = Array.from(docMap.entries())
        .map(([docId, count]) => {
            const doc = documentStore.get(docId);
            const len = documentLengths.get(docId) || 1;
            const tf = count / len;
            return {
                docId,
                title: doc ? doc.title : `Document ${docId}`,
                count,
                tf: Number(tf.toFixed(4)),
                tfIdf: Number((tf * idf).toFixed(4))
            };
        })
        .sort((a, b) => b.tfIdf - a.tfIdf);

    return { term, documentFrequency: docMap.size, postings };
}

module.exports = {
    indexDocument,
    removeDocument,
    clearIndex,
    getCorpusFingerprint,
    nextDocumentId,
    getIndexStats,
    getTermInfo,
    invertedIndex,
    documentStore,
    documentLengths,
    titleTokenSets
};
