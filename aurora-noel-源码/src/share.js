const endpoint = '/api/gift'
const MAX_PHOTO_CHARS = 900 * 1024
const MAX_AUDIO_BYTES = 5 * 1024 * 1024
const PHOTO_BUDGET_CHARS = 24 * 1024
const BODY_BUDGET_CHARS = 5 * 1024 * 1024
const BODY_RESERVE_CHARS = 24 * 1024

async function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file) } catch {}
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return image
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function compressPhoto(file) {
  const source = await loadBitmap(file)
  const width = source.width || source.naturalWidth
  const height = source.height || source.naturalHeight
  const passes = [
    { max: 720, quality: .66 },
    { max: 560, quality: .56 },
    { max: 440, quality: .46 },
  ]
  let data = ''
  for (const pass of passes) {
    const ratio = Math.min(1, pass.max / Math.max(width, height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * ratio))
    canvas.height = Math.max(1, Math.round(height * ratio))
    canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height)
    data = canvas.toDataURL('image/webp', pass.quality)
    if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', pass.quality)
    if (data.length <= PHOTO_BUDGET_CHARS) break
  }
  source.close?.()
  return data
}

export async function createShareLink({ name, message, removed, photos, audioFile, onProgress, onAudioProgress }) {
  if (location.protocol === 'file:') throw new Error('unavailable')
  if (audioFile && audioFile.size > MAX_AUDIO_BYTES) throw new Error('audio-too-large')
  const candidates = photos.filter(item => item.blob)
  const payloadPhotos = []
  let bodyChars = BODY_RESERVE_CHARS
  for (let index = 0; index < candidates.length; index++) {
    const item = candidates[index]
    const data = await compressPhoto(item.blob)
    if (data.length > MAX_PHOTO_CHARS) throw new Error('photo-too-large')
    const addChars = data.length + String(item.name || 'photo').length + 40
    if (bodyChars + addChars > BODY_BUDGET_CHARS) break
    bodyChars += addChars
    payloadPhotos.push({ name: item.name, data })
    onProgress?.(index + 1, candidates.length)
  }

  const body = JSON.stringify({
    name,
    message,
    removed,
    photos: payloadPhotos,
    audioName: audioFile?.name || '',
    hasAudio: Boolean(audioFile),
  })
  if (body.length > BODY_BUDGET_CHARS) throw new Error('too-large')

  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
  } catch {
    throw new Error('network')
  }
  const type = response.headers.get('content-type') || ''
  if (!type.includes('application/json')) throw new Error('unavailable')
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result.error || 'failed')

  let hasAudio = false
  if (audioFile) {
    onAudioProgress?.('正在上传音乐…')
    let audioResponse
    try {
      audioResponse = await fetch(`${endpoint}?id=${encodeURIComponent(result.id)}`, {
        method: 'PUT',
        headers: { 'content-type': audioFile.type || 'audio/mpeg' },
        body: audioFile,
      })
    } catch {
      await fetch(`${endpoint}?id=${encodeURIComponent(result.id)}`, { method: 'DELETE' }).catch(() => {})
      throw new Error('network')
    }
    if (!audioResponse.ok) {
      await fetch(`${endpoint}?id=${encodeURIComponent(result.id)}`, { method: 'DELETE' }).catch(() => {})
      throw new Error(audioResponse.status === 413 ? 'audio-too-large' : 'audio-failed')
    }
    hasAudio = true
    onAudioProgress?.('')
  }

  return { id: result.id, hasAudio, url: `${location.origin}${location.pathname}?gift=${result.id}` }
}

async function fetchWithTimeout(url, ms = 20000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  try {
    return await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function fetchWithRetry(url, attempts = 3) {
  let response
  for (let index = 0; index < attempts; index++) {
    response = await fetchWithTimeout(url)
    if (response.status !== 404 || index === attempts - 1) return response
    await new Promise(resolve => setTimeout(resolve, 1500))
  }
  return response
}

export async function loadGift(id) {
  if (location.protocol === 'file:') throw new Error('unavailable')
  let response
  try {
    response = await fetchWithRetry(`${endpoint}?id=${encodeURIComponent(id)}`)
  } catch {
    throw new Error('network')
  }
  const type = response.headers.get('content-type') || ''
  if (!type.includes('application/json')) throw new Error('unavailable')
  const result = await response.json().catch(() => ({}))
  if (response.status === 404) throw new Error('not-found')
  if (response.status === 410) throw new Error('expired')
  if (!response.ok) throw new Error(result.error || 'failed')
  return result
}

export async function loadGiftImage(id, key) {
  if (location.protocol === 'file:') throw new Error('unavailable')
  const response = await fetchWithTimeout(`${endpoint}?id=${encodeURIComponent(id)}&image=${encodeURIComponent(key)}`)
  if (!response.ok) throw new Error('image-failed')
  return URL.createObjectURL(await response.blob())
}

export async function loadGiftAudio(id) {
  if (location.protocol === 'file:') throw new Error('unavailable')
  let last
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchWithTimeout(`${endpoint}?id=${encodeURIComponent(id)}&audio=1`)
      if (response.ok) return response.blob()
      last = new Error('audio-failed')
    } catch (error) {
      last = error
    }
    await new Promise(resolve => setTimeout(resolve, 1200))
  }
  throw last || new Error('audio-failed')
}
