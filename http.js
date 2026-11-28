// Node.js 'http' and 'https' compatibility module for WASI / QuickJS.
// Natively routed through the Ore Kernel Host Linker (__ore__).

import * as std from 'qjs:std';
import * as os from 'qjs:os';
import './_host_timers.js';
import { Buffer } from './buffer.js';
import { Readable, Writable } from './stream.js';

export const STATUS_CODES = {
    200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content',
    301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified',
    400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
    500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable'
};

export const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

// Universal Agent supporting both HTTP and HTTPS protocols.
export class Agent {
    constructor(options = {}) {
        this.options = options;
        this.protocol = options.protocol || undefined;
        this.defaultPort = options.defaultPort || (this.protocol === 'https:' ? 443 : 80);
    }
    destroy() {}
}

export const globalAgent = new Agent();

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// Monotonic request ID generator.
let _reqCounter = 0;

function generateUUID() {
    _reqCounter = (_reqCounter + 1) >>> 0;
    const hex = '0123456789abcdef';
    let uuid = '';
    for (let i = 0; i < 32; i++) {
        uuid += hex[Math.floor(Math.random() * 16)];
    }
    return `${uuid}_${_reqCounter}`;
}

// Awaits the .meta file (written immediately by Rust as soon as HTTP headers arrive)
async function waitForMetadata(metaPath) {
    let attempts = 0;
    while (attempts < 3000) {
        try {
            let mf = std.open(metaPath, "r");
            if (mf) {
                mf.seek(0, std.SEEK_END);
                let size = mf.tell();
                mf.seek(0, std.SEEK_SET);
                if (size > 0) {
                    let mbuf = new ArrayBuffer(size);
                    mf.read(mbuf, 0, size);
                    mf.close();
                    return JSON.parse(Buffer.from(mbuf).toString('utf8'));
                }
                mf.close();
            }
        } catch (_) {}
        await sleep(5);
        attempts++;
    }
    return { status: 504, status_text: "Gateway Timeout" };
}

// Awaits stream completion marker (.done)
async function waitDone(doneFilePath) {
    let attempts = 0;
    while (attempts < 6000) { // 60s max stream
        try {
            let content = std.loadFile(doneFilePath);
            if (content !== null) {
                if (content.startsWith("error:")) {
                    throw new Error(`Ore Streaming Error: ${content.slice(6)}`);
                }
                return;
            }
        } catch (err) {
            if (err.message && err.message.startsWith("Ore Streaming Error:")) {
                throw err;
            }
        }
        await sleep(10);
        attempts++;
    }
}

// Synchronous fetch (Uses __ore__.fetch - 0 timers, 0 polling, instant block & return)
export function fetchSync(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const filename = `dl_${generateUUID()}.bin`;
    const bodyPath = `/ore_tmp/${filename}`;
    const metaPath = `/ore_tmp/${filename}.meta`;

    const headersJson = JSON.stringify(options.headers || {});
    const bodyStr = options.body ? options.body.toString() : "";

    // Halts WASM until Rust finishes the entire download and returns HTTP status (e.g. 200)
    const statusCode = globalThis.__ore__.fetch(
        method,
        url.toString(),
        headersJson,
        bodyStr,
        filename
    );

    if (statusCode < 0) {
        throw new Error(`ORE Firewall Blocked Request (Code: ${statusCode})`);
    }

    // The file is ALREADY 100% on disk! Read it immediately with zero waiting:
    const bodyText = std.loadFile(bodyPath) || "";
    let meta = {};
    try {
        const metaStr = std.loadFile(metaPath);
        if (metaStr) meta = JSON.parse(metaStr);
    } catch (_) {}

    // Clean up temporary files
    try { os.remove(bodyPath); } catch (_) {}
    try { os.remove(metaPath); } catch (_) {}
    try { os.remove(`${bodyPath}.done`); } catch (_) {}

    return {
        ok: statusCode >= 200 && statusCode < 300,
        status: statusCode,
        headers: meta.headers || {},
        text: () => bodyText,
        json: () => JSON.parse(bodyText)
    };
}

