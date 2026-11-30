// SPDX-License-Identifier: MIT
/**
 * BeatClock — HD4's beat-matching core.
 *
 * Holds the tempo (manual BPM or tap tempo) and a clock-injected beat
 * grid: tick(now) advances the grid and returns the beats that fired
 * since the last tick, each flagged with its position in the bar (a bar =
 * 4 beats; every 4th is a downbeat). Pure and deterministic — the app
 * drives tick() from its frame loop and an audio detector can re-anchor
 * the phase. Mirrors visualize's bpm.js.
 */
export const MIN_BPM = 40
export const MAX_BPM = 300
const TAP_RESET_MS = 2000

export function computeBarSeconds(bpm, divider = 1) {
    return (60 / bpm) * 4 * divider
}

export class BeatClock {
    constructor({ bpm = 120 } = {}) {
        this._bpm = clampBpm(bpm)
        this._running = false
        this._lastBeatMs = 0
        this._barAnchorMs = 0
        this._beatIndex = 0
        this._barBeatOffset = 0
        this._phaseOffset = 0
        this._tapTimes = []
        this._extAnchored = false
        this._extOriginBeats = 0
        this._extLastPosBeats = 0
        this._extLastShiftedBeat = -1
        this._extLastPhase = 0
        this._extBeatIndex = 0
    }

    get bpm() { return this._bpm }
    get beatIntervalMs() { return 60000 / this._bpm }
    get running() { return this._running }
    get beatIndex() { return this._beatIndex }
    get phaseOffset() { return this._phaseOffset }

    setBpm(v) {
        const n = Number(v)
        if (Number.isFinite(n) && n > 0) this._bpm = clampBpm(n)
    }

    start(now) {
        this._running = true
        this._barAnchorMs = now
        this._lastBeatMs = now
        this._beatIndex = 0
        this._barBeatOffset = 0
        if (this._phaseOffset !== 0) this._applyPhase(now)
    }

    stop() { this._running = false }

    /** Advance to `now`; returns the beats that fired since the last tick. */
    tick(now) {
        if (!this._running) return []
        const beats = []
        let guard = 0
        while (now >= this._lastBeatMs + this.beatIntervalMs && guard < 64) {
            this._lastBeatMs += this.beatIntervalMs
            this._beatIndex++
            beats.push(this._beatInfo())
            guard++
        }
        return beats
    }

    /** Re-anchor the beat grid to `now` (e.g. on a detected audio onset or phase reset). */
    resetPhase(now) {
        this._phaseOffset = 0
        this._barAnchorMs = now
        this._lastBeatMs = now
        this._barBeatOffset = (4 - (this._beatIndex % 4)) % 4
    }

    /**
     * Offset the 4-beat bar phase by a normalized fraction in [0, 1] without
     * emitting a catch-up beat burst. Endpoint 1 wraps to the same grid as 0.
     */
    setPhaseOffset(fraction, now) {
        const n = Number(fraction)
        if (!Number.isFinite(n)) return
        this._phaseOffset = Math.max(0, Math.min(1, n))
        if (this._running && Number.isFinite(now)) {
            this._applyPhase(now)
        }
    }

    _applyPhase(now) {
        const wrapped = this._phaseOffset === 1 ? 0 : this._phaseOffset
        const interval = this.beatIntervalMs
        const barMs = interval * 4
        const shiftedMs = (now - this._barAnchorMs) + wrapped * barMs
        const shiftedBeats = shiftedMs / interval
        const wholeBeats = Math.floor(shiftedBeats)
        const fracBeatMs = (shiftedBeats - wholeBeats) * interval
        this._lastBeatMs = now - fracBeatMs
        const desiredBeatInBar = ((wholeBeats % 4) + 4) % 4
        this._barBeatOffset = ((desiredBeatInBar - (this._beatIndex % 4)) % 4 + 4) % 4
    }

    /** Fractional position [0,1] within the current beat. */
    beatPhase(now) {
        if (!this._running) return 0
        return Math.max(0, Math.min(1, (now - this._lastBeatMs) / this.beatIntervalMs))
    }

