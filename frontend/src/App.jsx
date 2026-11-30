import { useEffect, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000';
const PAGE_LIMIT = 10;

export default function SearchInterface() {
    const [query, setQuery] = useState('');
    const [page, setPage] = useState(1);
    const [outcome, setOutcome] = useState({
        key: '',
        results: [],
        totalResults: 0,
        totalPages: 0,
        meta: null,
        error: ''
    });

    const trimmedQuery = query.trim();
    const requestKey = trimmedQuery ? `${trimmedQuery}::${page}` : '';

    useEffect(() => {
        if (!requestKey) return undefined;

        const controller = new AbortController();
        const timer = setTimeout(async () => {
            try {
                const response = await fetch(
                    `${API_URL}/api/search?q=${encodeURIComponent(trimmedQuery)}&page=${page}&limit=${PAGE_LIMIT}`,
                    { signal: controller.signal }
                );
                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    throw new Error(data.error || `Request failed (${response.status})`);
                }
                setOutcome({
                    key: requestKey,
                    results: data.results || [],
                    totalResults: data.totalResults ?? 0,
                    totalPages: data.totalPages ?? 0,
                    meta: data.meta || null,
                    error: ''
                });
            } catch (error) {
                if (error.name === 'AbortError') return;
                console.error('Search request failed:', error);
                setOutcome({
                    key: requestKey,
                    results: [],
                    totalResults: 0,
                    totalPages: 0,
                    meta: null,
                    error: error.message || 'Search request failed.'
                });
            }
        }, 300);

        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [requestKey, trimmedQuery, page]);

    const settled = requestKey !== '' && outcome.key === requestKey;
    const loading = requestKey !== '' && !settled;
    const results = settled ? outcome.results : [];
    const error = settled ? outcome.error : '';
    const meta = settled ? outcome.meta : null;
    const totalResults = settled ? outcome.totalResults : 0;
    const totalPages = settled ? outcome.totalPages : 0;

    const handleQueryChange = (e) => {
        setQuery(e.target.value);
        setPage(1);
    };

    return (
        <div className="max-w-2xl mx-auto p-6 font-sans">
            <input
                type="text"
                value={query}
                onChange={handleQueryChange}
                placeholder="Search documents..."
                className="w-full p-4 mb-4 border border-gray-300 rounded-xl shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500 transition-shadow"
            />

            {settled && !error && meta && (
                <div className="mb-4 flex items-center justify-between text-xs text-gray-500">
                    <span>
                        {totalResults} result{totalResults === 1 ? '' : 's'}
                        {totalPages > 1 ? ` · Page ${page} of ${totalPages}` : ''}
                    </span>
                    <span className="inline-flex items-center gap-2 font-mono">
                        <span
                            className={`px-2 py-0.5 rounded font-semibold ${
                                meta.cache === 'HIT' || meta.cache === 'COALESCED'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : 'bg-amber-50 text-amber-700'
                            }`}
                        >
                            {meta.cache}
                        </span>
                        <span>{meta.latencyMs} ms</span>
                    </span>
                </div>
            )}

            {loading && <p className="text-gray-500 mb-4 animate-pulse">Searching...</p>}

            {error && (
                <p className="text-red-600 bg-red-50 border border-red-200 rounded-xl px-4 py-3 mb-4 text-sm">
                    {error}
                </p>
            )}

            <div className="space-y-4">
                {results.map((doc) => (
                    <div
                        key={doc.id}
                        className="p-5 border border-gray-100 rounded-xl bg-white shadow-sm hover:shadow-md transition-shadow"
                    >
                        <h3 className="text-xl font-semibold text-gray-800">{doc.title}</h3>
                        <p className="text-gray-600 mt-2 leading-relaxed">{doc.text}</p>
                        <div className="mt-3 flex flex-wrap items-center gap-2 text-xs font-mono">
                            <span className="text-emerald-700 bg-emerald-50 px-2 py-1 rounded">
                                TF-IDF Score: {Number(doc.score).toFixed(4)}
                            </span>
                            {Array.isArray(doc.matchedTerms) && doc.matchedTerms.length > 0 && (
                                <span className="text-gray-500">
                                    matched: {doc.matchedTerms.join(', ')}
                                </span>
                            )}
                        </div>
                    </div>
                ))}

                {settled && !error && results.length === 0 && (
                    <p className="text-gray-500 text-center py-8">No matching documents found.</p>
                )}
            </div>

            {settled && !error && totalPages > 1 && (
                <div className="mt-6 flex items-center justify-between border-t border-gray-200 pt-4 text-sm">
                    <button
                        type="button"
                        disabled={page <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-gray-50"
                    >
                        Previous
                    </button>
                    <span className="text-gray-500 font-mono text-xs">
                        Page {page} / {totalPages}
                    </span>
                    <button
                        type="button"
                        disabled={page >= totalPages}
                        onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                        className="px-3 py-1.5 rounded-lg border border-gray-300 text-gray-700 disabled:opacity-40 disabled:cursor-not-allowed hover:bg-gray-50"
                    >
                        Next
                    </button>
                </div>
            )}
        </div>
    );
}
