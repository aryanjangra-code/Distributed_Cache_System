'use strict';

const fs = require('node:fs');
const path = require('node:path');

const count = Number(process.env.SEED_DOCUMENT_COUNT || 22000);
if (!Number.isInteger(count) || count < 1) {
    throw new RangeError('SEED_DOCUMENT_COUNT must be a positive integer');
}

const terms = ['javascript', 'node', 'react', 'typescript', 'cache', 'database', 'mongodb', 'docker', 'algorithm', 'distributed', 'search', 'cluster', 'web', 'api', 'performance'];
const documents = Array.from({ length: count }, (_, index) => {
    const id = index + 1;
    const primary = terms[index % terms.length];
    const secondary = terms[(index * 7 + 3) % terms.length];
    return {
        id,
        title: `Document ${id}: ${primary} ${secondary}`,
        text: `This document covers ${primary} and ${secondary} for distributed cache and search benchmarking.`
    };
});

const output = process.env.SEED_OUTPUT
    ? path.resolve(process.env.SEED_OUTPUT)
    : path.join(__dirname, '..', 'corpus.seed.json');
fs.writeFileSync(output, JSON.stringify(documents, null, 2));
console.log(`Seeded ${count} documents into ${output}`);