    /** Record a tap; infers BPM from the rolling inter-tap average. */
    tap(now) {
        if (this._tapTimes.length && now - this._tapTimes[this._tapTimes.length - 1] > TAP_RESET_MS) {
            this._tapTimes = []
        }
        this._tapTimes.push(now)
        if (this._tapTimes.length > 8) this._tapTimes.shift()
        if (this._tapTimes.length >= 2) {
            const intervals = []
            for (let i = 1; i < this._tapTimes.length; i++) {
                intervals.push(this._tapTimes[i] - this._tapTimes[i - 1])
            }
            const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length
            const bpm = 60000 / avg
            if (bpm > MIN_BPM && bpm < MAX_BPM) {
                this._bpm = clampBpm(bpm)
                this._barAnchorMs = now
                this._lastBeatMs = now // align the grid to the tap
                if (this._phaseOffset !== 0) this._applyPhase(now)
            }
        }
        return this._bpm
    }

    _beatInfo() {
        const beatInBar = ((this._beatIndex + this._barBeatOffset) % 4 + 4) % 4
        return { beatIndex: this._beatIndex, beatInBar, isDownbeat: beatInBar === 0, bpm: this._bpm }
    }

    /**
     * Synthesize beat info for an external beat pulse (e.g. rack transport)
     * honoring the active [0, 1] bar phase offset while keeping beatIndex
     * monotonic for AutoMix. Endpoint 1 wraps to 0.
     */
    externalBeatInfo(beatIndex, barOffset = 0) {
        const wrapped = this._phaseOffset === 1 ? 0 : this._phaseOffset
        const phaseBeats = Math.floor(wrapped * 4)
        const beatInBar = ((beatIndex + barOffset + phaseBeats) % 4 + 4) % 4
        return { beatIndex, beatInBar, isDownbeat: beatInBar === 0, bpm: this._bpm }
    }

    /** Current monotonic external-beat counter (used to anchor AutoMix). */
    get externalBeatIndex() { return this._extBeatIndex }

    /** Reset external continuous-position tracking (e.g. when entering rack mode or transport stops). */
    resetExternalTracking({ resetCounter = false } = {}) {
        this._extAnchored = false
        this._extOriginBeats = 0
        this._extLastPosBeats = 0
        this._extLastShiftedBeat = -1
        this._extLastPhase = this._phaseOffset === 1 ? 0 : this._phaseOffset
        if (resetCounter) this._extBeatIndex = 0
    }

    /** Re-anchor the external bar origin to the latest host beat position without mutating host transport. */
    resetExternalPhaseAnchor() {
        this._extOriginBeats = this._extLastPosBeats
        this._extLastPhase = 0
        if (this._extAnchored) this._extLastShiftedBeat = 0
    }

    /**
     * Advance continuous external transport position (in fractional beats),
     * preserving fractional 0..1 bar phase offsets (e.g. 0.125 = +0.5 beat)
     * without emitting catch-up bursts on phase drags and keeping beatIndex
     * strictly monotonic for AutoMix. Returns a beat object on each shifted
     * beat crossing, or null.
     */
    stepExternalPosition(positionBeats) {
        if (!Number.isFinite(positionBeats)) return null
        const transportRewound = this._extAnchored && positionBeats < this._extLastPosBeats - 1e-9
        this._extLastPosBeats = positionBeats
        const wrapped = this._phaseOffset === 1 ? 0 : this._phaseOffset
        if (transportRewound) this._extOriginBeats = 0
        const shifted = (positionBeats - this._extOriginBeats) + wrapped * 4
        const whole = Math.floor(shifted + 1e-9)
        if (!this._extAnchored || transportRewound) {
            this._extAnchored = true
            this._extLastShiftedBeat = whole
            this._extLastPhase = wrapped
            const beatInBar = ((whole % 4) + 4) % 4
            const beat = { beatIndex: this._extBeatIndex, beatInBar, isDownbeat: beatInBar === 0, bpm: this._bpm }
            this._extBeatIndex++
            return beat
        }
        if (wrapped !== this._extLastPhase) {
            this._extLastPhase = wrapped
            this._extLastShiftedBeat = whole
            return null
        }
        if (whole > this._extLastShiftedBeat) {
            this._extLastShiftedBeat = whole
            const beatInBar = ((whole % 4) + 4) % 4
            const beat = { beatIndex: this._extBeatIndex, beatInBar, isDownbeat: beatInBar === 0, bpm: this._bpm }
            this._extBeatIndex++
            return beat
        }
        return null
    }
}

function clampBpm(n) {
    return Math.max(MIN_BPM, Math.min(MAX_BPM, n))
}
