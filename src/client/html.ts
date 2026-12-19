import type { Booking, RoomState } from './api.ts'

/**
 * innerHTML へ入れる文字列を作る部品。**DOM に触らない**＝そのままテストできる。
 *
 * 🔴 復号した部屋の中身は、同じ部屋の誰でも好きな形にして送れる（サーバーは中身を読めないので
 * 形を確かめられない）。**画面へ入れる値は、数に見える物でも必ずここの関数を通す。**
 */

/** ⚠ `'` は逃がさない＝属性は必ず二重引用符で囲むこと */
export const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export const yen = (n: number) => Math.round(n).toLocaleString('ja-JP')

/**
 * 件数として画面に出す数。**本物の配列の長さだけ**を数える（配列でなければ 0）。
 *
 * 🔴 `x.length` をそのまま HTML に入れてはいけない。JSON では、配列のはずの欄を
 * `{ "length": "<img …>" }` に差し替えられる＝`.length` は数とは限らない。
 */
export const countOf = (list: unknown): number => (Array.isArray(list) ? list.length : 0)

/** 衝突パネルの1件ぶん。null は「消された」側 */
export function bookingConflictHtml(b: Booking | null, payerName: string): string {
  return b
    ? `${esc(b.category)} ${esc(b.description)} ${yen(b.amount)}円<br>
         <span class="muted">${esc(payerName)} が立替 ／ ${countOf(b.participants)}人で割る</span>`
    : '<span class="muted">（消された）</span>'
}

/** 丸ごと選ぶ時に見せる「何人・記録何件」 */
export function sideCountHtml(x: RoomState): string {
  return `${countOf(x.members)}人・記録${countOf(x.bookings)}件`
}
