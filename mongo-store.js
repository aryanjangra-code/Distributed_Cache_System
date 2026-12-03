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

        close() {
            return client.close();
        }
    };
}

module.exports = { createMongoDocumentStore, mapDocument };
