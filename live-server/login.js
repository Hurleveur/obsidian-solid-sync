// The server's own Solid login: client credentials with DPoP, WebCrypto and fetch only.

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encode = (value) => b64url(new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)));

export async function login(issuer, clientId, clientSecret, timeoutMs = 15_000) {
	const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
	const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', key.publicKey);
	const proof = async (htu, htm) => {
		const data = `${encode({ alg: 'ES256', typ: 'dpop+jwt', jwk: { kty, crv, x, y } })}.${encode({ htu, htm, jti: crypto.randomUUID(), iat: Math.floor(Date.now() / 1000) })}`;
		return `${data}.${b64url(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(data)))}`;
	};
	const tokenUrl = new URL('.oidc/token', issuer.endsWith('/') ? issuer : `${issuer}/`).href;
	let token;
	let mintedAt = 0;
	const mint = async () => {
		const res = await fetch(tokenUrl, {
			method: 'POST',
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
			headers: {
				authorization: `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`)}`,
				'content-type': 'application/x-www-form-urlencoded',
				dpop: await proof(tokenUrl, 'POST'),
			},
			body: 'grant_type=client_credentials&scope=webid',
		});
		if (!res.ok) throw new Error(`login failed (${res.status})`);
		token = (await res.json()).access_token;
		mintedAt = Date.now();
		return token;
	};
	await mint();

	const request = async (url, init = {}) => {
		const method = init.method ?? 'GET';
		const send = async () => fetch(url, {
			...init,
			redirect: 'manual',
			signal: AbortSignal.timeout(timeoutMs),
			headers: { ...init.headers, authorization: `DPoP ${token}`, dpop: await proof(url, method) },
		});
		let res = await send();
		// An expired token; a fresh 401 is a refusal and minting again would not help.
		if (res.status === 401 && Date.now() - mintedAt > 10_000) {
			await mint();
			res = await send();
		}
		return res;
	};
	return { fetch: request, proof, token: () => token };
}
