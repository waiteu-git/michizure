import { SELF, env } from 'cloudflare:test'
import { describe, it, expect } from 'vitest'
import worker from '../src/index'
import type { Env } from '../src/index'
import { generateSalt, deriveKeys } from '../src/keys'
import { seal } from '../src/box'
import {
  MAX_AUTH_REQUEST_BYTES,
  MAX_BLOB_VERSION,
  MAX_REQUEST_BYTES,
  base64FieldInvalid,
  blobShapeInvalid,
  utf8Bytes,
} from '../src/types'

const FAST = 100_000 // サーバーが受け付ける最小値（MIN_ITERATIONS）
const BASE = 'https://example.com'
const JSON_HEADERS = { 'Content-Type': 'application/json' }

/**
 * 🔴 **サーバーは中身を読めないので、守れるのは「形」と「大きさ」だけ。**
 *
 * 形を見ていない欄は、改変したクライアントが好きな物を入れられる＝暗号文でない物が
 * 保存され、認証なしの /salt からそのまま読めてしまう。大きさを文字数で測ると、
 * 3バイトの字で3倍まで入る。ここは「公式のクライアントが出す形は通る／それ以外は断る」を
 * 経路ごとに固定する。
 */
async function payload(passphrase = 'あいことば') {
  const salt = generateSalt()
  const { authKey, encKeyBits } = await deriveKeys(passphrase, salt, FAST)
  const blob = { ...(await seal(encKeyBits, { name: '旅', members: [], bookings: [] })), blobVersion: 1 }
  return { salt, authKey, blob, encKeyBits }
}

const postRooms = (body: string) => SELF.fetch(`${BASE}/api/rooms`, { method: 'POST', headers: JSON_HEADERS, body })

async function create(overrides: Record<string, unknown> = {}) {
  const { salt, authKey, blob } = await payload()
  return postRooms(JSON.stringify({ salt, authKey, blob, iterations: FAST, kdfVersion: 2, ...overrides }))
}

async function makeRoom() {
  const p = await payload()
  const res = await postRooms(
    JSON.stringify({ salt: p.salt, authKey: p.authKey, blob: p.blob, iterations: FAST, kdfVersion: 2 }),
  )
  expect(res.status).toBe(200)
  return { ...((await res.json()) as { roomId: string; token: string; rev: number }), ...p }
}

const enter = (roomId: string, body: string) =>
  SELF.fetch(`${BASE}/api/rooms/${roomId}/enter`, { method: 'POST', headers: JSON_HEADERS, body })

const del = (roomId: string, body: string) =>
  SELF.fetch(`${BASE}/api/rooms/${roomId}`, { method: 'DELETE', headers: JSON_HEADERS, body })

const getBlob = (roomId: string, token: string) =>
  SELF.fetch(`${BASE}/api/rooms/${roomId}/blob`, { headers: { Authorization: `Bearer ${token}` } })

const putBlob = (roomId: string, token: string, body: string) =>
  SELF.fetch(`${BASE}/api/rooms/${roomId}/blob`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, ...JSON_HEADERS },
    body,
  })

const stored = async (roomId: string, token: string) =>
  (await (await getBlob(roomId, token)).json()) as { ciphertext: string; iv: string; blobVersion: unknown; rev: number }

async function connect(roomId: string, token: string) {
  const res = await SELF.fetch(`${BASE}/api/rooms/${roomId}/ws?token=${token}&client=t`, {
    headers: { Upgrade: 'websocket' },
  })
  const ws = res.webSocket
  if (!ws) throw new Error(`WebSocket upgrade に失敗: status=${res.status}`)
  const received: { type: string; code?: string; rev?: number }[] = []
  ws.addEventListener('message', (e: MessageEvent) => received.push(JSON.parse(e.data as string)))
  ws.accept()
  const waitFor = async (pred: (m: { type: string; code?: string }) => boolean, ms = 1000) => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const hit = received.find(pred)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 10))
    }
    return undefined
  }
  return { res, ws, received, waitFor }
}

