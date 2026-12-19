import { describe, it, expect } from 'vitest'
import { roomToCsv } from '../src/client/csv'
import type { RoomState } from '../src/client/api'

const uuid = () => crypto.randomUUID()

function room(): RoomState {
  const [taro, hanako] = [
    { id: uuid(), name: 'たろう' },
    { id: uuid(), name: 'はなこ' },
  ]
  return {
    name: '沖縄旅行',
    startDate: '2026-10-01',
    endDate: '2026-10-03',
    members: [taro, hanako],
    bookings: [
      {
        id: uuid(),
        category: '食費',
        description: '夕食',
        payer: taro.id,
        amount: 1000,
        participants: [taro.id, hanako.id],
        paid: { [hanako.id]: true },
      },
    ],
  }
}

describe('roomToCsv', () => {
  it('ヘッダー・旅行名・メンバー名・記録が1つのCSVに入る', () => {
    const csv = roomToCsv(room())
    expect(csv).toContain('沖縄旅行')
    expect(csv).toContain('たろう')
    expect(csv).toContain('はなこ')
    expect(csv).toContain('食費')
    expect(csv).toContain('夕食')
    expect(csv).toContain('1000')
  })

  it('名前ではなくIDを保存していても、CSVには名前が出る（IDが漏れない）', () => {
    const s = room()
    const csv = roomToCsv(s)
    for (const m of s.members) {
      expect(csv).not.toContain(m.id)
    }
  })

  it('カンマ・改行・ダブルクォートを含む名前は正しくエスケープされる', () => {
    const s = room()
    s.name = '沖縄, 3泊"4日"\n旅行'
    const csv = roomToCsv(s)
    // ダブルクォートで囲まれ、中のダブルクォートは2重化される
    expect(csv).toContain('"沖縄, 3泊""4日""\n旅行"')
  })

  /**
   * 🔴 表計算ソフトは、先頭が `=` `+` `-` `@`（と tab・CR）の欄を**数式として読む**
   * （引用符で囲んであっても読む）。名前や内容は同じ部屋の誰でも書けるので、
   * 書き出した人の手元で他人の入れた数式が動く。頭に `'` を足して文字として読ませる。
   */
  it('数式に見える内容は、頭に \' を足して出す', () => {
    const s = room()
    s.bookings[0].description = '=1+1'
    const row = roomToCsv(s).split('\r\n').find((l) => l.startsWith('食費'))!
    expect(row.split(',')[1]).toBe("'=1+1")
  })

  it('+ - @ tab CR で始まる文字の欄も同じ', () => {
    for (const head of ['+', '-', '@', '\t', '\r']) {
      const s = room()
      s.name = `${head}SUM(A1)`
      s.bookings[0].category = `${head}1`
      s.bookings[0].description = `${head}x`
      s.members[0].name = `${head}たろう`
      const lines = roomToCsv(s).split('\r\n')
      // 欄の先頭（行の頭・カンマの直後・引用符の直後）に、数式の先頭文字がそのまま来ない
      for (const l of lines) {
        expect(l, JSON.stringify(head)).not.toMatch(/(^|,)"?[=+\-@\t\r]/)
      }
      expect(lines.some((l) => l.includes(`'${head}SUM(A1)`))).toBe(true)
    }
  })

  it('引用符で囲む欄も、囲む前に \' を足す', () => {
    const s = room()
    s.bookings[0].description = '=HYPERLINK("https://example.invalid/","領収書")'
    expect(roomToCsv(s)).toContain(`"'=HYPERLINK(""https://example.invalid/"",""領収書"")"`)
  })

  it('期間の欄も、文字で数式が入っていれば \' を足す（日付は端末が作るが、相手の版は好きな文字にできる）', () => {
    const s = room()
    s.startDate = '=1+1'
    const row = roomToCsv(s).split('\r\n').find((l) => l.startsWith('期間'))!
    expect(row.split(',')[1].startsWith("'=1+1")).toBe(true)
  })

  it('負の金額は数のまま出る（\' を足さない）', () => {
    const s = room()
    s.bookings[0].amount = -500
    const row = roomToCsv(s).split('\r\n').find((l) => l.startsWith('食費'))!
    expect(row.split(',')[2]).toBe('-500')
  })

  it('金額の欄に文字が入っていたら、数式として読ませない', () => {
    const s = room()
    ;(s.bookings[0] as { amount: unknown }).amount = '=1+1'
    const row = roomToCsv(s).split('\r\n').find((l) => l.startsWith('食費'))!
    expect(row.split(',')[2]).toBe("'=1+1")
  })

  it('普通の文字・日付・金額は変わらない（負の対照）', () => {
    const lines = roomToCsv(room()).split('\r\n')
    expect(lines[0]).toBe('旅行の名前,沖縄旅行')
    expect(lines[1]).toBe('期間,2026-10-01 〜 2026-10-03')
    expect(lines[2]).toBe('メンバー,たろう・はなこ')
    expect(lines[5]).toBe('食費,夕食,1000,たろう,たろう・はなこ,精算済')
    expect(roomToCsv(room())).not.toContain("'")
  })

  it('途中に = や - がある文字は変わらない', () => {
    const s = room()
    s.bookings[0].description = '1+1=2 の店-本店'
    expect(roomToCsv(s)).toContain(',1+1=2 の店-本店,')
  })

  it('支払い済みの有無が読める形で出る', () => {
    const s = room()
    const csv = roomToCsv(s)
    const lines = csv.split('\r\n')
    const row = lines.find((l) => l.includes('夕食'))!
    expect(row).toContain('済')
  })

  it('記録が0件でも壊れない（ヘッダーだけになる）', () => {
    const s = room()
    s.bookings = []
    const csv = roomToCsv(s)
    expect(csv).toContain('沖縄旅行')
    expect(() => roomToCsv(s)).not.toThrow()
  })

  it('精算結果（誰が誰にいくら払うか）も含まれる', () => {
    const csv = roomToCsv(room())
    // たろうが1000円立て替え、はなこは払い済み＝送金は無い
    expect(csv).toContain('精算')
  })

  it('未精算の送金があれば金額と宛先が出る', () => {
    const s = room()
    // 支払い済みを外す＝はなこがたろうへ500円払う必要がある
    s.bookings[0].paid = {}
    const csv = roomToCsv(s)
    expect(csv).toContain('はなこ')
    expect(csv).toContain('たろう')
    expect(csv).toContain('500')
  })
})
