'use strict';

const { MongoClient } = require('mongodb');

function mapDocument(document) {
    return {
        id: document.id === undefined ? document._id : document.id,
        title: document.title,
        text: document.text
    };
}

async function createMongoDocumentStore({ uri, dbName = 'distributed_cache' }) {
    if (typeof uri !== 'string' || uri.trim() === '') {
        throw new TypeError('MongoDB URI must be a non-empty string');
    }

    const client = new MongoClient(uri);
    await client.connect();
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

        close() {
            return client.close();
        }
    };
}

module.exports = { createMongoDocumentStore, mapDocument };