/** Worker の入口を直に呼ぶ。Content-Length を自分で決めたい時だけ使う（SELF.fetch は付け直す） */
const direct = (request: Request) => worker.fetch(request as never, env as unknown as Env)

describe('salt と authKey の形（純粋関数）', () => {
  it('公式のクライアントが出す形は通る', async () => {
    const { salt, authKey } = await payload()
    expect(salt).toHaveLength(24) // 16 バイトの base64
    expect(authKey).toHaveLength(44) // 32 バイトの base64
    expect(base64FieldInvalid(salt, 64)).toBe(false)
    expect(base64FieldInvalid(authKey, 64)).toBe(false)
    expect(base64FieldInvalid('A'.repeat(64), 64)).toBe(false)
    expect(base64FieldInvalid('ab+/09AZ==', 64)).toBe(false)
  })

  it('文字列でない・空・長すぎる・base64 の字でない物は断る', () => {
    for (const bad of [
      undefined,
      null,
      0,
      1,
      true,
      {},
      [],
      ['AAAA'],
      { length: 4 },
      '',
      'A'.repeat(65),
      '!!!',
      'AAAA AAAA',
      'あいう',
      '<b>',
      'AA=A',
      '====',
      'AAAA\n',
    ]) {
      expect(base64FieldInvalid(bad, 64), JSON.stringify(bad)).toBe(true)
    }
  })
})

describe('部屋の作成：salt と authKey', () => {
  it('公式のクライアントが出す形は通り、salt はそのまま返る（負の対照）', async () => {
    const room = await makeRoom()
    const got = (await (await SELF.fetch(`${BASE}/api/rooms/${room.roomId}/salt`)).json()) as { salt: string }
    expect(got.salt).toBe(room.salt)
  })

  it('salt が 300KB の文字列なら 400', async () => {
    expect((await create({ salt: 'A'.repeat(300 * 1024) })).status).toBe(400)
  })

  it('salt が object・配列・数値なら 400', async () => {
    for (const salt of [{ a: 1 }, { length: 24 }, ['AAAA'], [], 12345, true]) {
      expect((await create({ salt })).status, JSON.stringify(salt)).toBe(400)
    }
  })

  it('salt が base64 の字でない・65 文字以上なら 400', async () => {
    for (const salt of ['!!!', 'あいうえお', '<script>', 'AAAA AAAA', 'A'.repeat(65)]) {
      expect((await create({ salt })).status, salt).toBe(400)
    }
  })

  it('authKey が object・配列・数値・長すぎる・base64 の字でないなら 400', async () => {
    for (const authKey of [{ a: 1 }, ['AAAA'], 12345, true, 'A'.repeat(65), 'A'.repeat(1000), 'あいう', 'a b']) {
      expect((await create({ authKey })).status, JSON.stringify(authKey).slice(0, 20)).toBe(400)
    }
  })
})

describe('入室と削除：authKey', () => {
  it('公式のクライアントが出す形は通る（負の対照）', async () => {
    const room = await makeRoom()
    expect((await enter(room.roomId, JSON.stringify({ authKey: room.authKey }))).status).toBe(200)
    expect((await del(room.roomId, JSON.stringify({ authKey: room.authKey }))).status).toBe(200)
  })

  it('authKey が object・配列・数値・長すぎる・base64 の字でないなら 400（入室）', async () => {
    const room = await makeRoom()
    for (const authKey of [{ a: 1 }, ['AAAA'], 12345, true, 'A'.repeat(65), 'あいう', 'a b']) {
      const res = await enter(room.roomId, JSON.stringify({ authKey }))
      expect(res.status, JSON.stringify(authKey).slice(0, 20)).toBe(400)
    }
    // 形で断った分は合言葉の失敗に数えない（部屋まで届いていない）＝正しい鍵はそのまま通る
    expect((await enter(room.roomId, JSON.stringify({ authKey: room.authKey }))).status).toBe(200)
  })

  it('authKey が object・配列・数値・長すぎる・base64 の字でないなら 400（削除）', async () => {
    const room = await makeRoom()
    for (const authKey of [{ a: 1 }, ['AAAA'], 12345, true, 'A'.repeat(65), 'あいう', 'a b']) {
      const res = await del(room.roomId, JSON.stringify({ authKey }))
      expect(res.status, JSON.stringify(authKey).slice(0, 20)).toBe(400)
    }
    expect((await SELF.fetch(`${BASE}/api/rooms/${room.roomId}/salt`)).status).toBe(200) // 消えていない
  })
})

