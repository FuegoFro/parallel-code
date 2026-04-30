import { StringDecoder } from 'node:string_decoder';
export function encodeMessage(msg) {
    return JSON.stringify(msg) + '\n';
}
export function createIdGenerator() {
    let n = 0;
    return () => String(++n);
}
export function createLineParser() {
    // StringDecoder buffers incomplete multi-byte UTF-8 sequences across chunk
    // boundaries; plain Buffer.toString('utf8') would replace them with U+FFFD.
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    return {
        push(chunk) {
            buffer += decoder.write(chunk);
            const out = [];
            let idx;
            while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                if (!line)
                    continue;
                try {
                    out.push(JSON.parse(line));
                }
                catch {
                    // Malformed line — log and drop. stderr in prod; silent in tests.
                    if (process.env.NODE_ENV !== 'test') {
                        console.error('[rpc] malformed line dropped:', line);
                    }
                }
            }
            return out;
        },
    };
}
