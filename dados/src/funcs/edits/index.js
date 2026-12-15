import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Efeitos executados localmente no Railway: não dependem da VEX API nem de URL externa.
const FILTERS = {
  jornal: 'format=gray,eq=contrast=1.65:brightness=0.02,noise=alls=12:allf=t,unsharp=5:5:0.7',
  cinema: 'eq=saturation=0.78:contrast=1.16:brightness=-0.025,colorbalance=rs=0.05:gs=0.01:bs=-0.04,vignette=PI/5',
  blackwhite: 'hue=s=0,eq=contrast=1.12',
  desfoque: 'boxblur=12:2',
  wojakreaction: 'format=gray,eq=contrast=1.55:brightness=0.01,unsharp=7:7:1.3,noise=alls=5:allf=t',
  camera: 'eq=saturation=1.25:contrast=1.08:brightness=0.015,colorbalance=rs=0.06:gs=0.015:bs=-0.06,vignette=PI/6'
};

const cache = new Map();
const CACHE_TTL = 60 * 60 * 1000;

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() - item.ts > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return item.val;
}

function setCache(key, val) {
  if (cache.size >= 300) cache.delete(cache.keys().next().value);
  cache.set(key, { val, ts: Date.now() });
}

async function geraredit({ query, type }) {
  if (!query || !type) {
    return { ok: false, msg: '❌ Parâmetros obrigatórios não informados.' };
  }

  const filter = FILTERS[String(type).toLowerCase()];
  if (!filter) {
    return { ok: false, msg: '❌ Tipo de edição não reconhecido.' };
  }

  const cacheKey = `edit:${type}:${query}`;
  const cached = getCached(cacheKey);
  if (cached) return { ok: true, ...cached, cached: true };

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nazuna-edit-'));
  const inputPath = path.join(workDir, `input-${randomUUID()}.img`);
  const outputPath = path.join(workDir, 'result.png');

  try {
    const imageResponse = await fetch(query, { signal: AbortSignal.timeout(20000) });
    if (!imageResponse.ok) {
      return { ok: false, msg: `❌ Não consegui baixar a imagem original (HTTP ${imageResponse.status}).` };
    }

    const inputBuffer = Buffer.from(await imageResponse.arrayBuffer());
    if (!inputBuffer.length) {
      return { ok: false, msg: '❌ A imagem recebida está vazia.' };
    }
    if (inputBuffer.length > 25 * 1024 * 1024) {
      return { ok: false, msg: '❌ A imagem é muito grande (limite de 25 MB).' };
    }

    await fs.writeFile(inputPath, inputBuffer);
    await execFileAsync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inputPath,
      '-vf', filter,
      '-frames:v', '1',
      '-f', 'image2',
      outputPath
    ], { timeout: 45000, maxBuffer: 4 * 1024 * 1024 });

    const buffer = await fs.readFile(outputPath);
    if (!buffer.length) {
      return { ok: false, msg: '❌ O editor não produziu uma imagem.' };
    }

    const result = { buffer };
    setCache(cacheKey, result);
    return { ok: true, ...result };
  } catch (err) {
    console.error(`[EDITS] Falha na edição ${type}:`, err?.stderr || err?.message || err);
    const detail = String(err?.message || '');
    if (detail.includes('ENOENT') || detail.includes('ffmpeg')) {
      return { ok: false, msg: '❌ O editor local não encontrou o FFmpeg no servidor.' };
    }
    return { ok: false, msg: '❌ Não foi possível processar essa imagem. Tente outra foto.' };
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export { geraredit };
