const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const { search } = require('./search');
const { indexDocument, documentStore } = require('./engine');
const LRUCache = require('./lru');

const app = express();
app.use(cors());

const searchCache = new LRUCache(50);

try {
    const rawData = fs.readFileSync('./corpus.json', 'utf8');
    const corpus = JSON.parse(rawData);
    
    corpus.forEach(doc => indexDocument(doc));
    console.log("Database size:", documentStore.size);
    console.log(`Successfully indexed ${corpus.length} documents.`);
} catch (error) {
    console.error("Failed to load corpus.json. Make sure the file exists.", error);
}

const searchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60, 
    message: { error: "Too many requests. Please try again later." }
});

app.get('/api/search', searchLimiter, (req, res) => {
    const query = req.query.q || '';
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;

    if (!query) {
        return res.json({ totalResults: 0, page, totalPages: 0, results: [] });
    }

    // 1. Query Normalization
    const normalizedQuery = query.toLowerCase().split(/\s+/).sort().join(' ');
    const cacheKey = `${normalizedQuery}-page:${page}-limit:${limit}`;

    // 2. Hydration Helper: Maps pointers to actual full documents
    const hydrateResults = (pointers) => {
        return pointers.map(pointer => {
            const doc = documentStore.get(pointer.id);
            return doc ? { ...doc, score: pointer.score } : { id: pointer.id, score: pointer.score, error: "Document missing" };
        }).filter(doc => !doc.error);
    };

    // 3. Cache Interception (Hit)
    const cachedData = searchCache.get(cacheKey);
    if (cachedData) {
        console.log(`Cache HIT: Serving instant results for "${normalizedQuery}"`);
        return res.json({
            ...cachedData,
            results: hydrateResults(cachedData.results)
        });
    }
    
    console.log(`Cache MISS: Calculating results for "${query}"`);

    // 4. Compute Pointers (Miss)
    const allPointers = search(query);
    const startIndex = (page - 1) * limit;
    const endIndex = page * limit;
    const paginatedPointers = allPointers.slice(startIndex, endIndex);

    const cachePayload = {
        totalResults: allPointers.length,
        page,
        totalPages: Math.ceil(allPointers.length / limit),
        results: paginatedPointers
    };

    // 5. Store ONLY pointers in memory
    searchCache.set(cacheKey, cachePayload);

    // 6. Hydrate and serve
    res.json({
        ...cachePayload,
        results: hydrateResults(paginatedPointers)
    });
});

app.listen(3000, () => console.log('Search API Gateway running on port 3000'));