// Asynchronous fetch (Uses __ore__.fetchAsync - spawns background thread in Rust, returns immediately)
export async function fetch(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const reqId = generateUUID();

    // Pure filename (no directories, strictly conforms to shims.rs traversal check)
    const filename = `dl_${reqId}.bin`;
    const bodyPath = `/ore_tmp/${filename}`;
    const metaPath = `/ore_tmp/${filename}.meta`;
    const donePath = `/ore_tmp/${filename}.done`;

    const sanitizedHeaders = Object.assign({}, options.headers || {});
    for (const k of Object.keys(sanitizedHeaders)) {
        if (k.toLowerCase() === 'accept-encoding') {
            delete sanitizedHeaders[k];
        }
    }
    const headersJson = JSON.stringify(sanitizedHeaders);
    const bodyStr = options.body ? options.body.toString() : "";

    // Native path (Calls quickjs-ore.c -> shims.rs)
    if (typeof globalThis.__ore__ !== 'undefined' && globalThis.__ore__.fetchAsync) {
        // Instant Host Syscall: Spawns background thread in Rust and returns 0 immediately!
        const result = globalThis.__ore__.fetchAsync(
            method,
            url.toString(),
            headersJson,
            bodyStr,
            filename
        );

        if (result < 0) {
            throw new Error(`ORE Firewall Blocked Request (Code: ${result})`);
        }
    } else {
        throw new Error("ORE Native Linker (__ore__) not found in QuickJS runtime.");
    }

    // Await metadata from host kernel (arrives in ~5-15ms upon HTTP connection)
    const meta = await waitForMetadata(metaPath);
    const statusCode = meta.status || 200;
    const statusText = meta.status_text || (STATUS_CODES[statusCode] || 'OK');

    const headersMap = new Map();
    if (meta.headers && typeof meta.headers === 'object') {
        for (const [k, v] of Object.entries(meta.headers)) {
            headersMap.set(k.toLowerCase(), v);
        }
    } else {
        headersMap.set('content-type', 'application/json');
    }

    return {
        ok: statusCode >= 200 && statusCode < 300,
        status: statusCode,
        statusText: statusText,
        headers: headersMap,
        cookies: meta.cookies || {},
        _bodyPath: bodyPath,
        _donePath: donePath,
        text: async () => {
            await waitDone(donePath);
            return std.loadFile(bodyPath);
        },
        json: async () => {
            await waitDone(donePath);
            return JSON.parse(std.loadFile(bodyPath));
        },
        arrayBuffer: async () => {
            await waitDone(donePath);
            let f = std.open(bodyPath, "rb");
            if (!f) return new ArrayBuffer(0);
            f.seek(0, std.SEEK_END);
            let size = f.tell();
            f.seek(0, std.SEEK_SET);
            let buf = new ArrayBuffer(size);
            f.read(buf, 0, size);
            f.close();
            return buf;
        }
    };
}
globalThis.fetch = fetch;

// IncomingMessage: Readable stream implementation for response payloads with real status & streaming chunks.
export class IncomingMessage extends Readable {
    constructor(bodyPath, statusCode = 200, statusMessage = 'OK', headers = {}) {
        super();
        this.statusCode = statusCode;
        this.statusMessage = statusMessage;
        
        const normHeaders = {};
        const rawHeaders = [];
        if (headers instanceof Map) {
            for (const [k, v] of headers.entries()) {
                normHeaders[k.toLowerCase()] = v;
                rawHeaders.push(k, v);
            }
        } else if (headers && typeof headers === 'object') {
            for (const [k, v] of Object.entries(headers)) {
                normHeaders[k.toLowerCase()] = v;
                rawHeaders.push(k, v);
            }
        } else {
            normHeaders['content-type'] = 'application/json';
            rawHeaders.push('Content-Type', 'application/json');
        }

        this.headers = normHeaders;
        this.rawHeaders = rawHeaders;
        this.bodyPath = bodyPath;
        this.donePath = `${bodyPath}.done`;
        this._reading = false;
        this._offset = 0;
    }

