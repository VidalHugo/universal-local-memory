import {createServer} from 'node:http';
import {createHash, timingSafeEqual} from 'node:crypto';
import {scopeOf} from '../core/model.mjs';
import {createActions, matches, schemas, TrajectoryConsolidationError} from './operations.mjs';

const routes = new Map([
    ['/health', ['GET', 'health']],
    ...['ingest', 'recall', 'reflect', 'expand', 'consolidate', 'invalidate', 'feedback']
        .map(name => ['/v1/' + name, ['POST', 'memory_' + name]]),
    ['/v1/trajectories', ['POST', 'trajectories']],
    ['/v1/observe', ['POST', 'observe']],
    ['/v1/warm', ['POST', 'warm']],
    ['/v1/procedures/stale', ['GET', 'stale']],
    ['/v1/procedures/repair', ['POST', 'repair']],
    ['/v1/branch/fork', ['POST', 'fork']],
    ['/v1/branch/diff', ['POST', 'diff']],
    ['/v1/timeline', ['GET', 'memory_timeline']],
    ['/v1/stats', ['GET', 'memory_stats']]
]);
const digest = key => createHash('sha256').update(key).digest();
const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

class RequestError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

function reply(res, status, value) {
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'});
    res.end(JSON.stringify(value));
}

async function readJson(req, maxBytes) {
    if (Number(req.headers['content-length']) > maxBytes) throw new RequestError(413, 'Request body too large');
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '') ||
        !['identity', undefined].includes(req.headers['content-encoding'])) {
        throw new RequestError(400, 'Expected an application/json body encoded in UTF-8');
    }
    let bytes = 0;
    const parts = [];
    for await (const chunk of req.iterator({destroyOnReturn: false})) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new RequestError(413, 'Request body too large');
        parts.push(chunk);
    }
    try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(parts, bytes))); }
    catch { throw new RequestError(400, 'Invalid JSON or UTF-8'); }
}

function queryArgs(query, schema) {
    const result = Object.create(null);
    for (const [key, value] of query) {
        if (!Object.hasOwn(schema.properties, key) || Object.hasOwn(result, key)) {
            throw new RequestError(400, 'Unknown or repeated query parameter');
        }
        const field = schema.properties[key];
        if (field.type === 'boolean') result[key] = value === 'true' ? true : value === 'false' ? false : value;
        else if ((field.type === 'integer' || field.anyOf?.some(s => s.type === 'integer')) && /^-?\d+$/u.test(value)) {
            result[key] = Number(value);
        } else result[key] = value;
    }
    return result;
}

// Core domain errors that a client can correct. Keep provider and storage details private.
const clientErrors = /^(?:Choose a new branch id|Branch id already exists|Event id already used|Derived id already used|A (?:revision|derived record|repair lineage|successor) (?:must|requires)|Every source must|Record visibility would|Dependency must|Relation (?:refers to|requires)|This unit has a recorded successor|Feedback target must|retryOf requires|(?:Full (?:mode|repair|procedure consolidation)|Assisted reflection) requires)/u;
function responseError(error) {
    if (error instanceof RequestError) return error;
    if (error?.message === 'Unknown branch') return new RequestError(404, 'Unknown branch');
    if (error instanceof TypeError || error instanceof RangeError || clientErrors.test(error?.message)) {
        return new RequestError(400, 'Invalid parameters for the selected memory view');
    }
    return new RequestError(500, 'Internal server error');
}

export function createHttpServer(engine, {host = '127.0.0.1', port = 0, apiKey, namespace = 'default',
    principal = null, branch = 'main', maxBodyBytes = 1048576} = {}) {
    if (typeof host !== 'string' || !host.trim()) throw new TypeError('host must be a nonempty string');
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid port');
    if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) throw new RangeError('Invalid maxBodyBytes');
    if (apiKey !== undefined && (typeof apiKey !== 'string' || !/^[\x21-\x7e]+$/u.test(apiKey))) {
        throw new TypeError('apiKey must be a nonempty printable ASCII token without whitespace');
    }
    const identity = scopeOf({namespace, principal, branch}, Date.now());
    const actions = createActions(engine, identity);
    const secret = apiKey === undefined ? undefined : digest(apiKey);
    const active = new Set();

    async function handle(req, res) {
        try {
            if (!req.url.startsWith('/') || req.url.startsWith('//')) throw new RequestError(400, 'Invalid request target');
            const url = new URL(req.url, 'http://localhost');
            if (localHosts.has(host)) {
                const authority = new URL('http://' + req.headers.host);
                if (!localHosts.has(authority.hostname) || authority.username || authority.password) {
                    throw new RequestError(400, 'Invalid local host');
                }
            }
            const route = routes.get(url.pathname);
            const publicHealth = url.pathname === '/health' && req.method === 'GET';
            if (secret && !publicHealth) {
                const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
                if (!token || !timingSafeEqual(digest(token), secret)) {
                    res.setHeader('www-authenticate', 'Bearer');
                    throw new RequestError(401, 'Unauthorized');
                }
            }
            if (!route) throw new RequestError(404, 'Unknown route');
            const [method, action] = route;
            if (req.method !== method) {
                res.setHeader('allow', method);
                throw new RequestError(405, 'Method not allowed');
            }
            if (method === 'GET' && (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'])) {
                throw new RequestError(400, 'GET does not accept a request body');
            }
            if (url.search && (method === 'POST' || publicHealth)) throw new RequestError(400, 'Unexpected query parameters');
            if (publicHealth) { reply(res, 200, {ok: true}); return; }
            const schema = schemas[action];
            const args = method === 'POST' ? await readJson(req, maxBodyBytes) : queryArgs(url.searchParams, schema);
            if (!matches(args, schema)) throw new RequestError(400, 'Invalid request parameters');
            reply(res, 200, await actions[action](args));
        } catch (error) {
            const partial = error instanceof TrajectoryConsolidationError;
            const {status, message} = responseError(partial ? error.cause : error);
            if (!res.headersSent && !res.destroyed) {
                if (!req.complete) res.setHeader('connection', 'close');
                reply(res, status, {error: message, ...(partial && {ingested: true, trajectoryId: error.trajectoryId})});
            }
            req.resume();
        }
    }
    const server = createServer({requestTimeout: 30000, headersTimeout: 15000}, (req, res) => {
        const job = handle(req, res);
        active.add(job);
        job.finally(() => active.delete(job));
    });
    let starting, closing;
    return {
        server,
        start() {
            if (closing) return Promise.reject(new Error('Sidecar is closing'));
            starting ??= new Promise((resolve, reject) => {
                const failure = error => reject(error);
                server.once('error', failure);
                server.listen(port, host, () => {
                    server.off('error', failure);
                    const bound = server.address();
                    const address = bound.family === 'IPv6' ? '[' + bound.address + ']' : bound.address;
                    resolve('http://' + address + ':' + bound.port);
                });
            }).catch(error => { starting = undefined; throw error; });
            return starting;
        },
        close() {
            closing ??= (async () => {
                await starting?.catch(() => {});
                if (!server.listening) return;
                const deadline = setTimeout(() => server.closeAllConnections(), 5000).unref();
                try {
                    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
                    await Promise.allSettled(active);
                } finally { clearTimeout(deadline); }
            })();
            return closing;
        }
    };
}

export async function startHttpServer(engine, options) {
    const sidecar = createHttpServer(engine, options);
    await sidecar.start();
    return sidecar;
}

export function closeHttpServer(sidecar) { return sidecar.close(); }
