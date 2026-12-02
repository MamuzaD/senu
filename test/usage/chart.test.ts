import { describe, expect, test } from "bun:test"

import { RGBA } from "@opentui/core"

import type { Canvas } from "~/ui/canvas.tsx"
import { axisLine, barLayout, multiStackedBars, stackedBars } from "~/usage/chart.ts"

const low = RGBA.fromHex("#0000ff")
const high = RGBA.fromHex("#ff8000")
const columnTopDown = (c: Canvas, x: number) => c.cells.map((row) => row[x] ?? null)

describe("stackedBars", () => {
  test("the tallest total fills every row", () => {
    const col = columnTopDown(stackedBars([{ lower: 2, upper: 0 }], 1, 2, low, high), 0)
    expect(col.map((cell) => cell?.ch)).toEqual(["█", "█"])
    expect(col.every((cell) => cell?.fg.equals(low))).toBe(true)
  })

  test("the cell where the lower series ends shows both colours", () => {
    const [top, bottom] = columnTopDown(stackedBars([{ lower: 1, upper: 3 }], 1, 2, low, high), 0)
    expect(bottom?.ch).toBe("▄")
    expect(bottom?.fg.equals(low)).toBe(true)
    expect(bottom?.bg?.equals(high)).toBe(true)
    expect(top?.ch).toBe("█")
    expect(top?.fg.equals(high)).toBe(true)
  })

  test("a tiny value still gets an eighth", () => {
    const c = stackedBars(
      [
        { lower: 100, upper: 0 },
        { lower: 0.01, upper: 0 },
      ],
      2,
      1,
      low,
      high,
    )
    expect(columnTopDown(c, 1)[0]?.ch).toBe("▁")
  })

  test("a partial top without an upper series leaves its background clear", () => {
    const c = stackedBars(
      [
        { lower: 2, upper: 0 },
        { lower: 1, upper: 0 },
      ],
      2,
      1,
      low,
      high,
    )
    expect(columnTopDown(c, 1)[0]?.ch).toBe("▄")
    expect(columnTopDown(c, 1)[0]?.bg).toBeNull()
  })

  test("nothing to draw leaves the canvas empty", () => {
    const c = stackedBars([{ lower: 0, upper: 0 }], 4, 2, low, high)
    expect(c.cells.flat().every((cell) => cell === null)).toBe(true)
  })
})

describe("multiStackedBars", () => {
  test("adjacent same-colour segments draw as one solid bar", () => {
    const col = columnTopDown(
      multiStackedBars(
        [
          { values: [1], fg: high },
          { values: [3], fg: high },
        ],
        1,
        2,
      ),
      0,
    )
    expect(col.map((c) => c?.ch)).toEqual(["█", "█"])
    expect(col.every((c) => c?.fg.equals(high) && c.bg == null)).toBe(true)
  })

  test("a partial top cell spanning multiple segments leaves background transparent", () => {
    // 2 slots: slot 0 is max (16), slot 1 has low=2 + high=2 (total 4 -> 4/16 = 4 eighths = ▄)
    const c = multiStackedBars(
      [
        { values: [16, 2], fg: low },
        { values: [0, 2], fg: high },
      ],
      2,
      2,
    )
    const [top, bottom] = columnTopDown(c, 1)
    expect(top).toBeNull()
    expect(bottom?.ch).toBe("▄")
    expect(bottom?.fg.equals(high)).toBe(true)
    expect(bottom?.bg).toBeNull()
  })

  test("three segments sharing a full cell hand off from first to top colour", () => {
    const midColor = RGBA.fromHex("#00d787")
    const c = multiStackedBars(
      [
        { values: [2], fg: low },
        { values: [2], fg: midColor },
        { values: [4], fg: high },
      ],
      1,
      1,
    )
    const [cell] = columnTopDown(c, 0)
    expect(cell?.ch).toBe("▂")
    expect(cell?.fg.equals(low)).toBe(true)
    expect(cell?.bg?.equals(high)).toBe(true)
  })
})

test("barLayout spreads bars from edge to edge", () => {
  const ends = (count: number, width: number) => {
    const { width: bar, start } = barLayout(count, width)
    return { bar, first: start(0), lastEnd: start(count - 1) + bar }
  }
  expect(ends(30, 93)).toEqual({ bar: 2, first: 0, lastEnd: 93 })
  expect(ends(24, 93)).toEqual({ bar: 2, first: 0, lastEnd: 93 })
  expect(ends(7, 93)).toEqual({ bar: 8, first: 0, lastEnd: 93 })
  const { width: bar, start } = barLayout(30, 93)
  for (let i = 1; i < 30; i++) expect(start(i) - start(i - 1)).toBeGreaterThan(bar)
  expect(barLayout(0, 93).width).toBe(0)
})

describe("axisLine", () => {
  test("centres each label under its bar", () => {
    expect(axisLine(["a", "b", "c"], 14)).toBe("  a    b    c ")
  })

  test("shifts labels at the edges inward", () => {
    expect(axisLine(["Wed 30", null, "Thu 31"], 16)).toBe("Wed 30    Thu 31")
  })

  test("gives up when labels would touch", () => {
    expect(axisLine(["Sep 1", "Sep 2", "Sep 3"], 12)).toBeNull()
  })
})
