'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { MongoClient } = require('mongodb');

function validateCorpus(corpus) {
    if (!Array.isArray(corpus)) throw new Error('Seed input must be a JSON array');
    const ids = new Set();
    corpus.forEach((doc, index) => {
        if (!doc || typeof doc !== 'object') throw new Error(`Document ${index} must be an object`);
        if (doc.id === undefined || doc.id === null) throw new Error(`Document ${index} is missing id`);
        if (typeof doc.title !== 'string' || typeof doc.text !== 'string') {
            throw new Error(`Document ${index} must have string title and text`);
        }
        if (ids.has(doc.id)) throw new Error(`Duplicate document id at index ${index}`);
        ids.add(doc.id);
    });
    return corpus;
}

async function batchUpsert(collection, documents, batchSize = 1000) {
    let upserted = 0;
    let matched = 0;
    for (let index = 0; index < documents.length; index += batchSize) {
        const batch = documents.slice(index, index + batchSize);
        const operations = batch.map((doc) => ({
            updateOne: {
                filter: { $or: [{ _id: doc.id }, { id: doc.id }] },
                update: { $set: { id: doc.id, title: doc.title, text: doc.text } },
                upsert: true
            }
        }));
        const result = await collection.bulkWrite(operations, { ordered: false });
        upserted += result.upsertedCount || 0;
        matched += result.matchedCount || 0;
    }
    return { upserted, matched };
}

async function main(argv = process.argv.slice(2), env = process.env) {
    const dryRun = argv.includes('--dry-run');
    const replace = argv.includes('--replace');
    const confirm = argv.includes('--confirm');
    if (replace && !confirm) throw new Error('--replace requires --confirm');
    const input = env.SEED_INPUT
        ? path.resolve(env.SEED_INPUT)
        : path.join(process.cwd(), 'corpus.json');
    const corpus = validateCorpus(JSON.parse(fs.readFileSync(input, 'utf8')));
    if (dryRun) {
        console.log(`Validated ${corpus.length} documents`);
        return;
    }
    if (!env.MONGODB_URI) throw new Error('MONGODB_URI is required');

    const client = new MongoClient(env.MONGODB_URI, {
        serverSelectionTimeoutMS: Number(env.MONGODB_TIMEOUT_MS || 10000),
        connectTimeoutMS: Number(env.MONGODB_TIMEOUT_MS || 10000)
    });
    try {
        await client.connect();
        const db = client.db(env.MONGODB_DB || 'distributed_cache');
        const documents = db.collection('documents');
        const metadata = db.collection('metadata');
        if (replace) await documents.deleteMany({});
        const result = await batchUpsert(documents, corpus);
        const numericIds = corpus.map((doc) => doc.id).filter((id) => typeof id === 'number' && Number.isInteger(id));
        const maxId = numericIds.length ? Math.max(...numericIds) : 0;
        await metadata.updateOne(
            { _id: 'document-id-counter' },
            { $set: { value: maxId } },
            { upsert: true }
        );
        await metadata.updateOne(
            { _id: 'cache-corpus-version' },
            { $inc: { value: 1 } },
            { upsert: true }
        );
        console.log(`Seeded ${corpus.length} documents (upserted ${result.upserted}, matched ${result.matched})`);
    } catch (error) {
        throw new Error(error.message === 'MONGODB_URI is required'
            ? error.message
            : 'MongoDB seeding failed');
    } finally {
        await client.close();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { validateCorpus, batchUpsert, main };
