'use strict';

const { MongoClient } = require('mongodb');

function mapDocument(document) {
    return {
        id: document.id === undefined ? document._id : document.id,
        title: document.title,
        text: document.text
    };
}

async function createMongoDocumentStore({
    uri,
    dbName = 'distributed_cache',
    serverSelectionTimeoutMS = 10000,
    connectTimeoutMS = 10000
}) {
    if (typeof uri !== 'string' || uri.trim() === '') {
        throw new TypeError('MongoDB URI must be a non-empty string');
    }

    const client = new MongoClient(uri, {
        serverSelectionTimeoutMS,
        connectTimeoutMS
    });
    try {
        await client.connect();
    } catch (error) {
        await client.close().catch(() => {});
        throw new Error('MongoDB connection failed');
    }
    const collection = client.db(dbName).collection('documents');
    const metadataCollection = client.db(dbName).collection('metadata');

    return {
        async loadDocuments() {
            const documents = await collection.find({}).toArray();
            return documents.map(mapDocument);
        },

        async insert(document) {
            await collection.insertOne({
                _id: document.id,
                title: document.title,
                text: document.text
            });
        },

        async delete(id) {
            const result = await collection.deleteOne({
                $or: [{ _id: id }, { id }]
            });
            return result.deletedCount === 1;
        },

        async loadCacheCorpusVersion() {
            const metadata = await metadataCollection.findOne({ _id: 'cache-corpus-version' });
            return Number.isSafeInteger(metadata?.value) && metadata.value >= 1
                ? metadata.value
                : 1;
        },

        async saveCacheCorpusVersion(version) {
            await metadataCollection.updateOne(
                { _id: 'cache-corpus-version' },
                { $set: { value: version } },
                { upsert: true }
            );
        },

        async bumpCacheCorpusVersion() {
            const result = await metadataCollection.findOneAndUpdate(
                { _id: 'cache-corpus-version' },
                { $inc: { value: 1 } },
                { upsert: true, returnDocument: 'after' }
            );
            return result?.value ?? result?.value?.value ?? 1;
        },

        async initializeIdCounter() {
            const documents = await collection.find({}, { projection: { _id: 1, id: 1 } }).toArray();
            let maxId = 0;
            for (const document of documents) {
                const candidates = [document.id, document._id];
                for (const candidate of candidates) {
                    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > maxId) {
                        maxId = candidate;
                    }
                }
            }
            await metadataCollection.updateOne(
                { _id: 'document-id-counter' },
                [{ $set: { value: { $max: [{ $ifNull: ['$value', 0] }, maxId] } } }],
                { upsert: true }
            );
        },

        async allocateDocumentId() {
            const result = await metadataCollection.findOneAndUpdate(
                { _id: 'document-id-counter' },
                { $inc: { value: 1 } },
                { upsert: true, returnDocument: 'after' }
            );
            if (typeof result?.value === 'number') return result.value;
            if (typeof result?.value?.value === 'number') return result.value.value;
            throw new Error('Document ID counter did not return a numeric value');
        },

        close() {
            return client.close();
        }
    };
}

module.exports = { createMongoDocumentStore, mapDocument };
