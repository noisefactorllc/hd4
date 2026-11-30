// SPDX-License-Identifier: MIT
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BeatClock } from '../../js/beatClock.js'
import { AutoMix } from '../../js/autoMix.js'

const autoBarSource = readFileSync(new URL('../../js/ui/autoBar.js', import.meta.url), 'utf8')
const appSource = readFileSync(new URL('../../js/app.js', import.meta.url), 'utf8')

test('BeatClock.setPhaseOffset shifts bar phase across 0..1 without catch-up burst and wraps 1 to 0', () => {
    const c = new BeatClock({ bpm: 120 }) // 500ms/beat, 2000ms/bar
    c.start(0)

    // 0.5 bar = +2 beats -> no catch-up burst at t=0, downbeat moves from 2000ms to 1000ms
    c.setPhaseOffset(0.5, 0)
    assert.equal(c.phaseOffset, 0.5)
    assert.deepEqual(c.tick(0), [])
    const b1 = c.tick(500)
    assert.equal(b1.length, 1)
    assert.equal(b1[0].beatInBar, 3)
    assert.equal(b1[0].isDownbeat, false)
    const b2 = c.tick(1000)
    assert.equal(b2.length, 1)
    assert.equal(b2[0].beatInBar, 0)
    assert.equal(b2[0].isDownbeat, true)

    // Fractional beat offset: 0.125 bar = +0.5 beat = +250ms
    const c2 = new BeatClock({ bpm: 120 })
    c2.start(0)
    c2.setPhaseOffset(0.125, 0)
    assert.deepEqual(c2.tick(0), [])
    assert.deepEqual(c2.tick(249), [])
    const first = c2.tick(250)
    assert.equal(first.length, 1)
    assert.equal(first[0].beatInBar, 1)
    const downbeat = c2.tick(1750).at(-1)
    assert.equal(downbeat.beatInBar, 0)
    assert.equal(downbeat.isDownbeat, true)

    // Endpoint 1.0 wraps to the exact same grid as 0.0
    const c3 = new BeatClock({ bpm: 120 })
    c3.start(0)
    c3.setPhaseOffset(1, 0)
    assert.equal(c3.phaseOffset, 1)
    assert.deepEqual(c3.tick(0), [])
    assert.deepEqual(c3.tick(499), [])
    const beats = c3.tick(2000)
    assert.equal(beats.length, 4)
    assert.equal(beats[3].isDownbeat, true)
    assert.equal(beats[3].beatInBar, 0)

    // Scrubbing to 0.5 and back to 0 returns to original grid with zero drift
    const c4 = new BeatClock({ bpm: 120 })
    c4.start(0)
    c4.setPhaseOffset(0.5, 0)
    c4.setPhaseOffset(0, 0)
    assert.deepEqual(c4.tick(0), [])
    assert.equal(c4.tick(2000).at(-1).isDownbeat, true)
})

test('BeatClock.resetPhase zeroes phaseOffset and re-anchors bar to now, preserving AutoMix switching', () => {
    const c = new BeatClock({ bpm: 120 })
    const mix = new AutoMix({ channelCount: 4, barsPerSwitch: 1 })
    c.start(0)
    mix.setEnabled(true)
    mix.reset(c.beatIndex)

    // Scrub forward then back, verifying monotonic beatIndex and shifted downbeat trigger
    c.setPhaseOffset(0.5, 0)
    c.setPhaseOffset(0.25, 0)
    c.setPhaseOffset(0.5, 0)
    let switched = null
    for (let t = 500; t <= 3000; t += 500) {
        for (const beat of c.tick(t)) {
            const target = mix.onBeat(beat, 1)
            if (target) switched = { t, target, beat }
        }
    }
    assert.ok(switched !== null, 'AutoMix must still trigger on shifted downbeats')
    assert.equal(switched.beat.isDownbeat, true)

    // Non-finite inputs are ignored
    c.setPhaseOffset(NaN, 3000)
    assert.equal(c.phaseOffset, 0.5)

    // Reset zeroes phase and re-anchors bar at 3250ms -> downbeat at 5250ms
    c.resetPhase(3250)
    assert.equal(c.phaseOffset, 0)
    assert.deepEqual(c.tick(3250), [])
    assert.deepEqual(c.tick(3749), [])
    const afterReset = c.tick(5250)
    assert.equal(afterReset.length, 4)
    assert.equal(afterReset[3].isDownbeat, true)
})

test('HD4 autoBar and app wire tempo-bar phasechange into BeatClock and externalBeatMode', () => {
    assert.match(autoBarSource, /phasechange/)
    assert.match(autoBarSource, /onPhaseChange/)
    assert.match(appSource, /onPhaseChange/)
    assert.match(appSource, /beatClock\.setPhaseOffset/)
    assert.match(appSource, /beatClock\.externalBeatInfo/)

    const c = new BeatClock({ bpm: 120 })
    // Phase 0: downbeats on external beats 0, 4, 8
    assert.equal(c.externalBeatInfo(0, 0).isDownbeat, true)
    assert.equal(c.externalBeatInfo(2, 0).isDownbeat, false)
    assert.equal(c.externalBeatInfo(4, 0).isDownbeat, true)

    // Phase 0.5 (+2 beats): downbeats shift to external beats 2, 6
    c.setPhaseOffset(0.5, 0)
    assert.equal(c.externalBeatInfo(0, 0).beatInBar, 2)
    assert.equal(c.externalBeatInfo(2, 0).isDownbeat, true)
    assert.equal(c.externalBeatInfo(6, 0).isDownbeat, true)

    // Endpoint 1.0 wraps identically to 0.0
    c.setPhaseOffset(1, 0)
    assert.equal(c.externalBeatInfo(0, 0).isDownbeat, true)
    assert.equal(c.externalBeatInfo(2, 0).isDownbeat, false)

    // Reset offset re-anchors next external beat (e.g. index 2 -> barOffset 2) to downbeat
    c.resetPhase(1000)
    const barOffset = (4 - (2 % 4)) % 4
    assert.equal(c.externalBeatInfo(2, barOffset).isDownbeat, true)
    assert.equal(c.externalBeatInfo(6, barOffset).isDownbeat, true)
})

