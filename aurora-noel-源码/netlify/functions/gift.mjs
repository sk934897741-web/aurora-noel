import { getStore } from '@netlify/blobs'

const MAX_PHOTO_CHARS = 900 * 1024
const MAX_BODY_CHARS = 5 * 1024 * 1024
const MAX_AUDIO_BYTES = 5 * 1024 * 1024
const TTL = 30 * 24 * 60 * 60 * 1000

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})

const DATA_URL_RE = /^data:image\/(webp|jpeg|png);base64,(.+)$/

function makeId() {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 16)
}

function expired(gift) {
  return Date.now() - (gift.createdAt || 0) > TTL
}

function decodeDataUrl(dataUrl) {
  const match = DATA_URL_RE.exec(dataUrl)
  if (!match) return null
  const type = 'image/' + match[1]
  const buffer = Buffer.from(match[2], 'base64')
  return { type, buffer }
}

async function cleanup(metaStore, audioStore, imageStore, id) {
  await metaStore.delete(id).catch(() => {})
  await audioStore.delete(id).catch(() => {})
  try {
    const result = await imageStore.list({ prefix: `${id}/` })
    const keys = (result?.blobs || []).map(blob => blob.key)
    await Promise.all(keys.map(key => imageStore.delete(key).catch(() => {})))
  } catch {
    /* ignore */
  }
}

export default async (request) => {
  const metaStore = getStore({ name: 'gifts', consistency: 'strong' })
  const audioStore = getStore({ name: 'gift-audio', consistency: 'strong' })
  const imageStore = getStore({ name: 'gift-images', consistency: 'strong' })
  const { searchParams } = new URL(request.url)
  const id = searchParams.get('id') || ''

  if (request.method === 'GET') {
    if (!/^[a-f0-9]{16}$/.test(id)) return json(400, { error: 'bad-id' })
    const gift = await metaStore.get(id, { type: 'json' }).catch(() => null)
    if (!gift) return json(404, { error: 'not-found' })
    if (expired(gift)) {
      await cleanup(metaStore, audioStore, imageStore, id).catch(() => {})
      return json(410, { error: 'expired' })
    }

    if (searchParams.get('audio') === '1') {
      const entry = await audioStore.getWithMetadata(id, { type: 'arrayBuffer' }).catch(() => null)
      if (!entry?.data) return json(404, { error: 'audio-not-found' })
      return new Response(entry.data, {
        headers: {
          'content-type': entry.metadata?.type || 'audio/mpeg',
          'cache-control': 'public, max-age=86400',
        },
      })
    }

    const imageKey = searchParams.get('image')
    if (imageKey) {
      if (!new RegExp(`^${id}/p\\d+$`).test(imageKey)) return json(400, { error: 'bad-image' })
      const entry = await imageStore.getWithMetadata(imageKey, { type: 'arrayBuffer' }).catch(() => null)
      if (!entry?.data) return json(404, { error: 'image-not-found' })
      return new Response(entry.data, {
        headers: {
          'content-type': entry.metadata?.type || 'image/jpeg',
          'cache-control': 'public, max-age=86400',
        },
      })
    }

    return json(200, gift)
  }

  if (request.method === 'PUT') {
    if (!/^[a-f0-9]{16}$/.test(id)) return json(400, { error: 'bad-id' })
    const gift = await metaStore.get(id, { type: 'json' }).catch(() => null)
    if (!gift || expired(gift)) return json(404, { error: 'not-found' })
    const type = request.headers.get('content-type') || ''
    if (!/^audio\//.test(type)) return json(415, { error: 'bad-audio' })
    const buffer = await request.arrayBuffer()
    if (buffer.byteLength > MAX_AUDIO_BYTES) return json(413, { error: 'audio-too-large' })
    await audioStore.set(id, buffer, { metadata: { type } })
    gift.hasAudio = true
    await metaStore.setJSON(id, gift)
    return json(200, { ok: true })
  }

  if (request.method === 'DELETE') {
    if (!/^[a-f0-9]{16}$/.test(id)) return json(400, { error: 'bad-id' })
    await cleanup(metaStore, audioStore, imageStore, id)
    return json(200, { ok: true })
  }

  if (request.method !== 'POST') return json(405, { error: 'method' })

  let data
  try { data = await request.json() } catch { return json(400, { error: 'bad-json' }) }

  const name = String(data?.name || '').trim().slice(0, 24)
  const message = String(data?.message || '').trim().slice(0, 80)
  const audioName = String(data?.audioName || '').trim().slice(0, 80)
  const removed = Array.isArray(data?.removed)
    ? data.removed.filter(item => typeof item === 'string' && item.length < 40).slice(0, 16)
    : []
  const photos = Array.isArray(data?.photos) ? data.photos : []
  const validPhoto = photo => typeof photo?.data === 'string'
    && DATA_URL_RE.test(photo.data)
    && photo.data.length <= MAX_PHOTO_CHARS
  if (!photos.every(validPhoto)) return json(413, { error: 'photo-too-large' })

  const giftId = makeId()
  const storedPhotos = []
  for (let index = 0; index < photos.length; index += 1) {
    const decoded = decodeDataUrl(photos[index].data)
    if (!decoded) return json(413, { error: 'photo-too-large' })
    const key = `${giftId}/p${index}`
    const photoName = String(photos[index].name || 'photo').slice(0, 60)
    await imageStore.set(key, decoded.buffer, { metadata: { type: decoded.type, name: photoName } })
    storedPhotos.push({ name: photoName, key })
  }

  const payload = {
    v: 1,
    name,
    message,
    audioName,
    hasAudio: Boolean(data?.hasAudio),
    removed,
    photos: storedPhotos,
    createdAt: Date.now(),
  }
  if (JSON.stringify(payload).length > MAX_BODY_CHARS) {
    await cleanup(metaStore, audioStore, imageStore, giftId).catch(() => {})
    return json(413, { error: 'too-large' })
  }

  await metaStore.setJSON(giftId, payload)
  return json(200, { id: giftId })
}

export const config = { path: '/api/gift' }
