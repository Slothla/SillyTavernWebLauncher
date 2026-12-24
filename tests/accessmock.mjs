// Test stand-in for Cloudflare Access: serves a signing key the way Access does and mints sign-in tokens
// for made-up e-mail addresses. Only for local tests.  Usage: node accessmock.mjs PORT
import { createServer } from 'node:http';
import { generateKeyPairSync, createSign } from 'node:crypto';

const port = Number(process.argv[2] || 8041), issuer = `http://127.0.0.1:${port}`;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', alg: 'RS256', use: 'sig' };
const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

function mint(query) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        iss: query.get('iss') || issuer, aud: [query.get('aud') || 'test-aud'], email: query.get('email') || 'a@example.invalid',
        iat: now, nbf: now, exp: now + Number(query.get('ttl') || 3600), type: 'app',
    };
    const head = b64({ alg: 'RS256', kid: jwk.kid, typ: 'JWT' }) + '.' + b64(payload);
    return head + '.' + createSign('RSA-SHA256').update(head).sign(privateKey).toString('base64url');
}

createServer((req, res) => {
    const url = new URL(req.url, issuer);
    if (url.pathname === '/cdn-cgi/access/certs') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ keys: [jwk] })); }
    if (url.pathname === '/mint') return res.end(mint(url.searchParams));
    res.statusCode = 404; res.end('not found');
}).listen(port, '127.0.0.1', () => console.log('access mock on ' + issuer));