describe('本文が JSON の object でない時', () => {
  const NOT_OBJECTS = ['null', '[]', '[1,2]', '5', '"x"', 'true']

  it('作成は 400（未処理の例外で 500 にしない）', async () => {
    for (const body of NOT_OBJECTS) expect((await postRooms(body)).status, body).toBe(400)
  })

  it('入室は 400', async () => {
    const room = await makeRoom()
    for (const body of NOT_OBJECTS) expect((await enter(room.roomId, body)).status, body).toBe(400)
  })

  it('削除は 400（部屋は残る）', async () => {
    const room = await makeRoom()
    for (const body of NOT_OBJECTS) expect((await del(room.roomId, body)).status, body).toBe(400)
    expect((await SELF.fetch(`${BASE}/api/rooms/${room.roomId}/salt`)).status).toBe(200)
  })

  it('書き込みは 400（中身は変わらない）', async () => {
    const room = await makeRoom()
    for (const body of NOT_OBJECTS) expect((await putBlob(room.roomId, room.token, body)).status, body).toBe(400)
    expect((await stored(room.roomId, room.token)).rev).toBe(room.rev)
  })
})

describe('blobVersion の形', () => {
  const BAD: unknown[] = ['1', 'あ'.repeat(1000), { a: 1 }, [1], 1.5, 0, -1, MAX_BLOB_VERSION + 1, 1e300, null, true]

  it('整数で範囲の内だけ通す（純粋関数）', () => {
    const blob = (blobVersion: unknown) => ({ ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion })
    expect(blobShapeInvalid(blob(1))).toBe(false) // 公式のクライアントが送る値
    expect(blobShapeInvalid(blob(MAX_BLOB_VERSION))).toBe(false)
    for (const v of BAD) expect(blobShapeInvalid(blob(v)), JSON.stringify(v)?.slice(0, 20)).toBe(true)
    expect(blobShapeInvalid({ ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA' })).toBe(true) // 欄が無い
  })

  it('作成で断る', async () => {
    const { blob } = await payload()
    for (const blobVersion of BAD) {
      const res = await create({ blob: { ...blob, blobVersion } })
      expect(res.status, JSON.stringify(blobVersion)?.slice(0, 20)).toBe(400)
    }
  })

  it('PUT で断り、保存済みの中身は変わらない', async () => {
    const room = await makeRoom()
    const before = await stored(room.roomId, room.token)
    for (const blobVersion of BAD) {
      const res = await putBlob(
        room.roomId,
        room.token,
        JSON.stringify({ ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion, baseRev: before.rev }),
      )
      expect(res.status, JSON.stringify(blobVersion)?.slice(0, 20)).toBe(400)
    }
    expect(await stored(room.roomId, room.token)).toEqual(before)
  })

  it('WebSocket の update で断り、保存済みの中身は変わらない', async () => {
    const room = await makeRoom()
    const before = await stored(room.roomId, room.token)
    const c = await connect(room.roomId, room.token)
    await c.waitFor((m) => m.type === 'init')
    for (const blobVersion of BAD) {
      c.ws.send(
        JSON.stringify({
          type: 'update',
          blob: { ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion },
          baseRev: before.rev,
        }),
      )
    }
    await new Promise((r) => setTimeout(r, 300))
    expect(c.received.filter((m) => m.code === 'invalid_blob')).toHaveLength(BAD.length)
    expect(await stored(room.roomId, room.token)).toEqual(before)
    c.ws.close(1000, 'test done')
  })

  it('公式の値（1）は 3 経路とも通る（負の対照）', async () => {
    const room = await makeRoom()
    const blob = { ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion: 1 }
    expect((await putBlob(room.roomId, room.token, JSON.stringify({ ...blob, baseRev: room.rev }))).status).toBe(200)
    const c = await connect(room.roomId, room.token)
    const init = await c.waitFor((m) => m.type === 'init')
    c.ws.send(JSON.stringify({ type: 'update', blob: { ...blob, ciphertext: 'QUJDRUY=' }, baseRev: (init as { rev: number }).rev }))
    await new Promise((r) => setTimeout(r, 200))
    expect((await stored(room.roomId, room.token)).ciphertext).toBe('QUJDRUY=')
    c.ws.close(1000, 'test done')
  })
})

describe('本文の大きさは、文字数でなく UTF-8 のバイト数で測る', () => {
  /** `pad` の欄を足して、本文をちょうど `chars` 文字にする */
  const padTo = (fields: Record<string, unknown>, chars: number, ch: string) => {
    const empty = JSON.stringify({ ...fields, pad: '' }).length
    const body = JSON.stringify({ ...fields, pad: ch.repeat(chars - empty) })
    expect(body).toHaveLength(chars)
    return body
  }

  it('base64 の暗号文は 1 文字＝1 バイト（公式の本文は測り方を変えても同じ大きさ）', async () => {
    const { salt, authKey, blob } = await payload()
    const body = JSON.stringify({ salt, authKey, blob, iterations: FAST, kdfVersion: 2 })
    expect(utf8Bytes(body)).toBe(body.length)
    expect(utf8Bytes('あ')).toBe(3)
    expect(utf8Bytes('😀')).toBe(4)
  })

  it('作成：上限ちょうどの文字数でも、3 バイトの字なら 413', async () => {
    const { salt, authKey, blob } = await payload()
    const body = padTo({ salt, authKey, blob, iterations: FAST, kdfVersion: 2 }, MAX_REQUEST_BYTES, 'あ')
    expect(utf8Bytes(body)).toBeGreaterThan(MAX_REQUEST_BYTES)
    expect((await postRooms(body)).status).toBe(413)
  })

  it('作成：1 バイトの字で上限ちょうどは、今までどおり通る（負の対照）', async () => {
    const { salt, authKey, blob } = await payload()
    const body = padTo({ salt, authKey, blob, iterations: FAST, kdfVersion: 2 }, MAX_REQUEST_BYTES, 'A')
    expect((await postRooms(body)).status).toBe(200)
    expect((await postRooms(body + ' ')).status).toBe(413) // 1 バイト超えたら断る
  })

  it('PUT：上限ちょうどの文字数でも、3 バイトの字なら 413（中身は変わらない）', async () => {
    const room = await makeRoom()
    const fields = { ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion: 1, baseRev: room.rev }
    expect((await putBlob(room.roomId, room.token, padTo(fields, MAX_REQUEST_BYTES, 'あ'))).status).toBe(413)
    expect((await stored(room.roomId, room.token)).rev).toBe(room.rev)
  })

  it('PUT：1 バイトの字で上限ちょうどは、今までどおり通る（負の対照）', async () => {
    const room = await makeRoom()
    const fields = { ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion: 1, baseRev: room.rev }
    expect((await putBlob(room.roomId, room.token, padTo(fields, MAX_REQUEST_BYTES, 'A'))).status).toBe(200)
  })

  // ⚠ WebSocket は 1 通の大きさに実行環境の上限があるので、上限ぎりぎりの文字数でなく
  // 「文字数では上限の内・バイト数では上限の外」の大きさで確かめる
  it('WebSocket：文字数では上限の内でも、バイト数が超えていれば断る', async () => {
    const room = await makeRoom()
    const c = await connect(room.roomId, room.token)
    await c.waitFor((m) => m.type === 'init')
    const msg = JSON.stringify({
      type: 'update',
      blob: { ciphertext: 'QUJDRA==', iv: 'AAAAAAAAAAAAAAAA', blobVersion: 1 },
      baseRev: room.rev,
      pad: 'あ'.repeat(200_000),
    })
    expect(msg.length).toBeLessThan(MAX_REQUEST_BYTES)
    expect(utf8Bytes(msg)).toBeGreaterThan(MAX_REQUEST_BYTES)
    c.ws.send(msg)
    expect(await c.waitFor((m) => m.type === 'error')).toMatchObject({ code: 'blob_too_large' })
    expect((await stored(room.roomId, room.token)).rev).toBe(room.rev)
    c.ws.close(1000, 'test done')
  })
})

describe('入室と削除の本文の上限', () => {
  const big = (authKey: string) => JSON.stringify({ authKey, pad: 'A'.repeat(MAX_AUTH_REQUEST_BYTES) })

  it('入室：上限を超える本文は、正しい authKey が入っていても 413', async () => {
    const room = await makeRoom()
    expect((await enter(room.roomId, big(room.authKey))).status).toBe(413)
  })

  it('削除：上限を超える本文は、正しい authKey が入っていても 413（部屋は残る）', async () => {
    const room = await makeRoom()
    expect((await del(room.roomId, big(room.authKey))).status).toBe(413)
    expect((await getBlob(room.roomId, room.token)).status).toBe(200)
  })

  it('3 バイトの字で上限を超える本文も 413（バイト数で測る）', async () => {
    const room = await makeRoom()
    const body = JSON.stringify({ authKey: room.authKey, pad: 'あ'.repeat(Math.ceil(MAX_AUTH_REQUEST_BYTES / 2)) })
    expect(body.length).toBeLessThan(MAX_AUTH_REQUEST_BYTES)
    expect((await enter(room.roomId, body)).status).toBe(413)
  })

  it('正規の大きさは今までどおり（負の対照）', async () => {
    const room = await makeRoom()
    const body = JSON.stringify({ authKey: room.authKey })
    expect(utf8Bytes(body)).toBeLessThan(MAX_AUTH_REQUEST_BYTES / 10) // 上限は正規の 10 倍より広い
    expect((await enter(room.roomId, body)).status).toBe(200)
    expect((await del(room.roomId, body)).status).toBe(200)
  })

  it('Content-Length が上限を超えていれば、本文を読まずに 413', async () => {
    for (const [method, path] of [
      ['POST', '/api/rooms/ZZZZZZZZZZZZZZZZ/enter'],
      ['DELETE', '/api/rooms/ZZZZZZZZZZZZZZZZ'],
      ['POST', '/api/rooms'],
    ] as const) {
      const limit = path === '/api/rooms' ? MAX_REQUEST_BYTES : MAX_AUTH_REQUEST_BYTES
      const req = new Request(`${BASE}${path}`, {
        method,
        headers: { ...JSON_HEADERS, 'Content-Length': String(limit + 1) },
        body: '{}',
      })
      const res = await direct(req)
      expect(res.status, path).toBe(413)
      expect(req.bodyUsed, path).toBe(false)
    }
  })

  it('PUT も Content-Length が上限を超えていれば、本文を読まずに 413', async () => {
    const room = await makeRoom()
    const req = new Request(`${BASE}/api/rooms/${room.roomId}/blob`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${room.token}`, ...JSON_HEADERS, 'Content-Length': String(MAX_REQUEST_BYTES + 1) },
      body: '{}',
    })
    const res = await direct(req)
    expect(res.status).toBe(413)
    expect(req.bodyUsed).toBe(false)
  })

  it('Content-Length が無いだけでは断らない（読んだ後に同じ上限で見る）', async () => {
    const room = await makeRoom()
    const noLength = (body: string) => {
      const req = new Request(`${BASE}/api/rooms/${room.roomId}/enter`, { method: 'POST', body })
      req.headers.delete('Content-Length')
      expect(req.headers.get('Content-Length')).toBeNull()
      return direct(req)
    }
    expect((await noLength(JSON.stringify({ authKey: room.authKey }))).status).toBe(200)
    expect((await noLength(big(room.authKey))).status).toBe(413)
  })

  it('Content-Length が数でなくても、読んだ後の大きさで決める', async () => {
    const room = await makeRoom()
    const req = new Request(`${BASE}/api/rooms/${room.roomId}/enter`, {
      method: 'POST',
      headers: { 'Content-Length': 'abc' },
      body: JSON.stringify({ authKey: room.authKey }),
    })
    expect((await direct(req)).status).toBe(200)
  })
})

describe('API の応答は蓄えさせない（Cache-Control と nosniff）', () => {
  const expectHeaders = (res: Response, label: string) => {
    expect(res.headers.get('Cache-Control'), label).toBe('no-store')
    expect(res.headers.get('X-Content-Type-Options'), label).toBe('nosniff')
  }

  it('token や暗号文を返す応答に付く（作成・入室・/blob・/salt）', async () => {
    const p = await payload()
    const created = await postRooms(
      JSON.stringify({ salt: p.salt, authKey: p.authKey, blob: p.blob, iterations: FAST, kdfVersion: 2 }),
    )
    expect(created.status).toBe(200)
    expectHeaders(created, '作成')
    const room = (await created.json()) as { roomId: string; token: string; rev: number }

    const entered = await enter(room.roomId, JSON.stringify({ authKey: p.authKey }))
    expect(entered.status).toBe(200)
    expectHeaders(entered, '入室')

    const blob = await getBlob(room.roomId, room.token)
    expect(blob.status).toBe(200)
    expectHeaders(blob, 'GET /blob')

    const put = await putBlob(room.roomId, room.token, JSON.stringify({ ...p.blob, baseRev: room.rev }))
    expect(put.status).toBe(200)
    expectHeaders(put, 'PUT /blob')

    const salt = await SELF.fetch(`${BASE}/api/rooms/${room.roomId}/salt`)
    expect(salt.status).toBe(200)
    expectHeaders(salt, '/salt')

    const deleted = await del(room.roomId, JSON.stringify({ authKey: p.authKey }))
    expect(deleted.status).toBe(200)
    expectHeaders(deleted, '削除')
  })

  it('断る応答にも付く（400・401・404・409・413）', async () => {
    const room = await makeRoom()
    const cases: [string, number, Response][] = [
      ['token なしの /blob', 401, await SELF.fetch(`${BASE}/api/rooms/${room.roomId}/blob`)],
      ['違う authKey の入室', 401, await enter(room.roomId, JSON.stringify({ authKey: 'A'.repeat(44) }))],
      ['無い部屋の /salt', 404, await SELF.fetch(`${BASE}/api/rooms/ZZZZZZZZZZZZZZZZ/salt`)],
      ['無い部屋の入室', 404, await enter('ZZZZZZZZZZZZZZZZ', JSON.stringify({ authKey: 'A'.repeat(44) }))],
      ['無い経路', 404, await SELF.fetch(`${BASE}/api/nothing`)],
      ['壊れた本文の作成', 400, await postRooms('{')],
      ['古い版の書き込み', 409, await putBlob(room.roomId, room.token, JSON.stringify({ ...room.blob, baseRev: 999 }))],
      ['大きすぎる入室', 413, await enter(room.roomId, JSON.stringify({ pad: 'A'.repeat(MAX_AUTH_REQUEST_BYTES) }))],
      ['Upgrade の無い /ws', 400, await SELF.fetch(`${BASE}/api/rooms/${room.roomId}/ws?token=${room.token}`)],
    ]
    for (const [label, status, res] of cases) {
      expect(res.status, label).toBe(status)
      expectHeaders(res, label)
    }
  })

  it('生存確認にも付く', async () => {
    expectHeaders(await SELF.fetch(`${BASE}/api/health`), '/api/health')
  })

  it('WebSocket の upgrade（101）は今までどおり開く', async () => {
    const room = await makeRoom()
    const c = await connect(room.roomId, room.token)
    expect(c.res.status).toBe(101)
    expect(await c.waitFor((m) => m.type === 'init')).toBeTruthy()
    c.ws.close(1000, 'test done')
  })

  it('/r/<部屋ID>（アプリの殻）には付けない＝殻の Cache-Control は配信側のまま', async () => {
    const res = await SELF.fetch(`${BASE}/r/ZZZZZZZZZZZZZZZZ`)
    expect(res.headers.get('Cache-Control')).not.toBe('no-store')
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow') // 今までどおり
    await res.arrayBuffer()
  })
})
