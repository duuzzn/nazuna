import crypto from 'node:crypto';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const hmac = (key, value, encoding) => crypto.createHmac('sha256', key).update(value).digest(encoding);

function encode(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function getFileInfo(buffer) {
  if (buffer.subarray(0, 3).toString('hex') === 'ffd8ff') return { ext: 'jpg', mime: 'image/jpeg', folder: 'fotos' };
  if (buffer.subarray(0, 4).toString('hex') === '89504e47') return { ext: 'png', mime: 'image/png', folder: 'fotos' };
  if (buffer.subarray(0, 4).toString() === 'GIF8') return { ext: 'gif', mime: 'image/gif', folder: 'fotos' };
  if (buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP') return { ext: 'webp', mime: 'image/webp', folder: 'fotos' };
  if (buffer.subarray(4, 8).toString() === 'ftyp') return { ext: 'mp4', mime: 'video/mp4', folder: 'videos' };
  if (buffer.subarray(0, 3).toString() === 'ID3' || buffer[0] === 0xff && [0xfb, 0xf3, 0xf2].includes(buffer[1])) return { ext: 'mp3', mime: 'audio/mpeg', folder: 'audios' };
  if (buffer.subarray(0, 4).toString() === '%PDF') return { ext: 'pdf', mime: 'application/pdf', folder: 'documentos' };
  return { ext: 'bin', mime: 'application/octet-stream', folder: 'outros' };
}

function makePresignedUrl(method, key, expires) {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKey = process.env.S3_ACCESS_KEY_ID;
  const secretKey = process.env.S3_SECRET_ACCESS_KEY;
  const region = process.env.S3_REGION || 'auto';

  if (!endpoint || !bucket || !accessKey || !secretKey) {
    throw new Error('Configuração do armazenamento S3 incompleta no Railway.');
  }

  const endpointUrl = new URL(endpoint);
  const host = `${bucket}.${endpointUrl.host}`;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const canonicalUri = '/' + key.split('/').map(encode).join('/');
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${credentialScope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host'
  };
  const canonicalQuery = Object.keys(params).sort().map(k => `${encode(k)}=${encode(params[k])}`).join('&');
  const canonicalRequest = [method, canonicalUri, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + secretKey, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign, 'hex');
  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function upload(buffer, deleteAfter10Min = false) {
  if (!Buffer.isBuffer(buffer)) throw new Error('Entrada inválida: o dado fornecido não é um Buffer.');
  if (buffer.length > 50 * 1024 * 1024) throw new Error('Arquivo muito grande. O limite é 50MB.');

  const { ext, mime, folder } = getFileInfo(buffer);
  const fileName = `${Date.now()}_${crypto.randomBytes(5).toString('hex')}.${ext}`;
  const key = `${folder}/${fileName}`;
  const uploadUrl = makePresignedUrl('PUT', key, 300);

  const response = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': mime },
    body: buffer
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Falha no upload para o armazenamento: HTTP ${response.status} ${detail.slice(0, 250)}`);
  }

  // URL temporária assinada para a API de edição buscar a imagem.
  return makePresignedUrl('GET', key, 3600);
}

export default upload;