    _read() {
        if (this._reading) return;
        this._reading = true;

        const pump = () => {
            try {
                let f = std.open(this.bodyPath, "rb");
                if (f) {
                    f.seek(0, std.SEEK_END);
                    let total = f.tell();
                    if (total > this._offset) {
                        f.seek(this._offset, std.SEEK_SET);
                        let toRead = total - this._offset;
                        let buf = new ArrayBuffer(toRead);
                        f.read(buf, 0, toRead);
                        f.close();
                        this._offset = total;
                        this.push(Buffer.from(buf));
                    } else {
                        f.close();
                    }
                }
            } catch (_) {}

            let isDone = false;
            try {
                let df = std.open(this.donePath, "r");
                if (df) {
                    isDone = true;
                    df.close();
                }
            } catch (_) {}

            if (isDone) {
                try {
                    let f = std.open(this.bodyPath, "rb");
                    if (f) {
                        f.seek(0, std.SEEK_END);
                        let total = f.tell();
                        if (total > this._offset) {
                            f.seek(this._offset, std.SEEK_SET);
                            let toRead = total - this._offset;
                            let buf = new ArrayBuffer(toRead);
                            f.read(buf, 0, toRead);
                            f.close();
                            this._offset = total;
                            this.push(Buffer.from(buf));
                        } else {
                            f.close();
                        }
                    }
                } catch (_) {}
                this.push(null);
            } else {
                setTimeout(pump, 10);
            }
        };

        pump();
    }
}

// ClientRequest: Writable stream implementation for request payloads.
export class ClientRequest extends Writable {
    constructor(url, options, cb) {
        super({
            autoDestroy: true,
            emitClose: true
        });

        this.options = options || {};
        this.cb = cb;
        this.bodyChunks = [];
        this.headers = Object.assign({}, this.options.headers || {});
        for (const k of Object.keys(this.headers)) {
            if (k.toLowerCase() === 'accept-encoding') {
                delete this.headers[k];
            }
        }

        if (typeof url === 'string') {
            this.url = url;
        } else if (url && url.href) {
            this.url = url.href;
        } else {
            let proto = this.options.protocol || (this.options.port === 443 || this.options.defaultPort === 443 ? 'https:' : 'http:');
            if (!proto.endsWith(':')) proto += ':';
            let host = this.options.hostname || this.options.host || 'localhost';
            let port = '';
            if (this.options.port && !host.includes(':')) {
                const p = String(this.options.port);
                if ((proto === 'http:' && p !== '80') || (proto === 'https:' && p !== '443')) {
                    port = `:${p}`;
                }
            }
            const path = this.options.path || '/';
            this.url = `${proto}//${host}${port}${path}`;
        }
    }

    // Header management methods.
    setHeader(name, value) {
        this.headers[name.toLowerCase()] = value;
    }

    getHeader(name) {
        return this.headers[name.toLowerCase()];
    }

    getHeaders() {
        return Object.assign({}, this.headers);
    }

    hasHeader(name) {
        return name.toLowerCase() in this.headers;
    }

    removeHeader(name) {
        delete this.headers[name.toLowerCase()];
    }

    // Connection configuration stubs.
    setTimeout(ms, cb) {
        if (cb) setTimeout(cb, ms);
        return this;
    }
    setNoDelay() { return this; }
    setSocketKeepAlive() { return this; }

    // Receives chunks from .write() or .pipe().
    _write(chunk, encoding, callback) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
        this.bodyChunks.push(buf);
        callback();
    }

    // Dispatches request when all data is written and .end() is called.
    _final(callback) {
        const bodyData = this.bodyChunks.length > 0 
            ? Buffer.concat(this.bodyChunks).toString('utf8') 
            : "";

        fetch(this.url, {
            method: this.options.method || 'GET',
            headers: this.headers,
            body: bodyData
        }).then(res => {
            const responseStream = new IncomingMessage(
                res._bodyPath,
                res.status,
                res.statusText,
                res.headers
            );
            if (this.cb) this.cb(responseStream);
            this.emit('response', responseStream);
            callback();
        }).catch(err => {
            this.emit('error', err);
            callback(err);
        });
    }

    abort() { this.destroy(); }
}

export function request(url, options, cb) {
    if (typeof url === 'object' && url !== null && !url.href) {
        cb = options;
        options = url;
        url = null;
    } else if (typeof options === 'function') {
        cb = options;
        options = {};
    }
    return new ClientRequest(url, options, cb);
}

export function get(url, options, cb) {
    const req = request(url, options, cb);
    req.end();
    return req;
}

export function createServer() {
    throw new Error("ORE KERNEL SECURITY: Inbound network servers are forbidden in the WASM Sandbox.");
}
export const Server = createServer;

export default {
    STATUS_CODES,
    METHODS,
    Agent,
    globalAgent,
    fetch,
    fetchSync,
    request,
    get,
    ClientRequest,
    IncomingMessage,
    createServer,
    Server
};