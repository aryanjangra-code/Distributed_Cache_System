'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    readConfig,
    normalizeOrigins,
    parseTrustProxy
} = require('../config');
const { redact } = require('../logger');
const { processText } = require('../processor');
const {
    clearIndex,
    indexDocument,
    removeDocument,
    getCorpusFingerprint
} = require('../engine');
const { percentile, aggregate } = require('../scripts/benchmark');
const { validateCorpus, batchUpsert } = require('../scripts/seed-atlas');

test('central config validates production and development differences', () => {
    const development = readConfig({
        NODE_ENV: 'development',
        CACHE_MODE: 'local',
        CORS_ORIGINS: ' https://example.com/ '
    });
    assert.equal(development.production, false);
    assert.equal(development.corsOrigins[0], 'https://example.com');

    assert.throws(() => readConfig({
        NODE_ENV: 'production',
        CACHE_MODE: 'cluster',
        NODES: 'a@127.0.0.1:7001',
        NODE_SECRET: 'dev-secret',
        CORS_ORIGINS: '',
        ADMIN_TOKEN: '',
        MONGODB_URI: ''
    }), /Invalid production configuration/);

    assert.throws(() => readConfig({
        NODE_ENV: 'development',
        CACHE_MODE: 'cluster',
        CACHE_VNODES: '0'
    }), /CACHE_VNODES/);
});

test('origin and trust proxy parsing is normalized', () => {
    assert.deepEqual(normalizeOrigins(' https://one.example/ ,https://two.example '),
        ['https://one.example', 'https://two.example']);
    assert.equal(parseTrustProxy('loopback'), 'loopback');
    assert.equal(parseTrustProxy('2'), 2);
    assert.deepEqual(parseTrustProxy('10.0.0.0/8,172.16.0.0/12'),
        ['10.0.0.0/8', '172.16.0.0/12']);
});

test('logger redacts secrets and Mongo credentials', () => {
    const redacted = redact('mongodb://user:password@example.com/db ADMIN_TOKEN=secret NODE_SECRET=key');
    assert.doesNotMatch(redacted, /password|secret|NODE_SECRET=key/);
    assert.match(redacted, /\[REDACTED\]|mongodb:\/\/user:\*\*\*@/);
});

test('Unicode tokenizer indexes Hindi and accented text', () => {
    assert.deepEqual(processText('नमस्ते दुनिया'), ['नमस्ते', 'दुनिया']);
    assert.deepEqual(processText('Résumé déjà vu'), ['résumé', 'déjà', 'vu']);
    clearIndex();
    indexDocument({ id: 'hindi', title: 'नमस्ते', text: 'हिन्दी खोज परीक्षण' });
    indexDocument({ id: 'accent', title: 'Résumé', text: 'déjà vu' });
    assert.equal(processText('नमस्ते')[0], 'नमस्ते');
    assert.equal(processText('Résumé')[0], 'résumé');
});

test('corpus fingerprint is order-independent and mutation-sensitive', () => {
    clearIndex();
    indexDocument({ id: 1, title: 'Alpha', text: 'One' });
    indexDocument({ id: 2, title: 'Beta', text: 'Two' });
    const original = getCorpusFingerprint();
    clearIndex();
    indexDocument({ id: 2, title: 'Beta', text: 'Two' });
    indexDocument({ id: 1, title: 'Alpha', text: 'One' });
    assert.equal(getCorpusFingerprint(), original);
    assert.equal(removeDocument(1), true);
    assert.notEqual(getCorpusFingerprint(), original);
});

test('benchmark percentile and aggregation fixed input', () => {
    assert.equal(percentile([1, 2, 3, 4], 0.50), 2);
    const report = aggregate([
        { latencyMs: 10, status: 200, cache: 'HIT' },
        { latencyMs: 20, status: 200, cache: 'MISS' }
    ], 100);
    assert.equal(report.requests, 2);
    assert.equal(report.statusCodes['200'], 2);
    assert.equal(report.cacheStatus.HIT, 1);
});

test('Atlas seeding validates and batches 1000-document groups', async () => {
    assert.throws(() => validateCorpus([{ id: 1, title: 'x' }]), /title and text/);
    const calls = [];
    const collection = {
        async bulkWrite(operations) {
            calls.push(operations.length);
            return { upsertedCount: operations.length, matchedCount: 0 };
        }
    };
    const documents = Array.from({ length: 2501 }, (_, index) => ({
        id: index + 1,
        title: `Title ${index}`,
        text: `Text ${index}`
    }));
    const result = await batchUpsert(collection, documents);
    assert.deepEqual(calls, [1000, 1000, 501]);
    assert.equal(result.upserted, 2501);
});
