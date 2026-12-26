// Minimal OpenID Connect provider for local use. Anyone can sign in as anyone.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

export async function startIdp({ port = 0, clientId, clientSecret }) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };
  const codes = new Map();
  const refreshTokens = new Map();
  const accounts = { disabled: new Set(), guests: new Set(), down: false, badSecret: false };
  let issuer;
  const overrides = {}; // tests use this to issue wrong ID tokens

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    const json = (data, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (url.pathname === "/.well-known/openid-configuration") {
      return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys` });
    }
    if (url.pathname === "/keys") return json({ keys: [jwk] });
    if (url.pathname === "/authorize") {
      const q = Object.fromEntries(url.searchParams);
      if (!q.as) {
        const links = ["olivia", "asha", "ben"].map((u) => `<p><a href="${url.pathname}${url.search.replace(/"/g, "")}&as=${u}">${u}</a>`);
        return res.writeHead(200, { "content-type": "text/html" }).end(`<h1>Fake login</h1>${links.join("")}`);
      }
      const code = randomUUID();
      codes.set(code, q);
      const to = new URL(q.redirect_uri);
      to.search = new URLSearchParams({ code, state: q.state });
      return res.writeHead(302, { location: to.href }).end();
    }
    if (url.pathname === "/token") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const p = Object.fromEntries(new URLSearchParams(raw));
      if (accounts.down) return json({ error: "temporarily_unavailable" }, 503);
      if (accounts.badSecret) return json({ error: "invalid_client", error_description: "The client secret has expired" }, 401);
      const renewing = p.grant_type === "refresh_token";
      const q = renewing ? refreshTokens.get(p.refresh_token) : codes.get(p.code);
      codes.delete(p.code);
      const challenge = createHash("sha256").update(p.code_verifier ?? "").digest("base64url");
      if (!q || p.client_id !== clientId || p.client_secret !== clientSecret || accounts.disabled.has(q.as)
        || (!renewing && (p.redirect_uri !== q.redirect_uri || challenge !== q.code_challenge))) {
        return json({ error: "invalid_grant", error_description: "refused" }, 400);
      }
      const claims = {
        iss: issuer, aud: clientId, ...(!renewing && { nonce: q.nonce }), sub: `pairwise-${q.as}`, oid: `oid-${q.as}`, acct: accounts.guests.has(q.as) ? 1 : 0,
        preferred_username: `${q.as}@Example.com`, ...overrides,
      };
      const id_token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuedAt().setExpirationTime("5m").sign(privateKey);
      const refresh_token = q.scope.includes("offline_access") ? randomUUID() : undefined;
      if (refresh_token) refreshTokens.set(refresh_token, q);
      return json({ id_token, refresh_token, token_type: "Bearer" });
    }
    res.writeHead(404).end();
  });
  await new Promise((done) => server.listen(port, "127.0.0.1", done));
  issuer = `http://localhost:${server.address().port}`;
  return { issuer, overrides, accounts, stop: () => { server.close(); server.closeAllConnections(); } };
}
