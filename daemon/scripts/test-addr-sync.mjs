/**
 * addr-rendezvous 单元测试（mock ntfy，无外网）
 */
import http from 'node:http';
import {
  ntfyTopic,
  publishAddress,
  fetchLatestAddress,
  getRendezvousInfo,
} from '../lib/addr-rendezvous.js';

let failed = 0;

function pass(msg) {
  console.log(`PASS :: ${msg}`);
}

function fail(msg) {
  console.log(`FAIL :: ${msg}`);
  failed += 1;
}

function assert(cond, msg) {
  if (cond) pass(msg);
  else fail(msg);
}

const posts = new Map();

function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const topic = u.pathname.replace(/^\//, '').split('/')[0] || '';

      if (req.method === 'POST' && u.pathname === `/${topic}`) {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          posts.set(topic, body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        });
        return;
      }

      if (req.method === 'GET' && u.pathname === `/${topic}/json`) {
        const raw = posts.get(topic);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (!raw) {
          res.end('');
          return;
        }
        const line = JSON.stringify({
          id: 'x',
          event: 'message',
          topic,
          message: raw,
        });
        res.end(`${line}\n`);
        return;
      }

      res.writeHead(404).end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ srv, mockBase: `http://127.0.0.1:${port}` });
    });
  });
}

const { srv, mockBase } = await startMock();
process.env.TETHER_RENDEZVOUS_URL = mockBase;

const token = 'abc';
const topic = ntfyTopic(token);

assert(topic.startsWith('tether-'), 'ntfyTopic starts with tether-');
assert(topic.length === 'tether-'.length + 32, 'ntfyTopic length tether-+32');
assert(ntfyTopic(token) === topic, 'ntfyTopic stable for same token');
assert(ntfyTopic('other') !== topic, 'ntfyTopic differs for different token');

const pubOk = await publishAddress(token, {
  publicUrl: 'https://a.example.com',
  lanUrl: 'http://192.168.1.2:47823',
  port: 47823,
});
assert(pubOk === true, 'publishAddress returns true');
assert(posts.has(topic), 'mock received POST on topic path');
let posted;
try {
  posted = JSON.parse(posts.get(topic));
} catch {
  posted = null;
}
assert(posted?.publicUrl === 'https://a.example.com', 'POST body has publicUrl');
assert(posted?.lanUrl === 'http://192.168.1.2:47823', 'POST body has lanUrl');
assert(posted?.port === 47823, 'POST body has port');

const latest = await fetchLatestAddress(token);
assert(latest?.publicUrl === 'https://a.example.com', 'fetchLatestAddress returns publicUrl');

const other = await fetchLatestAddress('other-token');
assert(other === null, 'fetchLatestAddress other-token returns null');

const info = getRendezvousInfo(token);
assert(info.base === mockBase, 'getRendezvousInfo base');
assert(info.topic === topic, 'getRendezvousInfo topic');

srv.close();

if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
} else {
  console.log('\n全部断言通过');
}