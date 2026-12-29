import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { WebSocket } from 'ws';
import { LanStreamRelay } from '../server/streamRelay.js';
import { createSignalingServer } from '../server/signaling.js';

function waitForMsg(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', handler);
      reject(new Error('Timed out waiting for WS message'));
    }, timeoutMs);
    const handler = (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(msg);
      }
    };
    ws.on('message', handler);
  });
}

async function run() {
  const app = express();
  const relay = new LanStreamRelay();
  const signaling = createSignalingServer({ streamRelay: relay });

  app.post('/api/stream/:transferId/:fileIndex', (req, res) => relay.handleUpload(req, res));
  app.get('/api/stream/:transferId/:fileIndex', (req, res) => relay.handleDownload(req, res));
  app.delete('/api/stream/:transferId', (req, res) => relay.handleCancel(req, res));

  const server = http.createServer(app);
  server.on('upgrade', (req, socket, head) => signaling.handleUpgrade(req, socket, head));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address();
  const baseHttp = `http://127.0.0.1:${port}`;
  const baseWs = `ws://127.0.0.1:${port}/ws`;

  let wsA;
  let wsB;
  try {
    // 1. Connect two peers
    wsA = new WebSocket(`${baseWs}?peerId=peer_alpha_001`);
    await new Promise((r) => wsA.once('open', r));
    const welcomeA = waitForMsg(wsA, (m) => m.type === 'welcome');
    wsA.send(JSON.stringify({ type: 'join', name: 'Cyan Fox', deviceType: 'laptop' }));
    const wA = await welcomeA;
    assert.equal(wA.self.name, 'Cyan Fox');
    assert.equal(wA.peers.length, 0);

    wsB = new WebSocket(`${baseWs}?peerId=peer_bravo_002`);
    await new Promise((r) => wsB.once('open', r));
    const peerJoinedA = waitForMsg(wsA, (m) => m.type === 'peer-joined');
    const welcomeB = waitForMsg(wsB, (m) => m.type === 'welcome');
    wsB.send(JSON.stringify({ type: 'join', name: 'Amber Lynx', deviceType: 'phone' }));
    const [jA, wB] = await Promise.all([peerJoinedA, welcomeB]);
    assert.equal(jA.peer.name, 'Amber Lynx');
    assert.equal(wB.peers.length, 1);
    assert.equal(wB.peers[0].name, 'Cyan Fox');

    // 2. Test rename broadcast
    const updatedOnA = waitForMsg(wsA, (m) => m.type === 'peer-updated');
    wsB.send(JSON.stringify({ type: 'rename', name: 'Solar Otter', deviceType: 'tablet' }));
    const up = await updatedOnA;
    assert.equal(up.peer.name, 'Solar Otter');
    assert.equal(up.peer.deviceType, 'tablet');

    // 3. Test text snippet sharing
    const textOnB = waitForMsg(wsB, (m) => m.type === 'text-share');
    const ackOnA = waitForMsg(wsA, (m) => m.type === 'text-share-ack');
    wsA.send(JSON.stringify({ type: 'text-share', id: 'txt1', to: 'peer_bravo_002', text: 'Hello LAN Wi-Fi!' }));
    const [tB, aA] = await Promise.all([textOnB, ackOnA]);
    assert.equal(tB.text, 'Hello LAN Wi-Fi!');
    assert.equal(aA.ok, true);

    // 4. Test transfer-decline
    const reqB1 = waitForMsg(wsB, (m) => m.type === 'transfer-request' && m.transferId === 'tx_decline_1');
    wsA.send(JSON.stringify({
      type: 'transfer-request',
      transferId: 'tx_decline_1',
      to: 'peer_bravo_002',
      files: [{ name: 'nope.bin', size: 123, type: 'application/octet-stream' }],
    }));
    await reqB1;
    const decA = waitForMsg(wsA, (m) => m.type === 'transfer-decline' && m.transferId === 'tx_decline_1');
    wsB.send(JSON.stringify({ type: 'transfer-decline', transferId: 'tx_decline_1', to: 'peer_alpha_001' }));
    await decA;

    // 5. Test zero-disk LAN HTTP chunked stream transfer (1.2 MB random binary, SHA-256 byte-exact check)
    const payload = crypto.randomBytes(1200 * 1024);
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');

    const reqB2 = waitForMsg(wsB, (m) => m.type === 'transfer-request' && m.transferId === 'tx_stream_2');
    wsA.send(JSON.stringify({
      type: 'transfer-request',
      transferId: 'tx_stream_2',
      to: 'peer_bravo_002',
      files: [{ name: 'sample.bin', size: payload.byteLength, type: 'application/octet-stream' }],
    }));
    await reqB2;

    const acceptA = waitForMsg(wsA, (m) => m.type === 'transfer-accept' && m.transferId === 'tx_stream_2');
    const readyB = waitForMsg(wsB, (m) => m.type === 'transfer-stream-ready' && m.transferId === 'tx_stream_2');
    wsB.send(JSON.stringify({ type: 'transfer-accept', transferId: 'tx_stream_2', to: 'peer_alpha_001' }));
    const [acc, rdy] = await Promise.all([acceptA, readyB]);
    assert.ok(acc.streamToken && acc.streamToken === rdy.streamToken);

    // Reject unauthorized token
    const badResp = await fetch(`${baseHttp}/api/stream/tx_stream_2/0?token=invalid_token_123456`);
    assert.equal(badResp.status, 403);

    // Simultaneous upload & download via PassThrough relay
    const streamUrl = `${baseHttp}/api/stream/tx_stream_2/0?token=${encodeURIComponent(acc.streamToken)}`;
    const downloadPromise = fetch(streamUrl).then(async (r) => {
      assert.equal(r.status, 200);
      return Buffer.from(await r.arrayBuffer());
    });
    const uploadPromise = fetch(streamUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.byteLength) },
      body: payload,
    }).then(async (r) => {
      assert.equal(r.status, 200);
      return r.json();
    });

    const [downloaded, uploaded] = await Promise.all([downloadPromise, uploadPromise]);
    const actualHash = crypto.createHash('sha256').update(downloaded).digest('hex');
    assert.equal(uploaded.bytes, payload.byteLength);
    assert.equal(actualHash, expectedHash);

    // 6. Test peer disconnect cleanup
    const leftOnA = waitForMsg(wsA, (m) => m.type === 'peer-left');
    wsB.close();
    const leftMsg = await leftOnA;
    assert.equal(leftMsg.peerId, 'peer_bravo_002');

    console.log('PASS: All signaling, text-share, decline, unauthorized-token, 1.2MB zero-disk stream relay SHA-256, and disconnect tests passed!');
  } finally {
    try { wsA?.close(); } catch {}
    try { wsB?.close(); } catch {}
    signaling.close();
    relay.close();
    server.close();
  }
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
