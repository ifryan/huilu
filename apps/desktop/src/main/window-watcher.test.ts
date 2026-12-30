import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WindowWatcher } from './window-watcher'

describe('WindowWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('requires two consecutive misses, then reports loss and recovery only once', async () => {
    let ids: string[] = []
    const read = vi.fn(async () => ids)
    const changed = vi.fn()
    const watcher = new WindowWatcher(read, changed)
    watcher.start('A')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    ids = ['A']
    await vi.advanceTimersByTimeAsync(5_000)
    ids = ['B']
    await vi.advanceTimersByTimeAsync(5_000)
    expect(changed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(changed.mock.calls).toEqual([[true]])
    ids.push('A')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(changed.mock.calls).toEqual([[true], [false]])
    watcher.stop()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(7)
  })

  it('does not count an enumeration error as evidence of window loss or recovery', async () => {
    const read = vi.fn<() => Promise<string[]>>().mockResolvedValue([])
    const changed = vi.fn()
    const watcher = new WindowWatcher(read, changed)
    watcher.start('A')
    await vi.advanceTimersByTimeAsync(5_000)
    read.mockRejectedValueOnce(new Error('enumeration failed'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(changed).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5_000)
    read.mockRejectedValueOnce(new Error('enumeration failed'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(changed.mock.calls).toEqual([[true]])
    watcher.stop()
  })

  it('discards a pending enumeration after changing the watched window', async () => {
    let resolve!: (ids: string[]) => void
    const pending = new Promise<string[]>((done) => {
      resolve = done
    })
    const read = vi.fn<() => Promise<string[]>>().mockResolvedValue(['B'])
    const changed = vi.fn()
    const watcher = new WindowWatcher(read, changed)
    watcher.start('A')
    await vi.advanceTimersByTimeAsync(5_000)
    read.mockReturnValueOnce(pending)
    await vi.advanceTimersByTimeAsync(5_000)
    watcher.start('B')
    resolve([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(changed).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledTimes(4)
    watcher.stop()
  })
})