test('BeatClock.stepExternalPosition preserves non-quarter fractional phase (0.125) on timed host positionBeats without bursts', () => {
    const rackAdapterSource = readFileSync(new URL('../../js/rack-adapter.js', import.meta.url), 'utf8')
    assert.match(rackAdapterSource, /syncToExternalPosition/)

    function collectDownbeatPositions(phase) {
        const c = new BeatClock({ bpm: 120 })
        c.resetExternalTracking({ resetCounter: true })
        c.setPhaseOffset(phase, 0)
        const downbeats = []
        let prevIndex = -1
        for (let step = 0; step <= 32; step++) {
            const pos = step * 0.25 // 0.00, 0.25, 0.50, ..., 8.00 beats
            const beat = c.stepExternalPosition(pos)
            if (beat) {
                assert.equal(beat.beatIndex, prevIndex + 1, 'external beatIndex must stay strictly monotonic')
                prevIndex = beat.beatIndex
                if (beat.isDownbeat) downbeats.push(pos)
            }
        }
        return downbeats
    }

    const p0 = collectDownbeatPositions(0)
    const p125 = collectDownbeatPositions(0.125) // +0.5 beat (250ms at 120 BPM)
    const p50 = collectDownbeatPositions(0.5)    // +2.0 beats
    const p100 = collectDownbeatPositions(1)     // wraps identically to 0

    assert.deepEqual(p0, [0, 4, 8])
    assert.deepEqual(p125, [0, 3.5, 7.5])
    assert.deepEqual(p50, [2, 6])
    assert.deepEqual(p100, p0)

    // Mid-stream drag emits zero catch-up burst and preserves AutoMix switching
    const c = new BeatClock({ bpm: 120 })
    const mix = new AutoMix({ channelCount: 4, barsPerSwitch: 1 })
    c.resetExternalTracking({ resetCounter: true })
    mix.setEnabled(true)
    mix.reset(0)
    assert.ok(c.stepExternalPosition(0))
    c.setPhaseOffset(0.125, 0)
    assert.equal(c.stepExternalPosition(0.25), null, 'mid-stream phase drag must not emit a catch-up beat')
    let switchedAt = null
    for (let step = 2; step <= 32; step++) {
        const pos = step * 0.25
        const beat = c.stepExternalPosition(pos)
        if (beat) {
            const target = mix.onBeat(beat, 1)
            if (target && switchedAt === null) switchedAt = pos
        }
    }
    assert.equal(switchedAt, 3.5, 'AutoMix switches on the fractional shifted downbeat at 3.5 beats')
})

test('BeatClock.stepExternalPosition re-anchors immediately on host Start while already playing without stalling', () => {
    const c = new BeatClock({ bpm: 120 })
    c.resetExternalTracking({ resetCounter: true })

    // Advance host transport through positions 0..5 -> beat indices 0..5
    const before = []
    for (let pos = 0; pos <= 5; pos++) {
        const beat = c.stepExternalPosition(pos)
        if (beat) before.push(beat.beatIndex)
    }
    assert.deepEqual(before, [0, 1, 2, 3, 4, 5])

    // Host Transport.start() resets positionBeats() back to 0 while still playing:
    // restarted positions 0..5 must emit monotonic beat indices 6..11 immediately (no dead air).
    const after = []
    for (let pos = 0; pos <= 5; pos++) {
        const beat = c.stepExternalPosition(pos)
        if (beat) after.push({ pos, beatIndex: beat.beatIndex, beatInBar: beat.beatInBar, isDownbeat: beat.isDownbeat })
    }
    assert.deepEqual(after.map((b) => b.pos), [0, 1, 2, 3, 4, 5])
    assert.deepEqual(after.map((b) => b.beatIndex), [6, 7, 8, 9, 10, 11])
    assert.equal(after[0].isDownbeat, true)
    assert.equal(after[4].isDownbeat, true)

    // Same restart with fractional phase 0.125 active: downbeat shifts to 3.5 beats after restart
    c.setPhaseOffset(0.125, 0)
    const restartedDownbeats = []
    let prevIdx = 11
    for (let step = 0; step <= 20; step++) {
        const pos = step * 0.25
        const beat = c.stepExternalPosition(pos)
        if (beat) {
            assert.equal(beat.beatIndex, prevIdx + 1)
            prevIdx = beat.beatIndex
            if (beat.isDownbeat) restartedDownbeats.push(pos)
        }
    }
    assert.deepEqual(restartedDownbeats, [0, 3.5])
})
