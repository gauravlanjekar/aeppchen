// CloudFront viewer-request function (cloudfront-js-2.0). It is the only check in front of app files.
// It verifies the session for the app named in the host, then maps the path to that app's live version.
// Any uncaught error makes CloudFront return an error, so it fails closed.
//
// The runtime is not Node: use await only in plain statements, never inside call arguments.
import cf from 'cloudfront';
import crypto from 'crypto';

const kv = cf.kvs();
const COOKIE = '__Host-aeppchen';
const SESSION_SECONDS = 3600;

function sign(secret, text) {
  return crypto.createHmac('sha256', secret).update(text).digest('hex');
}

function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Returns the hex-encoded email, or null. The format is described in control-plane/src/tokens.ts.
function verify(secret, token, kind, app, epoch) {
  const p = String(token || '').split('.');
  if (p.length !== 6 || p[0] !== kind || p[1] !== app || p[2] !== epoch) return null;
  if (!sameText(p[5], sign(secret, p.slice(0, 5).join('.')))) return null;
  return Number(p[3]) > Date.now() / 1000 ? p[4] : null;
}

function redirect(location) {
  return {
    statusCode: 302,
    statusDescription: 'Found',
    headers: { location: { value: location }, 'cache-control': { value: 'no-store' } },
  };
}

// After a change, the store can lag a few seconds behind the login page. Redirecting straight back
// would bounce the browser until it gives up, so wait a moment instead.
function retryPage() {
  return {
    statusCode: 200,
    statusDescription: 'OK',
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      refresh: { value: '3; url=/' },
    },
    body: '<!doctype html><title>Opening</title><p>Opening the app. This can take a few seconds.</p>',
  };
}

function notFound() {
  return { statusCode: 404, statusDescription: 'Not Found', headers: { 'cache-control': { value: 'no-store' } } };
}

async function handler(event) {
  const request = event.request;
  const uri = request.uri;
  const host = request.headers.host.value.match(/^([a-z][a-z0-9-]{0,29}[a-z0-9])\./);
  if (!host || /\.\.|\/\/|%2e|%2f|%5c|\\/i.test(uri)) return notFound();
  const app = host[1];
  // A service worker would keep serving its own copy of an app after a rollback or after access is removed.
  if (request.headers['service-worker']) return notFound();

  const loginUrl = await kv.get('login_url');
  const login = redirect(loginUrl + '?app=' + app);

  // An unknown app gets the same answer as a private one, so names cannot be probed without signing in.
  // The secret is missing until the login page has been used once, which stores it.
  let secret;
  let live;
  try {
    secret = await kv.get('session_secret');
    live = await kv.get('app:' + app);
  } catch (err) {
    if (uri === '/_aeppchen/session') return retryPage();
    return login;
  }
  const version = live.split(' ')[0];
  const epoch = live.split(' ')[1];

  if (uri === '/_aeppchen/session') {
    const given = request.querystring.t;
    const email = verify(secret, given && given.value, 'x', app, epoch);
    if (!email) return retryPage();
    const text = ['s', app, epoch, Math.floor(Date.now() / 1000) + SESSION_SECONDS, email].join('.');
    const response = redirect('/');
    response.cookies = {};
    response.cookies[COOKIE] = {
      value: text + '.' + sign(secret, text),
      attributes: 'Path=/; Max-Age=' + SESSION_SECONDS + '; Secure; HttpOnly; SameSite=Lax',
    };
    return response;
  }

  const cookie = request.cookies[COOKIE];
  if (!verify(secret, cookie && cookie.value, 's', app, epoch)) return login;
  // Hosted libraries, the same for every app. The rest of /_aeppchen/ is reserved.
  if (uri.indexOf('/_aeppchen/lib/') === 0) {
    request.uri = uri.slice('/_aeppchen'.length);
    return request;
  }
  if (uri.indexOf('/_aeppchen/') === 0) return notFound();

  request.uri = '/apps/' + app + '/' + version + uri + (uri.endsWith('/') ? 'index.html' : '');
  return request;
}
