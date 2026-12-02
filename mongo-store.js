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

    return {
        async loadOrSeed(loadSeedDocuments) {
            let documents = await collection.find({}).toArray();
            if (documents.length === 0) {
                const seedDocuments = loadSeedDocuments();
                if (seedDocuments.length === 0) return [];
                await collection.bulkWrite(
                    seedDocuments.map((document) => ({
                        updateOne: {
                            filter: { _id: document.id },
                            update: {
                                $setOnInsert: {
                                    title: document.title,
                                    text: document.text
                                }
                            },
                            upsert: true
                        }
                    })),
                    { ordered: false }
                );
                documents = await collection.find({}).toArray();
            }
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

        close() {
            return client.close();
        }
    };
}

module.exports = { createMongoDocumentStore, mapDocument };
