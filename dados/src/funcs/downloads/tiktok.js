import https from 'https'
import fs from 'fs'
import verificarAPI from '../API.js'

const CONFIG_FILE = JSON.parse(
  fs.readFileSync(new URL('../../config.json', import.meta.url), 'utf8')
)

const cache = new Map()
const CACHE_TTL = 60 * 60 * 1000

function getCached(key) {
  const item = cache.get(key)
  if (!item) return null
  if (Date.now() - item.ts > CACHE_TTL) {
    cache.delete(key)
    return null
  }
  return item.val
}

function setCache(key, val) {
  if (cache.size >= 1000) {
    const oldest = cache.keys().next().value
    cache.delete(oldest)
  }
  cache.set(key, { val, ts: Date.now() })
}

function request(url) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      let data = ''
      res.on('data', chunk => data += chunk)
      res.on('end', () => {
        try {
          resolve(JSON.parse(data))
        } catch {
          reject(new Error(`Resposta inválida da API (HTTP ${res.statusCode})`))
        }
      })
    }).on('error', reject)
  })
}

async function search(query) {
  const checkAPI = await verificarAPI()
  if (checkAPI !== true) return { ok: false, msg: checkAPI }

  try {
    if (!query) return { ok: false, msg: 'Termo de pesquisa inválido' }

    const cacheKey = `search:${query}`
    const cached = getCached(cacheKey)
    if (cached) return { ok: true, ...cached, cached: true }

    const { apikey_vex, site_vex } = CONFIG_FILE
    const url = `${site_vex}/api/pesquisa/tiktok?apikey=${apikey_vex}&query=${encodeURIComponent(query)}`
    const data = await request(url)

    const checkAfter = await verificarAPI(data)
    if (checkAfter !== true) return { ok: false, msg: checkAfter }

    // A resposta documentada da VEX vem em resposta.results, não em results.
    const results = data?.resposta?.results
      ?? data?.results
      ?? data?.data?.results
      ?? data?.result?.results
      ?? []

    if (!Array.isArray(results) || results.length === 0) {
      console.warn('[TIKTOK] Pesquisa sem resultados. Estrutura recebida:', {
        status: data?.status,
        codigo: data?.codigo,
        keys: Object.keys(data || {}),
        respostaKeys: Object.keys(data?.resposta || {})
      })
      return { ok: false, msg: data?.message || data?.mensagem || 'Nenhum vídeo encontrado pela API do TikTok' }
    }

    const video = results[Math.floor(Math.random() * results.length)]
    const directVideoUrl = video?.videoUrl
      || video?.video?.playAddr?.[0]
      || video?.video?.play_addr?.[0]

    let downloaded
    const tiktokUrl = video?.url || video?.shareUrl || video?.share_url

    // Prioriza o endpoint de download da VEX usando o link compartilhável.
    // O videoUrl da pesquisa pode ser uma URL CDN que retorna HTTP 403 fora do navegador.
    if (tiktokUrl) {
      downloaded = await dl(tiktokUrl)
      if (!downloaded.ok && directVideoUrl) {
        console.warn('[TIKTOK] Endpoint de download falhou; usando URL direta da pesquisa:', downloaded.msg)
        downloaded = {
          ok: true,
          title: video.desc || video.title || video.description,
          type: 'video',
          mime: 'video/mp4',
          urls: [directVideoUrl],
          author: video.author?.nickname || video.author?.name || video.author,
          username: video.author?.username || video.username,
          views: video.stats?.play || video.statistics?.playCount,
          likes: video.stats?.digg || video.statistics?.likeCount,
          comments: video.stats?.comment || video.statistics?.commentCount,
          shares: video.stats?.share || video.statistics?.shareCount
        }
      } else if (!downloaded.ok) {
        return downloaded
      }
    } else if (directVideoUrl) {
      downloaded = {
        ok: true,
        title: video.desc || video.title || video.description,
        type: 'video',
        mime: 'video/mp4',
        urls: [directVideoUrl],
        author: video.author?.nickname || video.author?.name || video.author,
        username: video.author?.username || video.username,
        views: video.stats?.play || video.statistics?.playCount,
        likes: video.stats?.digg || video.statistics?.likeCount,
        comments: video.stats?.comment || video.statistics?.commentCount,
        shares: video.stats?.share || video.statistics?.shareCount
      }
    } else {
      return { ok: false, msg: 'Resultado encontrado, mas sem link de vídeo válido' }
    }

    const result = {
      criador: 'DevTokyo',
      title: downloaded.title || video.desc || video.title,
      duration: video.duration,
      type: downloaded.type || 'video',
      mime: downloaded.mime || 'video/mp4',
      urls: downloaded.urls,
      author: downloaded.author || video.author?.nickname || video.author,
      username: downloaded.username || video.author?.username || video.username,
      views: downloaded.views,
      likes: downloaded.likes,
      comments: downloaded.comments,
      shares: downloaded.shares,
      link: video.url || video.shareUrl || video.share_url || directVideoUrl
    }

    if (!Array.isArray(result.urls) || !result.urls.length) {
      return { ok: false, msg: 'A API encontrou o vídeo, mas não retornou o arquivo para download' }
    }

    setCache(cacheKey, result)
    return { ok: true, ...result }
  } catch (err) {
    console.error('[TIKTOK] Erro na pesquisa:', err)
    return { ok: false, msg: err.message }
  }
}

async function dl(url) {
  const checkAPI = await verificarAPI()
  if (checkAPI !== true) return { ok: false, msg: checkAPI }

  try {
    if (!url) return { ok: false, msg: 'URL inválida' }

    const cached = getCached(`download:${url}`)
    if (cached) return { ok: true, ...cached, cached: true }

    const { apikey_vex, site_vex } = CONFIG_FILE
    const api = `${site_vex}/api/downloads/tiktok?apikey=${apikey_vex}&query=${encodeURIComponent(url)}`
    const data = await request(api)

    const checkAfter = await verificarAPI(data)
    if (checkAfter !== true) return { ok: false, msg: checkAfter }

    const result = data?.result || data?.resposta?.result || data?.resposta
    if (!result) return { ok: false, msg: 'Não foi possível obter o vídeo' }

    const response = {
      criador: 'DevTokyo',
      title: result.desc || result.title,
      type: result.type || 'video',
      mime: 'video/mp4',
      urls: result.video?.playAddr || result.videoUrl ? (result.video?.playAddr || [result.videoUrl]) : [],
      author: result.author?.nickname,
      username: result.author?.username,
      views: result.statistics?.playCount,
      likes: result.statistics?.likeCount,
      comments: result.statistics?.commentCount,
      shares: result.statistics?.shareCount
    }

    if (!response.urls.length) return { ok: false, msg: 'A API não retornou o link do arquivo de vídeo' }

    setCache(`download:${url}`, response)
    return { ok: true, ...response }
  } catch (err) {
    return { ok: false, msg: err.message }
  }
}

export { search, dl }
