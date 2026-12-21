import crypto from 'node:crypto';

function pkcs7Unpad(buf) {
  const pad = buf[buf.length - 1];
  if (pad < 1 || pad > 32) return buf;
  return buf.subarray(0, buf.length - pad);
}

function pkcs7Pad(buf) {
  const block = 32;
  const pad = block - (buf.length % block);
  return Buffer.concat([buf, Buffer.alloc(pad, pad)]);
}

export function decodeAesKey(encodingAESKey) {
  const key = Buffer.from(`${encodingAESKey}=`, 'base64');
  if (key.length !== 32) {
    throw new Error(`encodingAESKey 解码后应为 32 字节，实际 ${key.length}`);
  }
  return key;
}

export function sha1Hex(...parts) {
  return crypto.createHash('sha1').update(parts.join('')).digest('hex');
}

export function verifySignature(token, timestamp, nonce, encrypt, signature) {
  const arr = [token, timestamp, nonce, encrypt].sort();
  return sha1Hex(...arr) === signature;
}

export function decryptMessage(encodingAESKey, encrypt, expectReceiveId) {
  const aesKey = decodeAesKey(encodingAESKey);
  const iv = aesKey.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, iv);
  decipher.setAutoPadding(false);
  const plain = pkcs7Unpad(Buffer.concat([
    decipher.update(Buffer.from(encrypt, 'base64')),
    decipher.final(),
  ]));
  const msgLen = plain.readUInt32BE(16);
  const msg = plain.subarray(20, 20 + msgLen).toString('utf8');
  const receiveId = plain.subarray(20 + msgLen).toString('utf8');
  if (expectReceiveId && receiveId !== expectReceiveId) {
    throw new Error(`receiveId 不匹配: got ${receiveId}`);
  }
  return msg;
}

export function encryptMessage(encodingAESKey, receiveId, plainXmlOrText) {
  const aesKey = decodeAesKey(encodingAESKey);
  const iv = aesKey.subarray(0, 16);
  const random = crypto.randomBytes(16);
  const msg = Buffer.from(String(plainXmlOrText), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(msg.length, 0);
  const corp = Buffer.from(String(receiveId || ''), 'utf8');
  const raw = pkcs7Pad(Buffer.concat([random, len, msg, corp]));
  const cipher = crypto.createCipheriv('aes-256-cbc', aesKey, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(raw), cipher.final()]).toString('base64');
}

export function buildEncryptedResponse(token, encodingAESKey, receiveId, plain) {
  const encrypt = encryptMessage(encodingAESKey, receiveId, plain);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(8).toString('hex');
  const signature = sha1Hex(...[token, timestamp, nonce, encrypt].sort());
  return (
    `<xml>`
    + `<Encrypt><![CDATA[${encrypt}]]></Encrypt>`
    + `<MsgSignature><![CDATA[${signature}]]></MsgSignature>`
    + `<TimeStamp>${timestamp}</TimeStamp>`
    + `<Nonce><![CDATA[${nonce}]]></Nonce>`
    + `</xml>`
  );
}

export function extractXmlField(xml, tag) {
  const cdata = xml.match(new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`));
  if (cdata) return cdata[1];
  const plain = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return plain ? plain[1] : '';
}
