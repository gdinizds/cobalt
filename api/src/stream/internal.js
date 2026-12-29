import { request } from "undici";
import { Readable } from "node:stream";
import { closeRequest, getHeaders, pipe } from "./shared.js";
import { handleHlsPlaylist, isHlsResponse, probeInternalHLSTunnel } from "./internal-hls.js";

const CHUNK_SIZE = BigInt(8e6); // 8 MB
const min = (a, b) => a < b ? a : b;

const serviceNeedsChunks = new Set(["youtube", "vk"]);

// some youtube urls answer HEAD (and full GET) with 403, but do serve small ranges
async function probeSizeWithRange(streamInfo) {
    try {
        const probe = await request(streamInfo.url, {
            headers: {
                ...getHeaders(streamInfo.service),
                Range: "bytes=0-0"
            },
            dispatcher: streamInfo.dispatcher,
            signal: streamInfo.controller.signal,
            maxRedirections: 4
        });
        await probe.body.dump();

        const size = String(probe.headers["content-range"]).match(/\/(\d+)$/)?.[1];
        if (probe.statusCode === 206 && size) {
            return { size, type: probe.headers["content-type"] };
        }
    } catch {}
}

async function* readChunks(streamInfo, size) {
    let read = 0n, chunksSinceTransplant = 0;
    while (read < size) {
        if (streamInfo.controller.signal.aborted) {
            throw new Error("controller aborted");
        }

        const chunk = await request(streamInfo.url, {
            headers: {
                ...getHeaders(streamInfo.service),
                Range: `bytes=${read}-${read + CHUNK_SIZE}`
            },
            dispatcher: streamInfo.dispatcher,
            signal: streamInfo.controller.signal,
            maxRedirections: 4
        });

        if (chunk.statusCode === 403 && chunksSinceTransplant >= 3 && streamInfo.transplant) {
            chunksSinceTransplant = 0;
            try {
                await streamInfo.transplant(streamInfo.dispatcher);
                continue;
            } catch {}
        }

        if (chunk.statusCode < 200 || chunk.statusCode > 299) {
            await chunk.body.dump();
            throw new Error(`chunk at ${read}/${size} failed with status ${chunk.statusCode}`);
        }

        chunksSinceTransplant++;

        const expected = min(CHUNK_SIZE, size - read);
        const received = BigInt(chunk.headers['content-length']);

        if (received < expected / 2n) {
            throw new Error(`chunk at ${read}/${size} is too short`);
        }

        for await (const data of chunk.body) {
            yield data;
        }

        read += received;
    }
}

async function handleChunkedStream(streamInfo, res) {
    const { signal } = streamInfo.controller;
    const cleanup = () => (res.end(), closeRequest(streamInfo.controller));

    try {
        let req, probe, attempts = 3;
        while (attempts--) {
            req = await fetch(streamInfo.url, {
                headers: getHeaders(streamInfo.service),
                method: 'HEAD',
                dispatcher: streamInfo.dispatcher,
                signal
            });

            streamInfo.url = req.url;
            if (req.status === 403) {
                probe = await probeSizeWithRange(streamInfo);
                if (probe) break;
            }

            if (req.status === 403 && streamInfo.transplant) {
                try {
                    await streamInfo.transplant(streamInfo.dispatcher);
                } catch {
                    break;
                }
            } else break;
        }

        const contentLength = probe?.size ?? req.headers.get('content-length');
        const size = contentLength ? BigInt(contentLength) : 0n;

        if ((req.status !== 200 && !probe) || !size) {
            streamInfo.chunkedFallback = true;
            console.warn(`[cobalt] ${streamInfo.service} HEAD fallback: status=${req.status} contentLength=${contentLength || "unknown"}`);
            return handleGenericStream(streamInfo, res);
        }

        const generator = readChunks(streamInfo, size);

        const abortGenerator = () => {
            generator.return();
            signal.removeEventListener('abort', abortGenerator);
        }

        signal.addEventListener('abort', abortGenerator);

        const stream = Readable.from(generator);

        const contentType = probe?.type ?? req.headers.get('content-type');
        if (contentType) res.setHeader('content-type', contentType);
        res.setHeader('content-length', contentLength);

        // must be attached before pipe(), whose own handler ends the response
        stream.on('error', (e) => {
            if (signal.aborted) return;
            console.warn(`[cobalt] ${streamInfo.service} stream interrupted: ${e.message}`);
            streamInfo.onFail?.();
        });

        pipe(stream, res, cleanup);
    } catch {
        if (signal.aborted) {
            return cleanup();
        }
        streamInfo.chunkedFallback = true;
        console.warn(`[cobalt] ${streamInfo.service} HEAD fallback: request failed`);
        return handleGenericStream(streamInfo, res);
    }
}

async function handleGenericStream(streamInfo, res) {
    const { signal } = streamInfo.controller;
    const cleanup = () => res.end();

    try {
        const fileResponse = await request(streamInfo.url, {
            headers: {
                ...getHeaders(streamInfo.service),
                ...Object.fromEntries(streamInfo.headers || []),
                ...(streamInfo.chunkedFallback && streamInfo.service === "youtube"
                    ? { Range: "bytes=0-" }
                    : {}),
                host: undefined
            },
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });

        if (streamInfo.chunkedFallback) {
            console.warn(`[cobalt] ${streamInfo.service} fallback GET: status=${fileResponse.statusCode} contentLength=${fileResponse.headers["content-length"] || "unknown"} contentRange=${fileResponse.headers["content-range"] || "unknown"}`);
        }

        res.status(fileResponse.statusCode);
        fileResponse.body.on('error', () => {});

        const isHls = isHlsResponse(fileResponse, streamInfo);

        for (const [ name, value ] of Object.entries(fileResponse.headers)) {
            if (!isHls || name.toLowerCase() !== 'content-length') {
                res.setHeader(name, value);
            }
        }

        if (fileResponse.statusCode < 200 || fileResponse.statusCode > 299) {
            if (streamInfo.chunkedFallback) streamInfo.onFail?.();
            return cleanup();
        }

        if (isHls) {
            await handleHlsPlaylist(streamInfo, fileResponse, res);
        } else {
            pipe(fileResponse.body, res, cleanup);
        }
    } catch {
        if (streamInfo.chunkedFallback) {
            if (!signal.aborted) streamInfo.onFail?.();
            if (!res.headersSent) res.status(502);
        }
        closeRequest(streamInfo.controller);
        cleanup();
    }
}

export function internalStream(streamInfo, res) {
    if (streamInfo.headers) {
        streamInfo.headers.delete('icy-metadata');
    }

    if (serviceNeedsChunks.has(streamInfo.service) && !streamInfo.isHLS) {
        return handleChunkedStream(streamInfo, res);
    }

    return handleGenericStream(streamInfo, res);
}

export async function probeInternalTunnel(streamInfo) {
    try {
        const signal = AbortSignal.timeout(3000);
        const headers = {
            ...Object.fromEntries(streamInfo.headers || []),
            ...getHeaders(streamInfo.service),
            host: undefined,
            range: undefined
        };

        if (streamInfo.isHLS) {
            return probeInternalHLSTunnel({
                ...streamInfo,
                signal,
                headers
            });
        }

        const response = await request(streamInfo.url, {
            method: 'HEAD',
            headers,
            dispatcher: streamInfo.dispatcher,
            signal,
            maxRedirections: 16
        });

        if (response.statusCode !== 200)
            throw "status is not 200 OK";

        const size = +response.headers['content-length'];
        if (isNaN(size))
            throw "content-length is not a number";

        return size;
    } catch {}
}
