import { useEffect, useRef, useState } from 'react';

const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? 'http://localhost:3000' : '');
const PAGE_LIMIT = 10;

const Icon = ({ name, size = 16, className = '' }) => {
    const paths = {
        search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
        ring: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="3" r="1.5" fill="currentColor" /><circle cx="20" cy="16" r="1.5" fill="currentColor" /><circle cx="4" cy="16" r="1.5" fill="currentColor" /></>,
        cache: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" /><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" /></>,
        corpus: <><path d="M4 6h16M4 12h16M4 18h10" /></>,
        sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" /></>,
        moon: <><path d="M20 15.2A8.5 8.5 0 0 1 8.8 4 8.5 8.5 0 1 0 20 15.2Z" /></>
    };
    return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
            {paths[name]}
        </svg>
    );
};

const formatBytes = (bytes) => {
    if (!bytes) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

async function apiFetch(path, options) {
    let response;
    try {
        response = await fetch(`${API_URL}${path}`, options);
    } catch {
        throw new Error('server is waking up');
    }
    const data = await response.json().catch(() => ({}));
    if (response.status === 403) throw new Error(data.error || 'Origin is blocked');
    if (response.status === 429) throw new Error('Rate limit reached');
    if (response.status === 401) throw new Error('401: Admin session expired');
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
}

export default function App() {
    const [theme, setTheme] = useState(() => localStorage.getItem('cachegrid-theme') || 'light');
    const [activeTab, setActiveTab] = useState('search');
    const [query, setQuery] = useState('c++ algorithms');
    const [page, setPage] = useState(1);
    const [bypass, setBypass] = useState(false);
    const [outcome, setOutcome] = useState({ key: '', results: [], totalResults: 0, totalPages: 0, capped: false, pointerCap: 500, meta: null, error: '' });
    const [stats, setStats] = useState(null);
    const [cacheView, setCacheView] = useState({ stats: null, entries: [] });
    const [documents, setDocuments] = useState([]);
    const [documentPage, setDocumentPage] = useState(1);
    const [documentMeta, setDocumentMeta] = useState({ total: 0, totalPages: 0 });
    const [adminToken, setAdminToken] = useState('');
    const [unlockInput, setUnlockInput] = useState('');
    const [indexStats, setIndexStats] = useState(null);
    const [loading, setLoading] = useState(false);
    const [notice, setNotice] = useState('');
    const [manualKey, setManualKey] = useState('demo:ring-probe');
    const [manualValue, setManualValue] = useState('{"owner":"gateway"}');
    const [manualTtl, setManualTtl] = useState(120);
    const [docTitle, setDocTitle] = useState('');
    const [docText, setDocText] = useState('');
    const searchInputRef = useRef(null);

    useEffect(() => {
        document.documentElement.dataset.theme = theme;
        localStorage.setItem('cachegrid-theme', theme);
    }, [theme]);

    useEffect(() => {
        let mounted = true;
        let timer;
        let delay = 5000;
        const refresh = async () => {
            if (document.hidden) {
                timer = setTimeout(refresh, delay);
                return;
            }
            try {
                const [statsData, cacheData] = await Promise.all([
                    apiFetch('/api/stats'),
                    apiFetch('/api/cache' + (adminToken ? '?values=1' : ''))
                ]);
                if (!mounted) return;
                setStats(statsData);
                setCacheView(cacheData);
                setNotice('');
                delay = 5000;
            } catch (error) {
                if (!mounted) return;
                setNotice(error.message);
                delay = Math.min(delay * 2, 60000);
            }
            timer = setTimeout(refresh, delay);
        };
        refresh();
        return () => {
            mounted = false;
            if (timer) clearTimeout(timer);
        };
    }, [adminToken]);

    useEffect(() => {
        if (activeTab !== 'corpus') return undefined;
        let mounted = true;
        apiFetch(`/api/documents?page=${documentPage}&limit=25`)
            .then((data) => {
                if (!mounted) return;
                setDocuments(data.documents || []);
                setDocumentMeta({ total: data.total || 0, totalPages: data.totalPages || 0 });
                setIndexStats(data.stats || null);
            })
            .catch((error) => setNotice(error.message));
        return () => { mounted = false; };
    }, [activeTab, documentPage]);

    useEffect(() => {
        const handleShortcut = (event) => {
            if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
                event.preventDefault();
                setActiveTab('search');
                requestAnimationFrame(() => searchInputRef.current?.focus());
            }
        };
        window.addEventListener('keydown', handleShortcut);
        return () => window.removeEventListener('keydown', handleShortcut);
    }, []);

    const executeSearch = async (requestQuery = query, requestPage = page, useBypass = bypass) => {
        const trimmed = requestQuery.trim();
        if (!trimmed) {
            setOutcome({ key: '', results: [], totalResults: 0, totalPages: 0, capped: false, pointerCap: 500, meta: null, error: '' });
            setLoading(false);
            return;
        }
        const key = `${trimmed}::${requestPage}::${useBypass ? 'bypass' : 'cache'}`;
        setLoading(true);
        try {
            const data = await apiFetch(
                `/api/search?q=${encodeURIComponent(trimmed)}&page=${requestPage}&limit=${PAGE_LIMIT}${useBypass ? '&bypass=1' : ''}`
            );
            setOutcome({
                key,
                results: data.results || [],
                totalResults: data.totalResults ?? 0,
                totalPages: data.totalPages ?? 0,
                capped: data.capped ?? false,
                pointerCap: data.pointerCap ?? 500,
                meta: data.meta || null,
                error: ''
            });
        } catch (error) {
            setOutcome({ key, results: [], totalResults: 0, totalPages: 0, capped: false, pointerCap: 500, meta: null, error: error.message });
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        const timer = setTimeout(() => executeSearch(query, page, bypass), 300);
        return () => clearTimeout(timer);
        // Search is deliberately debounced; page and bypass changes trigger a new request.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [query, page, bypass]);

    useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(''), 4000);
        return () => clearTimeout(timer);
    }, [notice]);

    const refreshCache = async () => {
        try {
            const [statsData, cacheData] = await Promise.all([
                apiFetch('/api/stats'),
                apiFetch('/api/cache' + (adminToken ? '?values=1' : ''))
            ]);
            setStats(statsData);
            setCacheView(cacheData);
        } catch (error) {
            setNotice(error.message);
        }
    };

    const handleManualSet = async (event) => {
        event.preventDefault();
        try {
            await apiFetch('/api/cache', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(adminToken ? { 'x-admin-token': adminToken } : {})
                },
                body: JSON.stringify({
                    key: manualKey,
                    value: (() => {
                        try { return JSON.parse(manualValue); } catch { return manualValue; }
                    })(),
                    ttlMs: manualTtl * 1000
                })
            });
            setNotice(`Stored ${manualKey}`);
            await refreshCache();
        } catch (error) {
            setNotice(error.message);
        }
    };

    const handleDeleteKey = async (key) => {
        await apiFetch(`/api/cache?key=${encodeURIComponent(key)}`, {
            method: 'DELETE',
            headers: adminToken ? { 'x-admin-token': adminToken } : {}
        });
        await refreshCache();
    };

    const handleFlush = async () => {
        await apiFetch('/api/cache', {
            method: 'DELETE',
            headers: adminToken ? { 'x-admin-token': adminToken } : {}
        });
        setNotice('Cache flushed');
        await refreshCache();
    };

    const handleAddDocument = async (event) => {
        event.preventDefault();
        try {
            await apiFetch('/api/documents', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(adminToken ? { 'x-admin-token': adminToken } : {})
                },
                body: JSON.stringify({ title: docTitle, text: docText })
            });
            setDocTitle('');
            setDocText('');
            setNotice('Document indexed');
            await refreshCache();
            await executeSearch(query, 1, bypass);
        } catch (error) {
            if (error.message.startsWith('401')) setAdminToken('');
            setNotice(error.message);
        }
    };

    const handleDeleteDocument = async (id) => {
        try {
            await apiFetch(`/api/documents/${id}`, {
                method: 'DELETE',
                headers: adminToken ? { 'x-admin-token': adminToken } : {}
            });
            setNotice(`Document ${id} removed`);
            await refreshCache();
            await executeSearch(query, 1, bypass);
        } catch (error) {
            setNotice(error.message);
        }
    };

    const cacheStats = cacheView.stats || stats?.cache || {};
    const clusterMode = stats?.cacheMode === 'cluster';
    const nodes = stats
        ? clusterMode
            ? (Array.isArray(cacheStats.perNode) ? cacheStats.perNode : [])
            : [{
                nodeId: 'gateway-local',
                online: true,
                ...cacheStats
            }]
        : [];
    const onlineNodes = nodes.filter((node) => node.online === true);
    const routeNode = outcome.meta?.routeNode ?? null;
    const ownerLabel = routeNode || (outcome.meta && stats && !clusterMode ? 'gateway-local' : null);
    const hitRate = cacheStats.lookups
        ? ((cacheStats.hits / cacheStats.lookups) * 100).toFixed(1)
        : '0.0';
    const currentStatus = outcome.meta?.cache;
    const tabItems = [
        ['search', 'Search & Trace', 'search'],
        ['topology', 'Hash Ring & Nodes', 'ring'],
        ['cache', 'LRU Inspector', 'cache'],
        ['corpus', 'Corpus & Versions', 'corpus']
    ];

    return (
        <div className="app-shell">
            <header className="command-bar">
                <div className="command-inner">
                    <div className="brand-row">
                        <div className="brand">
                            <div className="brand-mark" aria-hidden="true">
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                                    <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeWidth="1.6" strokeOpacity=".35" />
                                    <path d="M12 3.5A8.5 8.5 0 0 1 20.5 12" stroke="var(--primary)" strokeWidth="2" strokeLinecap="round" />
                                    <circle cx="12" cy="3.5" r="2" fill="var(--primary)" />
                                    <circle cx="20.5" cy="12" r="2" fill="var(--chart-2)" />
                                    <circle cx="6.2" cy="18.2" r="2" fill="var(--chart-3)" />
                                </svg>
                            </div>
                            <span className="brand-name">CacheGrid</span>
                            <span className="version-chip mono">index v{indexStats?.version ?? stats?.index?.version ?? 0}</span>
                        </div>
                        <div className="header-actions">
                            {adminToken ? (
                                <button type="button" className="icon-button" onClick={() => setAdminToken('')} title="Lock admin controls">Admin unlocked</button>
                            ) : (
                                <form onSubmit={(event) => { event.preventDefault(); if (unlockInput.trim()) { setAdminToken(unlockInput.trim()); setUnlockInput(''); } }} className="admin-unlock">
                                    <input type="password" value={unlockInput} onChange={(event) => setUnlockInput(event.target.value)} placeholder="Admin token" aria-label="Admin token" />
                                    <button type="submit" className="icon-button">Unlock admin</button>
                                </form>
                            )}
                            <span className="node-chip" role="status" aria-live="polite" aria-atomic="true">
                                <span className={`health-dot ${stats && onlineNodes.length === nodes.length ? 'is-up' : 'is-down'}`} />
                                {!stats ? 'Connecting' : clusterMode
                                    ? `${onlineNodes.length}/${nodes.length} nodes up`
                                    : 'Local cache up'}
                            </span>
                            <button type="button" className="icon-button" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')} aria-label="Toggle theme" title="Toggle theme">
                                <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
                            </button>
                        </div>
                    </div>
                    <nav className="tab-nav" aria-label="Primary sections">
                        {tabItems.map(([id, label, icon]) => (
                            <button type="button" key={id} className={`tab-button ${activeTab === id ? 'active' : ''}`} onClick={() => setActiveTab(id)}>
                                <Icon name={icon} size={14} />{label}
                            </button>
                        ))}
                    </nav>
                </div>
            </header>

            <main className="workspace">
                {notice && <div className="notice" role="status">{notice}</div>}
                <section className="kpi-grid" aria-label="Cluster summary">
                    <Kpi label="Cluster Hit Rate" right="live" value={`${hitRate}%`} detail={`${cacheStats.hits ?? 0} / ${cacheStats.lookups ?? 0}`} />
                    <Kpi
                        label="Active Nodes"
                        right={stats ? (clusterMode ? 'cluster' : 'local cache') : 'connecting'}
                        value={stats ? `${onlineNodes.length} / ${nodes.length}` : '—'}
                        detail={stats ? `${nodes.length - onlineNodes.length} offline` : 'waiting for gateway'}
                    />
                    <Kpi label="Cached Keys" right={formatBytes(cacheStats.bytesUsed)} value={String(cacheStats.size ?? 0)} detail={`${cacheStats.evictions ?? 0} evicted`} />
                    <Kpi label="Last Lookup" right={outcome.meta?.cacheKey ? 'keyed' : '—'} value={outcome.meta?.latencyMs != null ? `${outcome.meta.latencyMs} ms` : '—'} detail={currentStatus || 'awaiting query'} />
                </section>

                {activeTab === 'search' && (
                    <div className="panel-enter stack">
                        <section className="card search-card">
                            <form className="search-row" onSubmit={(event) => { event.preventDefault(); executeSearch(query, 1, bypass); setPage(1); }}>
                                <div className="search-input-wrap">
                                    <Icon name="search" size={16} className="search-icon" />
                                    <input ref={searchInputRef} value={query} onChange={(event) => { setQuery(event.target.value); setPage(1); }} placeholder="Search corpus (press / to focus)..." aria-label="Search documents" />
                                    <kbd>/</kbd>
                                </div>
                                <label className="bypass-control"><input type="checkbox" checked={bypass} onChange={(event) => setBypass(event.target.checked)} />Bypass cache</label>
                                <button type="submit" className="primary-button">Execute</button>
                            </form>
                            <div className="samples"><span>Try:</span>{['c++ algorithms', 'algorithms c++', 'react architecture', 'easier', 'node.js'].map((sample) => <button type="button" key={sample} onClick={() => { setQuery(sample); setPage(1); }}>{sample}</button>)}</div>
                            <div className="trace-section">
                                <div className="trace-heading"><span>Request Routing Trace</span><span className="mono">{outcome.meta ? `${outcome.meta.cache} · ${outcome.meta.latencyMs} ms` : 'Run a query to inspect routing'}</span></div>
                                <div className="trace-grid">
                                    {outcome.meta ? (
                                        <>
                                            <TraceStep index="1" label="Normalize Key" value={outcome.meta.cacheKey} sub="deduped + sorted" />
                                            <TraceStep index="2" label="Hash Owner" value={ownerLabel || 'unavailable'} sub={routeNode ? 'consistent hash ring' : 'in-process cache'} />
                                            <TraceStep index="3" label="Ring Owner" value={ownerLabel || 'unavailable'} sub={routeNode ? 'selected for this query' : clusterMode ? 'no live cache node available' : 'local cache'} />
                                            <TraceStep index="4" label="Cache" value={outcome.meta.cache} sub={outcome.meta.cache === 'HIT' ? 'RAM return' : 'index fallback'} accent={outcome.meta.cache === 'HIT'} />
                                            <TraceStep index="5" label="Hydrate" value={`${outcome.totalResults} docs`} sub={`${outcome.meta.latencyMs} ms total`} />
                                        </>
                                    ) : Array.from({ length: 5 }, (_, i) => <TraceStep key={i} index={i + 1} label="Waiting" value="—" sub="" />)}
                                </div>
                            </div>
                        </section>

                        <section className="card results-card">
                            <div className="card-heading">
                                <div><span>Ranked Documents</span><span className="mono muted">{loading ? 'searching...' : `${outcome.totalResults} matches`}</span></div>
                                <span className="mono muted">{outcome.meta?.cacheKey || ''}</span>
                            </div>
                            {outcome.capped && (
                                <div className="notice">Showing top {outcome.pointerCap} of {outcome.totalResults} results</div>
                            )}
                            {outcome.error && <div className="error-state">{outcome.error}</div>}
                            {!outcome.error && outcome.results.length === 0 && !loading && <div className="empty-state">No matching documents found.</div>}
                            {outcome.results.map((doc) => (
                                <article className="result-row" key={doc.id}>
                                    <div className="result-title"><h3>{doc.title}</h3><span className="score-chip mono">score {Number(doc.score).toFixed(4)}</span></div>
                                    <p>{doc.text}</p>
                                    {doc.matchedTerms?.length > 0 && <div className="term-list">{doc.matchedTerms.map((term) => <span className="mono" key={term}>{term}</span>)}</div>}
                                </article>
                            ))}
                            {outcome.totalPages > 1 && (
                                <div className="pagination">
                                    <button type="button" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>Previous</button>
                                    <span className="mono">Page {page} / {outcome.totalPages}</span>
                                    <button type="button" disabled={page >= outcome.totalPages} onClick={() => setPage((value) => Math.min(outcome.totalPages, value + 1))}>Next</button>
                                </div>
                            )}
                        </section>
                    </div>
                )}

                {activeTab === 'topology' && (
                    <div className="panel-enter topology-grid">
                        <section className="card ring-card">
                            <div className="card-heading">
                                <div>
                                    <h2>{clusterMode ? 'Cluster Membership' : 'Local Cache'}</h2>
                                    <p>{clusterMode ? 'Live node health reported by the gateway.' : 'The gateway is using its in-process cache.'}</p>
                                </div>
                                <span className="mono muted">{stats ? `${onlineNodes.length}/${nodes.length} up` : 'connecting'}</span>
                            </div>
                            <div className="ring-layout">
                                <svg
                                    viewBox="0 0 300 300"
                                    className="hash-ring"
                                    role="img"
                                    aria-label={`${clusterMode ? 'Cluster' : 'Local cache'} membership: ${onlineNodes.length} of ${nodes.length} nodes up${ownerLabel ? `; last query owner ${ownerLabel}` : ''}`}
                                >
                                    <circle cx="150" cy="150" r="104" fill="none" stroke="var(--border)" strokeWidth="1" strokeDasharray="2 4" />
                                    <path d="M150 46 A104 104 0 1 1 149.9 46" fill="none" stroke="var(--primary)" strokeWidth="7" strokeLinecap="round" opacity=".9" />
                                    {nodes.map((node, index) => {
                                        const angle = (index / Math.max(nodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
                                        const color = ['var(--primary)', 'var(--chart-2)', 'var(--chart-3)'][index % 3];
                                        const isOwner = node.nodeId === ownerLabel;
                                        return (
                                            <g key={node.nodeId}>
                                                <title>{`${node.nodeId}: ${node.online ? 'up' : 'down'}${isOwner ? ', last query owner' : ''}`}</title>
                                                <circle
                                                    cx={150 + Math.cos(angle) * 120}
                                                    cy={150 + Math.sin(angle) * 120}
                                                    r={isOwner ? 8 : 6}
                                                    fill={node.online ? color : 'var(--placeholder)'}
                                                    stroke={isOwner ? 'var(--foreground)' : 'var(--card)'}
                                                    strokeWidth={isOwner ? 3 : 2}
                                                />
                                            </g>
                                        );
                                    })}
                                    <circle cx="150" cy="150" r="60" fill="var(--content)" stroke="var(--border)" />
                                    <text x="150" y="142" textAnchor="middle" fill="var(--muted-foreground)" fontSize="12" className="mono">{onlineNodes.length} / {nodes.length} UP</text>
                                    <text x="150" y="162" textAnchor="middle" fill="var(--foreground)" fontSize="13" fontWeight="600" className="mono">{clusterMode ? 'cache nodes' : 'local cache'}</text>
                                </svg>
                                <div className="ring-details">
                                    <h3>Last Query Owner</h3>
                                    <div className="owner-callout">
                                        <span className="mono">{outcome.meta ? ownerLabel || 'unavailable' : 'No query yet'}</span>
                                        <span className={`status-badge ${outcome.meta?.cache === 'HIT' ? 'status-hit' : 'status-miss'}`}>
                                            {outcome.meta?.cache || '—'}
                                        </span>
                                    </div>
                                    <p>{outcome.meta
                                        ? `Route reported for "${outcome.meta.cacheKey}".`
                                        : 'Run a search to see which node owns its cache key.'}</p>
                                    <p className="topology-note">Node positions show membership only; actual hash-token positions are not exposed by the gateway.</p>
                                </div>
                            </div>
                        </section>

                        <section className="card node-list-card" aria-label="Cache node statistics">
                            <div className="card-heading">
                                <div><h2>Node Health & Stats</h2><p>Refreshed with gateway metrics every five seconds.</p></div>
                                <span className="mono muted">{nodes.length} configured</span>
                            </div>
                            {!stats ? (
                                <div className="empty-state">Waiting for gateway stats.</div>
                            ) : nodes.length === 0 ? (
                                <div className="empty-state">No cache nodes are configured.</div>
                            ) : (
                                <div className="node-grid">
                                    {nodes.map((node, index) => {
                                        const nodeHits = node.hits ?? 0;
                                        const nodeMisses = node.misses ?? 0;
                                        const nodeHitRate = nodeHits + nodeMisses
                                            ? ((nodeHits / (nodeHits + nodeMisses)) * 100).toFixed(1)
                                            : '0.0';
                                        const isOwner = node.nodeId === ownerLabel;
                                        return (
                                            <article
                                                className={`node-card ${node.online ? 'is-online' : 'is-offline'}`}
                                                key={node.nodeId}
                                                style={{ '--node-color': ['var(--primary)', 'var(--chart-2)', 'var(--chart-3)'][index % 3] }}
                                            >
                                                <div className="node-title">
                                                    <span className={`health-dot ${node.online ? 'is-up' : 'is-down'}`} />
                                                    <span className="mono node-id">{node.nodeId}</span>
                                                    {isOwner && <span className="owner-badge">last owner</span>}
                                                    <span className={`node-status ${node.online ? '' : 'is-offline'}`}>{node.online ? 'up' : 'down'}</span>
                                                </div>
                                                {!node.online && node.error && <p className="node-error">{node.error}</p>}
                                                <dl>
                                                    <div><dt>Entries</dt><dd>{node.size ?? 0} / {node.capacity ?? 0}</dd></div>
                                                    <div><dt>Hits / Misses</dt><dd>{nodeHits} / {nodeMisses}</dd></div>
                                                    <div><dt>Hit rate</dt><dd>{nodeHitRate}%</dd></div>
                                                    <div><dt>Memory</dt><dd>{formatBytes(node.bytesUsed)}</dd></div>
                                                </dl>
                                            </article>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    </div>
                )}

                {activeTab === 'cache' && (
                    <div className="panel-enter stack">
                        <section className="card cache-controls">
                            <div className="card-heading"><div><h2>Doubly Linked List Cache Inspector</h2><p>{adminToken ? 'Admin controls unlocked.' : 'Read-only visitor view.'}</p></div><button type="button" className="danger-button" onClick={handleFlush} disabled={!adminToken}>Flush Cache</button></div>
                            <form className="manual-set" onSubmit={handleManualSet}>
                                <input value={manualKey} onChange={(event) => setManualKey(event.target.value)} placeholder="Cache key" aria-label="Cache key" className="mono" />
                                <input value={manualValue} onChange={(event) => setManualValue(event.target.value)} placeholder="Opaque string value" aria-label="Cache value" className="mono" />
                                <input type="number" min="1" max="3600" value={manualTtl} onChange={(event) => setManualTtl(Number(event.target.value))} aria-label="TTL seconds" className="mono" />
                                <button type="submit" className="primary-button" disabled={!adminToken}>SET</button>
                            </form>
                        </section>
                        <section className="card table-card">
                            <div className="table-wrap"><table><thead><tr><th>Rank</th><th>Key</th><th>Owner</th><th>Hits</th><th>Size</th><th>TTL Left</th><th className="align-right">Actions</th></tr></thead>
                                <tbody>{cacheView.entries.length ? cacheView.entries.map((entry) => (
                                    <tr key={`${entry.nodeId || 'gateway-local'}:${entry.key}`}>
                                        <td className="mono">#{entry.rank}</td><td className="mono key-cell" title={entry.key}>{entry.key}</td><td className="mono"><span className="owner-dot" />{entry.nodeId || 'gateway-local'}</td><td className="mono">{entry.hits}</td><td className="mono">{formatBytes(entry.sizeBytes)}</td><td className="mono">{entry.ttlRemainingMs == null ? 'forever' : `${Math.max(0, Math.round(entry.ttlRemainingMs / 1000))}s`}</td>
                                        <td className="align-right"><button type="button" className="row-button" onClick={() => handleDeleteKey(entry.key)} disabled={!adminToken}>DEL</button></td>
                                    </tr>
                                )) : <tr><td colSpan="7" className="empty-state">No cached entries.</td></tr>}</tbody>
                            </table></div>
                        </section>
                    </div>
                )}

                {activeTab === 'corpus' && (
                    <div className="panel-enter corpus-grid">
                        <section className="card add-document">
                            <div><h2>Versioned Invalidation</h2><p>Document writes update the in-memory origin index and invalidate the local cache.</p></div>
                            <form onSubmit={handleAddDocument}>
                                <label htmlFor="doc-title">Title</label><input id="doc-title" required maxLength={200} value={docTitle} onChange={(event) => setDocTitle(event.target.value)} placeholder="e.g. Mastering Consistent Hashing" />
                                <label htmlFor="doc-text">Body text</label><textarea id="doc-text" required maxLength={5000} rows="4" value={docText} onChange={(event) => setDocText(event.target.value)} placeholder="Virtual nodes keep key distribution balanced during failover..." />
                                <button type="submit" className="primary-button" disabled={!adminToken}>Index Document</button>
                            </form>
                            <div className="current-prefix mono">Current index version: v{indexStats?.version ?? 0}</div>
                        </section>
                        <section className="card document-card">
                            <div className="card-heading"><span>Origin Document Store</span><span className="mono muted">{documentMeta.total} documents · page {documentPage}/{Math.max(1, documentMeta.totalPages)}</span></div>
                            <div className="document-list">{documents.map((doc) => (
                                <div className="document-row" key={doc.id}><div><div className="document-title"><span className="mono muted">#{doc.id}</span><span>{doc.title}</span></div><p>{doc.text}</p></div><button type="button" onClick={() => handleDeleteDocument(doc.id)} disabled={!adminToken}>Delete</button></div>
                            ))}</div>
                            {documentMeta.totalPages > 1 && (
                                <div className="pagination">
                                    <button type="button" disabled={documentPage <= 1} onClick={() => setDocumentPage((value) => Math.max(1, value - 1))}>Previous</button>
                                    <span className="mono">Page {documentPage} / {documentMeta.totalPages}</span>
                                    <button type="button" disabled={documentPage >= documentMeta.totalPages} onClick={() => setDocumentPage((value) => Math.min(documentMeta.totalPages, value + 1))}>Next</button>
                                </div>
                            )}
                        </section>
                    </div>
                )}
            </main>
        </div>
    );
}

function Kpi({ label, right, value, detail }) {
    return (
        <div className="kpi-card"><div className="kpi-label"><span>{label}</span><span className="mono">{right}</span></div><div className="kpi-value"><span className="mono">{value}</span><span>{detail}</span></div></div>
    );
}

function TraceStep({ index, label, value, sub, accent = false }) {
    return (
        <div className="trace-step"><div>{index}. {label}</div><div className={`mono trace-value ${accent ? 'accent' : ''}`} title={value}>{value || '—'}</div><div className="trace-sub">{sub}</div></div>
    );
}
