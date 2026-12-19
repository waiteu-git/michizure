import { describe, it, expect } from 'vitest'
import { bookingConflictHtml, sideCountHtml } from '../src/client/html'
import type { Booking, RoomState } from '../src/client/api'

/**
 * 🔴 **衝突パネルは、相手の版（復号した中身）をそのまま画面に出す。**
 *
 * 中身の形はサーバーが確かめられないので、同じ部屋の人は「配列のはずの欄」を
 * `{ length: '<img …>' }` のような物に差し替えて送れる。`.length` を数だと信じて
 * そのまま HTML に入れると、相手の端末で script が動く。
 */
const PAYLOAD = '<img src=x onerror=alert(1)>'

function booking(over: Record<string, unknown> = {}): Booking {
  return {
    id: 'b1',
    category: '食費',
    description: '夕食',
    payer: 'm1',
    amount: 1000,
    participants: ['m1', 'm2'],
    paid: {},
    ...over,
  } as Booking
}

describe('衝突パネルの1件ぶん', () => {
  it('普通の記録は、今までどおりの文になる（負の対照）', () => {
    const html = bookingConflictHtml(booking(), 'たろう')
    expect(html).toContain('食費 夕食 1,000円')
    expect(html).toContain('たろう が立替 ／ 2人で割る')
  })

  it('participants の length に HTML を入れても tag が出ない', () => {
    const html = bookingConflictHtml(booking({ participants: { length: PAYLOAD } }), 'たろう')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('onerror')
    expect(html).toContain('0人で割る')
  })

  it('配列でない participants は 0 人と数える（数に見える文字列も信じない）', () => {
    expect(bookingConflictHtml(booking({ participants: { length: '7' } }), 'たろう')).toContain('0人で割る')
    expect(bookingConflictHtml(booking({ participants: 'abc' }), 'たろう')).toContain('0人で割る')
    expect(bookingConflictHtml(booking({ participants: undefined }), 'たろう')).toContain('0人で割る')
  })

  it('文字の欄と名前は逃がす', () => {
    const html = bookingConflictHtml(booking({ category: PAYLOAD, description: PAYLOAD }), PAYLOAD)
    expect(html).not.toContain('<img')
  })

  it('金額に文字を入れても tag が出ない', () => {
    expect(bookingConflictHtml(booking({ amount: PAYLOAD }), 'たろう')).not.toContain('<img')
  })

  it('消された側は固定の文', () => {
    expect(bookingConflictHtml(null, '')).toBe('<span class="muted">（消された）</span>')
  })
})

describe('丸ごと選ぶ時の人数と件数', () => {
  const state = (over: Record<string, unknown> = {}): RoomState =>
    ({ name: '旅', startDate: null, endDate: null, members: [{ id: 'm1', name: 'A' }], bookings: [], ...over }) as RoomState

  it('普通の部屋は、今までどおりの文になる（負の対照）', () => {
    expect(sideCountHtml(state())).toBe('1人・記録0件')
  })

  it('members の length に HTML を入れても tag が出ない', () => {
    const html = sideCountHtml(state({ members: { length: PAYLOAD } }))
    expect(html).not.toContain('<')
    expect(html).toBe('0人・記録0件')
  })

  it('bookings の length に HTML を入れても tag が出ない', () => {
    const html = sideCountHtml(state({ bookings: { length: PAYLOAD } }))
    expect(html).not.toContain('<')
    expect(html).toBe('1人・記録0件')
  })
})
