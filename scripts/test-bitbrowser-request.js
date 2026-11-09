'use strict';
// All targets and proxies are disposable loopback servers. No account data is read.
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { attachProxyRequests } = require('../lib/bitbrowser-request');

const cookie = value => ({ name: 'session', value, domain: '127.0.0.1', path: '/',
  expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' });
class FakeContext extends EventEmitter {
  constructor() {
    super();
    this.jar = [cookie('old')];
    this.request = { get: () => { throw Error('direct request must never run'); } };
    this.page = { request: this.request, evaluate: async () => 'BitBrowser-Fixture-UA' };
  }
  pages() { return [this.page]; }
  async cookies() { return this.jar.map(item => ({ ...item })); }
  async addCookies(items) {
    for (const item of items) {
      this.jar = this.jar.filter(old => old.name !== item.name || old.domain !== item.domain || old.path !== item.path);
      this.jar.push({ ...item });
    }
  }
  async clearCookies(filter = {}) {
    this.jar = this.jar.filter(item => !Object.entries(filter).every(([key, value]) => item[key] === value));
  }
  async storageState() { return { cookies: await this.cookies(), origins: [] }; }
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function trackSockets(server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  return () => { for (const socket of sockets) socket.destroy(); };
}

function socksServer(username, password, connects) {
  return net.createServer(socket => {
    let stage = 'greeting', buffer = Buffer.alloc(0);
    const consume = size => { buffer = buffer.subarray(size); };
    function receive(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
        assert.equal(buffer[0], 5);
        assert.ok(buffer.subarray(2, 2 + buffer[1]).includes(2));
        consume(2 + buffer[1]);
        socket.write(Buffer.from([5, 2])); stage = 'auth';
      }
      if (stage === 'auth') {
        if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return;
        const userLength = buffer[1], passwordLength = buffer[2 + userLength];
        if (buffer.length < 3 + userLength + passwordLength) return;
        assert.equal(buffer.subarray(2, 2 + userLength).toString(), username);
        assert.equal(buffer.subarray(3 + userLength, 3 + userLength + passwordLength).toString(), password);
        consume(3 + userLength + passwordLength);
        socket.write(Buffer.from([1, 0])); stage = 'connect';
      }
      if (stage === 'connect') {
        if (buffer.length < 5) return;
        const kind = buffer[3];
        const addressLength = kind === 1 ? 4 : 1 + buffer[4];
        const total = 4 + addressLength + 2;
        if (buffer.length < total) return;
        const host = kind === 1 ? [...buffer.subarray(4, 8)].join('.') : buffer.subarray(5, 4 + addressLength).toString();
        const port = buffer.readUInt16BE(total - 2);
        assert.equal(host, '127.0.0.1');
        connects.push({ host, port });
        consume(total); stage = 'tunnel';
        const upstream = net.connect(port, host, () => {
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          socket.off('data', receive);
          if (buffer.length) upstream.write(buffer);
          socket.pipe(upstream).pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        socket.once('close', () => upstream.destroy());
      }
    }
    socket.on('data', receive);
  });
}

(async () => {
  const observed = [], tunnels = [], socksConnects = [];
  let slowStarted;
  const slowReady = new Promise(resolve => { slowStarted = resolve; });
  const target = http.createServer(async (req, res) => {
    const body = [];
    for await (const part of req) body.push(part);
    observed.push({ url: req.url, method: req.method, cookie: req.headers.cookie || '',
      ua: req.headers['user-agent'], body: Buffer.concat(body).toString() });
    if (req.url === '/set') res.setHeader('set-cookie', 'session=updated; Path=/; SameSite=Lax');
    if (req.url === '/delete') res.setHeader('set-cookie', 'session=; Path=/; Max-Age=0');
    if (req.url === '/redirect') { res.writeHead(302, { location: '/observe' }); return res.end(); }
    if (req.url === '/error') { res.statusCode = 500; return res.end('private-response-secret'); }
    if (req.url === '/slow') { slowStarted(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ cookie: req.headers.cookie || '' }));
  });
  const proxy = http.createServer();
  proxy.on('connect', (req, socket, head) => {
    tunnels.push(req.url);
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
  });
  const socks = socksServer('user%name', 'pa:ss@ word%', socksConnects);
  const closeSockets = [target, proxy, socks].map(trackSockets);
  const cleanups = [];
  try {
    const targetPort = await listen(target), proxyPort = await listen(proxy), socksPort = await listen(socks);
    const origin = 'http://127.0.0.1:' + targetPort;
    const detail = { proxyMethod: 2, proxyType: 'http', host: '127.0.0.1', port: proxyPort };
    const context = new FakeContext();
    cleanups.push(await attachProxyRequests(context, detail));
    assert.equal(context.page.request, context.request);
    const newPage = { request: { get: () => { throw Error('direct'); } } };
    context.emit('page', newPage);
    assert.equal(newPage.request, context.request);

    const response = await context.request.get(origin + '/set');
    assert.equal(response.ok(), true);
    assert.equal(response.status(), 200);
    assert.equal(response.url(), origin + '/set');
    assert.equal((await response.json()).cookie, 'session=old');
    assert.ok(Buffer.isBuffer(await response.body()));
    assert.match(response.headers()['content-type'], /application\/json/);
    assert.ok(response.headersArray().length);
    assert.equal(context.jar[0].value, 'updated');
    assert.equal(observed[0].ua, 'BitBrowser-Fixture-UA');
    assert.ok(tunnels.length, 'API requests must traverse the configured proxy');
    await context.request.get(origin + '/delete');
    assert.equal(context.jar.length, 0, 'response cookie deletion must update browser cookies');
    await context.addCookies([cookie('browser-update')]);
    assert.equal((await (await context.request.get(origin + '/observe')).json()).cookie, 'session=browser-update');
    await context.clearCookies();
    assert.equal((await (await context.request.get(origin + '/observe')).json()).cookie, '', 'cleared browser cookies must never be revived');

    for (const method of ['post', 'put', 'patch', 'delete', 'head']) {
      await context.request[method](origin + '/observe', { ...(method !== 'head' ? { data: { method } } : {}) });
      assert.equal(observed.at(-1).method, method.toUpperCase());
    }
    const redirect = await context.request.get(origin + '/redirect', { maxRedirects: 0 });
    assert.equal(redirect.status(), 302);
    assert.equal((await context.request.get(origin + '/redirect')).status(), 200);
    await assert.rejects(context.request.get(origin + '/error', { failOnStatusCode: true }), error =>
      error.code === 'BITBROWSER_REQUEST_FAILED' && !error.message.includes('private-response-secret'));
    await response.dispose();
    await assert.rejects(response.body(), /已释放/);

    const socksContext = new FakeContext();
    cleanups.push(await attachProxyRequests(socksContext, { ...detail, proxyType: 'socks5', port: socksPort,
      proxyUserName: 'user%name', proxyPassword: 'pa:ss@ word%' }));
    assert.equal((await socksContext.request.get(origin + '/observe')).status(), 200);
    assert.equal(socksConnects.length, 1, 'authenticated SOCKS5 must use the configured tunnel');

    const brokenContext = new FakeContext();
    cleanups.push(await attachProxyRequests(brokenContext, { ...detail, port: 1,
      proxyUserName: 'private-user', proxyPassword: 'private-password' }));
    const count = observed.length;
    await assert.rejects(brokenContext.request.get(origin + '/observe', { timeout: 1000 }), error =>
      error.code === 'BITBROWSER_REQUEST_FAILED' && !/private-user|private-password/.test(error.message));
    assert.equal(observed.length, count, 'failed proxy must never fall back to direct access');
    await assert.rejects(attachProxyRequests(new FakeContext(), { ...detail, proxyType: 'noproxy' }), /固定代理/);

    const outcome = context.request.get(origin + '/slow').then(() => null, error => error);
    await slowReady;
    await cleanups[0]();
    assert.equal((await outcome).code, 'BITBROWSER_REQUEST_CLOSED');
    await assert.rejects(context.request.get(origin + '/observe'), /已关闭/);
    const stalePage = {};
    context.emit('page', stalePage);
    await assert.rejects(stalePage.request.get(origin + '/observe'), /已关闭/);
    console.log('PASS: BitBrowser API requests use HTTP/authenticated SOCKS5 proxies, synchronize cookies, preserve response methods, redact errors and fail closed.');
  } finally {
    await Promise.allSettled(cleanups.map(cleanup => cleanup()));
    closeSockets.forEach(close => close());
    await Promise.all([target, proxy, socks].map(server => new Promise(resolve => server.close(resolve))));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
