// SPDX-License-Identifier: MIT
/**
 * HD4 — application boot.
 *
 * Owns the central `state`, instantiates the subsystems, and wires their
 * callbacks together. Each subsystem lives in its own module and is
 * testable on its own (pure logic in Node, browser/GPU pieces in
 * Playwright).
 *
 * Wires the full v1 mixer: four channels + multiview, the program-bus
 * switcher and 2D program compositor (CUT / MIX / WIPE), the output stage
 * (QUAD / FREEZE / FADE / VFX), the WebAudio mixer, 8-slot memory, and
 * keyboard shortcuts.
 */

// Importing handfish registers the web components used by the UI
// (select-dropdown, slider-value, tempo-bar) and provides the About dialog +
// tooltip initializer for the industrial top bar. initEscapeHandler wires the
// global Escape handler for the handfish escape stack the overlay panels
// register with (once at boot; double-registration corrupts close ordering).
import { AboutDialog, initializeTooltips, initEscapeHandler } from 'handfish'
// A namespace import: a handfish without the connect-agent dialog still loads
// the app, and the pickers then offer no "Connect agent…".
import * as handfish from 'handfish'
import { logoSvg } from './ui/logo.js'
import { Channel } from './channel.js'
import { ChannelRenderer } from './channelRenderer.js'
import { makeChannelDriverFactory } from './sources/driverFactory.js'
import { createSource } from './sources/sourceModel.js'
import { presetByDsl, presetByName } from './sources/presets.js'
import { listCameras } from './sources/cameras.js'
import { listAudioInputs } from './audioDevices.js'
import { buildMultiview } from './ui/multiview.js'
import { Switcher } from './switcher.js'
import { PreviewBus } from './previewBus.js'
import { ProgramCompositor } from './programCompositor.js'
import { OutputState } from './outputState.js'
import { CompositorState } from './compositorState.js'
import { AudioMixer } from './audio/mixer.js'
import { MemoryStore, captureSnapshot, applySnapshot, slotStillIds } from './memory.js'
import { StillStore } from './still.js'
import { getStill, memoryStillsMigrated, migrateMemoryStills, storeEmbeddedStills } from './stillStorage.js'
import { Recorder } from './recorder.js'
import { pruneInterruptedTakes, recoverableTakes, readTake, removeTake } from './recordingStorage.js'
import { Settings, parseResolution } from './settings.js'
import { applyTheme } from './theme.js'
import { attachKeyboard } from './keyboard.js'
import { CUSTOM_PROGRAM_NAME, attachProgramPaste, createProgramPaste } from './programPaste.js'
import { BeatClock } from './beatClock.js'
import { AutoMix } from './autoMix.js'
import { pickLoudest } from './audio/autoAudio.js'
import { BeatDetector } from './beatDetect.js'
import { buildProgramView } from './ui/programView.js'
import { buildPreviewView } from './ui/previewView.js'
import { buildTransitionBar } from './ui/transitionBar.js'
import { buildOutputBar } from './ui/outputBar.js'
import { buildCompositionBar } from './ui/compositionBar.js'
import { buildMixerPanel } from './ui/mixerPanel.js'
import { buildMemoryBar } from './ui/memoryBar.js'
import { buildAutoBar } from './ui/autoBar.js'
import { buildSettingsDrawer } from './ui/settingsDrawer.js'
import { buildStripEditor } from './ui/stripEditor.js'
import { UserButtons } from './userButtons.js'
import { buildUserBar } from './ui/userBar.js'
import { MidiMap, parseMidiMessage } from './midi.js'
import { buildMidiPanel } from './ui/midiPanel.js'
import { buildMainBusEditor } from './ui/mainBusEditor.js'
import { buildSyncOutputPanel } from './ui/syncOutputPanel.js'
import { SinkManager, compile } from './noisemaker/bundle.js'
import { ProgramOutput } from './programOutput.js'
import { ProgramExportQueue } from './programExportQueue.js'
import { ViewportWindow } from './viewportWindow.js'
import { SyncOutputController, createSyncOutputConnectionProvider, deriveSyncOutputView } from './syncOutput.js'
import { createSyncOutputDialog } from './syncOutputDialog.js'
import { createHD4OnlineCollaboration } from './onlineCollaboration.js'
import { stripMediaUrls } from './programImages.js'
import { bootstrapAgent, createSeanceAgentRelay, markAgentReady } from './agent/index.js'

const VERSION = '0.1.0'
const CHANNEL_COUNT = 4
const CHANNEL_W = 960
const CHANNEL_H = 540
const PROGRAM_W = 1280
const PROGRAM_H = 720
const FOLLOW_AUDIO_SENSE = 0.02 // RMS threshold for VIDEO FOLLOWS AUDIO
const FOLLOW_AUDIO_HOLD_MS = 1500 // min dwell before following again

const state = {
    version: VERSION,
    ready: false,
    channels: [],
    renderers: [],
    switcher: null,
    compositor: null,
}

let _rafId = null

/**
 * Standalone boot — auto-invoked at module load. Mounts into the page's #app
 * with the lazy own-context audio mixer routed to the speakers, exactly as
 * before. This is a thin wrapper so the standalone path is unchanged.
 */
async function boot() {
    return bootInto()
}

/**
 * bootInto(options) — the full HD4 assembly, parameterized so it can run both
 * standalone (no options) and as a rack module (container + injected audio).
 *
 *   container     mount root (default: the page's #app). All structural
 *                 #hd4-* lookups are scoped to it, so the rack adapter can
 *                 build the same scaffold inside a slot.
 *   audioContext  shared AudioContext to adopt (default: the mixer's own lazy
 *                 singleton — standalone is byte-for-byte unchanged).
 *   destination   AudioNode the main/monitor bus feeds into (default:
 *                 ctx.destination → the speakers).
 *
 * Returns the same surface published on window.__hd4 plus a `stop()` to halt
 * the RAF loop and a `programCanvas` handle (the on-air canvas), so the rack
 * adapter can expose the program video without reaching into internals.
 */
// initEscapeHandler attaches a document-level keydown listener and does not
// guard against double registration — a second call makes one Escape press
// close two stacked items (the handfish convention is exactly one close per
// press). bootInto() runs per mounted rack module, so initialize it exactly
// once per document.
let escapeHandlerReady = false
const initEscapeHandlerOnce = () => {
    if (escapeHandlerReady) return
    initEscapeHandler()
    escapeHandlerReady = true
}

async function bootInto({ container = null, audioContext = null, destination = null } = {}) {
    const app = container || document.getElementById('app')
    if (app) app.dataset.booted = 'true'
    const byId = (id) => app.querySelector('#' + id)

    // --- Audio mixer (WebAudio). Standalone: own context, lazy on first
    //     source, routed to the speakers. Rack: the injected shared context +
    //     per-module destination (the single optional-arg integration seam). ---
    const audio = new AudioMixer({ channelCount: CHANNEL_COUNT, audioContext, destination })
    state.audio = audio

    // --- Channels: each a persistent renderer with a pluggable source ---
    for (let i = 0; i < CHANNEL_COUNT; i++) {
        const canvas = document.createElement('canvas')
        const renderer = new ChannelRenderer(canvas, { width: CHANNEL_W, height: CHANNEL_H })
        const audioBinding = {
            connectStream: (s) => audio.connectStream(i, s),
            connectElement: (el) => audio.connectElement(i, el),
            disconnect: () => audio.disconnectChannel(i),
        }
        const channel = new Channel({
            id: i + 1,
            canvas,
            driverFactory: makeChannelDriverFactory(renderer, audioBinding, { loadStill: getStill }),
        })
        state.channels.push(channel)
        state.renderers.push(renderer)
    }

    // Per-channel default fit: the test card (ch2) shows the whole card
    // (scale); the camera and clips fill the frame (crop). Media-only —
    // shader sources fill natively and ignore it.
    const DEFAULT_FITS = ['cover', 'contain', 'cover', 'cover']
    state.renderers.forEach((r, i) => r.setFitMode(DEFAULT_FITS[i]))

    // --- Switcher (program-bus state machine) + output stage ---
    const switcher = new Switcher({ channelCount: CHANNEL_COUNT, live: 1, type: 'mix', time: 1.0 })
    state.switcher = switcher
    const output = new OutputState({ fadeTime: 0.5 })
    state.output = output
    const compositorState = new CompositorState({ channelCount: CHANNEL_COUNT })
    state.compositorState = compositorState
    const stillStore = new StillStore()
    state.still = stillStore
    const recorder = new Recorder({ onError: (error) => {
        outputBar.setRecordingError(`Recording stopped: ${error.message}. Keep the downloaded take.`)
        void finishRecording(false)
    } })
    state.recorder = recorder

    // --- Top bar: HD4 logotype + master output controls. The industrial
    //     `.hf-topbar` chrome makes the right-aligned cluster (settings + info,
    //     added below) sit upper-right; the MEMORY + MIDI app controls slot in
    //     between the output group and the cluster. ---
    const topbar = byId('hd4-topbar')
    topbar.classList.add('hf-topbar')
    const outputBar = buildOutputBar(topbar, {
        onFreeze: () => { output.toggleFreeze(); showParam('FREEZE', output.freeze ? 'ON' : 'OFF') },
        onFade: () => { output.toggleFade(now()); showParam('FADE', output.faded ? 'ON' : 'OFF') },
        onVfx: (name) => { output.setVfx(name); showParam('VFX', String(name).toUpperCase()) },
        onStill: () => captureStill(),
        onRecord: () => toggleRecording(),
        onViewport: () => openViewport(),
    })

    // --- Status readout: the shared handfish <led-matrix> micro-OLED. Mounted
    //     in the top bar between the output group and MEMORY, it shows the
    //     last-touched control's { label, value } and otherwise idles on
    //     HD4 / READY. activeControl latches the live readout; refreshOled()
    //     restores it (or the idle default) when nothing is being touched. ---
    const refs = {}
    const led = document.createElement('led-matrix')
    led.className = 'hd4-led'
    topbar.append(led)
    refs.led = led
    let activeControl = null // { label, value } of the last-touched control, or null
    function showParam(label, value) {
        activeControl = { label, value }
        refs.led.show(activeControl)
    }
    function refreshOled() {
        if (activeControl) return refs.led.show(activeControl)
        refs.led.show({ label: 'HD4', value: 'READY' })
    }
    refreshOled()

    // --- Program view + preview bus + compositor ---
    const previewBus = new PreviewBus({ channelCount: CHANNEL_COUNT, preview: 2 })
    state.previewBus = previewBus
    const programEl = byId('hd4-program')
    const programView = buildProgramView(programEl, {
        onTake: (i) => switcher.take(i, now()),
    })
    const takeToProgram = (mode) => {
        const target = previewBus.take(switcher.live) // flip-flops preview to the outgoing program
        if (mode === 'cut') switcher.cut(target)
        else switcher.take(target, now())
        previewView.setPreview(previewBus.preview)
    }
    const previewView = buildPreviewView(programEl, {
        channelCount: CHANNEL_COUNT,
        onSelect: (i) => { previewBus.set(i); previewView.setPreview(i) },
        onTake: () => takeToProgram('cut'),
        onAuto: () => takeToProgram('auto'),
    })
    previewView.setPreview(previewBus.preview)
    const compositor = new ProgramCompositor(programView.canvas, { width: PROGRAM_W, height: PROGRAM_H })
    compositor.setChannels(state.channels)
    state.compositor = compositor

    // --- Program output: each finished program frame fans out from here to
    //     the external outputs (viewport window, Noisedeck Sync). RGBA Sync
    //     frames are read back asynchronously on the GPU; see
    //     programExportQueue.js. ---
    // A failing sink is isolated from the program; report it at most once a second.
    let lastSinkWarning = -Infinity
    const warnSinkError = (e) => {
        const t = now()
        if (t - lastSinkWarning < 1000) return
        lastSinkWarning = t
        console.warn('[hd4] program output sink', e?.message || e)
    }
    const programOutput = new ProgramOutput({
        canvas: programView.canvas,
        sinkManager: new SinkManager({ onError: warnSinkError }),
        createExportQueue: ({ canvas, slots }) => new ProgramExportQueue({ canvas, slots }),
    })
    state.programOutput = programOutput

    // Secondary display: the program mirrored in a popup (drag it to the
    // projector, press F for full screen), like Noisedeck's viewport window.
    const viewportWindow = new ViewportWindow({
        output: programOutput,
        onChange: (open) => outputBar.setViewport(open),
    })
    outputBar.setViewport(false)
    // Open, or focus the open window. As in Noisedeck, the button never closes
    // a live secondary display: closing the window detaches it.
    function openViewport() {
        const opened = Boolean(viewportWindow.open())
        showParam('VIEWPORT', opened ? 'ON' : 'BLOCKED')
        return opened
    }

    // Noisedeck Sync: publish the program through the local Sync companion.
    // Construction stays passive: discovery and pairing happen only after the
    // operator opens the dialog and acts.
    const syncPanel = buildSyncOutputPanel(app)
    const syncOutputController = new SyncOutputController({
        renderer: programOutput,
        getCanvas: () => programOutput.canvas,
        getDescriptor: () => programOutput.descriptor,
        connectionProvider: createSyncOutputConnectionProvider({
            transport: window.__HD4_SYNC_TRANSPORT__,
        }),
    })
    const syncOutputDialog = createSyncOutputDialog({ controller: syncOutputController })
    const unsubscribeSyncLed = syncOutputController.subscribe((s) => outputBar.setSyncLive(deriveSyncOutputView(s).live))
    const disposeOutputs = () => {
        unsubscribeSyncLed()
        syncOutputDialog.destroy()
        syncOutputController.dispose()
        syncPanel.remove()
        viewportWindow.close()
        programOutput.close()
    }
    const onPageHide = (event) => {
        // Best effort only: the committed checkpoints already exist before
        // navigation. The browser may not run the final data event here.
        if (recorder.recording) void recorder.stop().then(() => outputBar.setRecording(false))
        if (event.persisted) return
        window.removeEventListener('pagehide', onPageHide)
        disposeOutputs()
    }
    window.addEventListener('pagehide', onPageHide)

    // --- Composition bar (PinP / SPLIT / QUAD / KEY) ---
    const compositionBar = buildCompositionBar(byId('hd4-compositor'), {
        channelCount: CHANNEL_COUNT,
        onComposition: (mode) => { compositorState.toggleComposition(mode); syncComposition() },
        onToggleKey: () => { compositorState.toggleKey(); syncComposition() },
        onPinp: (p) => compositorState.setPinp(p),
        onSplit: (p) => compositorState.setSplit(p),
        onKey: (p) => { compositorState.setKey(p); if ('type' in p) syncComposition() },
    })
    const syncComposition = () => compositionBar.setState(compositorState.snapshot())
    syncComposition()

    // --- Transition bar ---
    const transitionBar = buildTransitionBar(byId('hd4-transition'), {
        initialType: switcher.type,
        initialTime: switcher.time,
        initialCurve: 'dipped',
        onType: (t) => { switcher.setType(t); showParam('XFADE', String(t).toUpperCase()) },
        onTime: (s) => { switcher.setTime(s); showParam('TIME', `${s.toFixed(1)}s`) },
        onCurve: (c) => { compositor.setCurve(c); showParam('CURVE', String(c).toUpperCase()) },
        onBlend: (b) => { compositor.setBlend(b); showParam('BLEND', String(b).toUpperCase()) },
    })

    // --- Auto-mixing + beat matching ---
    const beatClock = new BeatClock({ bpm: 120 })
    const autoMix = new AutoMix({ channelCount: CHANNEL_COUNT })
    const beatDetect = new BeatDetector()
    let matchAudio = false
    let lastFollowSwitch = 0
    state.beatClock = beatClock
    state.autoMix = autoMix

    // External-beat sync (rack only). When on, the internal BeatClock no longer
    // drives the auto-switch from the RAF loop; instead the rack adapter calls
    // syncToExternalBeat() once per shared transport beat, so HD4's AUTO follows
    // the rack's tempo and downbeats. Standalone leaves this off and keeps its
    // own free-running BeatClock — purely additive.
    let externalBeatMode = false
    let externalBeatIndex = 0
    let externalBeatOffset = 0
    // Run the exact auto-switch step the RAF loop runs on an internal beat, so
    // the external path and the standalone path share one code path.
    const applyAutoBeat = (beat, t) => {
        if (!autoMix.enabled) return
        const target = autoMix.onBeat(beat, switcher.live)
        if (target) switcher.take(target, t)
    }
    const autoBar = buildAutoBar(byId('hd4-transition'), {
        initialBpm: beatClock.bpm,
        initialBars: autoMix.barsPerSwitch,
        initialMode: autoMix.mode,
        onToggle: () => {
            const on = autoMix.toggle()
            if (on) autoMix.reset(beatClock.beatIndex)
            autoBar.setEnabled(on)
        },
        // TAP + manual BPM edits surface through the tempo-bar's `change`
        // event: re-tempo the switching clock and re-anchor its phase so the
        // beat grid that drives AUTO follows the tempo-bar.
        onTempoChange: (bpm) => {
            const t = now()
            const activePhase = beatClock.phaseOffset
            beatClock.setBpm(bpm)
            beatClock.resetPhase(t)
            if (activePhase !== 0) beatClock.setPhaseOffset(activePhase, t)
            showParam('TEMPO', `${Math.round(bpm)} BPM`)
        },
        onPhaseChange: (phase, meta) => {
            const t = now()
            if (meta?.reset) {
                beatClock.resetPhase(t)
                beatClock.resetExternalPhaseAnchor()
                externalBeatOffset = (4 - (externalBeatIndex % 4)) % 4
            } else {
                beatClock.setPhaseOffset(phase, t)
            }
        },
        onMode: (m) => { autoMix.setMode(m); showParam('MODE', String(m).toUpperCase()) },
        onBars: (n) => { autoMix.setBarsPerSwitch(n); showParam('BARS', String(n)) },
        onMatchAudio: () => {
            matchAudio = !matchAudio
            if (matchAudio) beatDetect.reset()
            autoBar.setMatchAudio(matchAudio)
        },
    })
    beatClock.start(now())
    autoBar.startTempo() // run the tempo-bar's beat animation alongside the clock

    // --- Settings (persisted global config) ---
    const settings = new Settings(window.localStorage)
    state.settings = settings
    const applyResolution = (str) => {
        const { width, height } = parseResolution(str)
        if (width && height) compositor.resize(width, height)
    }
    const settingsDrawer = buildSettingsDrawer(app, settings, {
        onResolution: (v) => { settings.set('resolution', v); applyResolution(v) },
        onFadeTime: (v) => { settings.set('outputFadeTime', v); output.setFadeTime(v) },
        onBeatSensitivity: (v) => { settings.set('beatSensitivity', v); beatDetect.setSensitivity(v) },
        onTheme: (v) => { settings.set('theme', v); applyTheme(v) },
        onRecoverUnsavedWork: () => recoverUnsavedWork(),
    })
    // Normalized top-bar cluster (upper-right): settings gear + info. The gear
    // is the drawer's own toggle (keeps its .hd4-settings-gear class + wiring);
    // info opens the handfish AboutDialog. The cluster is appended to the top
    // bar last (after MEMORY + MIDI) so it aligns right via margin-left:auto.
    const about = new AboutDialog({
        name: 'HD4',
        logo: logoSvg(),
        version: VERSION,
        tagline: 'video mixer',
        repo: 'noisefactorllc/hd4',
    })
    // HD4 renders on the Noisemaker engine (the /1 channel its bundle loads) —
    // surface that build in the About box.
    about.setNoisemakerFromUrl('https://shaders.noisedeck.app/1/deployment-meta.json')
    wireAboutBuild(about) // HD4's own deployed build hash/date, when present
    const infoBtn = document.createElement('button')
    infoBtn.type = 'button'
    infoBtn.className = 'hf-icon-btn tooltip'
    infoBtn.dataset.title = 'About HD4'
    infoBtn.setAttribute('aria-label', 'About HD4')
    const infoIcon = document.createElement('span')
    infoIcon.className = 'hf-icon'
    infoIcon.textContent = 'info'
    infoBtn.appendChild(infoIcon)
    infoBtn.addEventListener('click', () => about.show())
    const topbarCluster = document.createElement('div')
    topbarCluster.className = 'hf-topbar-cluster'
    topbarCluster.append(settingsDrawer.toggleButton, infoBtn)

    // Apply persisted settings on boot.
    applyResolution(settings.get('resolution'))
    output.setFadeTime(settings.get('outputFadeTime'))
    beatDetect.setSensitivity(settings.get('beatSensitivity'))
    applyTheme(settings.get('theme'))

    // --- Multiview (source monitors) ---
    // Online collaboration (Seance) opens from "Go online…" at the end of the
    // pickers' Program group, beside Paste program, and "Connect agent…" right
    // under it opens the shared connect-agent dialog. Only the standalone page
    // has the dialogs (index.html), so the rack never offers them.
    const seanceDialog = container ? null : document.getElementById('seance-dialog')
    const agentDialog = seanceDialog && customElements.get('agent-connect-dialog') && handfish.agentConnectPrompt
        ? document.getElementById('agent-connect-dialog') : null
    let online = null // the collaboration controller, wired once the mixer is built (below)
    const multiview = buildMultiview(byId('hd4-sources'), state.channels, {
        canGoOnline: Boolean(seanceDialog),
        canConnectAgent: Boolean(agentDialog),
        onSelectSource: (index, choice) => {
            if (choice.type === 'online') { seanceDialog?.show?.(); multiview.refresh(); return undefined }
            if (choice.type === 'agent') { online?.openAgentDialog(); multiview.refresh(); return undefined }
            if (choice.type === 'paste') return programPaste.pasteFromClipboard(index)
            // The rejection handler covers only the application itself (the
            // channel has already fallen back to its previous source via
            // Channel.setSource): warn and re-sync the picker, which still
            // sits on the choice that failed. A two-argument then keeps a
            // throw in the success path out of that guard.
            return applySourceChoice(index, choice).then(() => {
                multiview.refresh()
                if (choice.type === 'camera') refreshCameras() // re-enumerate for device labels
            }, (e) => {
                console.warn(`[hd4] channel ${index + 1} source was not applied`, e?.message || e)
                multiview.refresh()
            })
        },
        onSetFit: (index, mode) => state.renderers[index].setFitMode(mode),
        getFit: (index) => state.renderers[index].fitMode,
        onSetAutoInclude: (index, on) => autoMix.setIncluded(index + 1, on),
        getAutoInclude: (index) => autoMix.isIncluded(index + 1),
    })
    const refreshCameras = async () => { multiview.setCameras(await listCameras()) }
    if (navigator.mediaDevices?.addEventListener) {
        navigator.mediaDevices.addEventListener('devicechange', refreshCameras)
    }

    // The Capture group of every picker holds the Still capture option
    // whenever a still is available to pick: one captured this session, or
    // any stored still the memory slots name (which survives a reload).
    const refreshStillAvailable = () => {
        multiview.setStillAvailable(stillStore.hasStill || slotStillIds(memory).length > 0)
    }

    // Re-source every channel showing the still, so a re-capture propagates
    // everywhere (the KEY path already tracks the live buffer) and the
    // sources name the still's stored copy by id.
    const refreshStillSources = () => {
        state.channels.forEach((ch) => {
            const s = ch.source
            if (s?.type === 'image' && s.name === 'Still') {
                ch.setSource(createSource('image', {
                    url: stillStore.dataUrl,
                    name: 'Still',
                    stillId: stillStore.stillId,
                }))
                    .then(() => multiview.refresh())
                    .catch(() => {})
            }
        })
    }

    // Capture the current program as a still: feeds the KEY "STILL" source
    // and becomes selectable as a channel image.
    const captureStill = () => {
        // KEY=STILL keys the still over the program, so capturing the on-air
        // canvas would compound the overlay onto itself. In that case grab the
        // clean program *beneath* the key; otherwise capture the on-air program.
        const k = compositorState.key
        const source = k.on && k.sourceCh === 5 ? compositor.cleanCanvas : programView.canvas
        if (!stillStore.capture(source)) return false
        compositor.setStill(stillStore.canvas) // KEY STILL reads this live buffer
        refreshStillAvailable()
        // Refresh any channel already sourced from the still so a re-capture
        // propagates everywhere (the KEY path already tracks the live buffer).
        refreshStillSources()
        // Store the still's bytes, so the channels showing it can name the
        // stored copy by its id: the pickers then keep Still capture selected,
        // and a save keeps only the id (a slot never carries the pixels).
        // Until the bytes commit the sources keep the data URL, and a save
        // stores the still itself — as they did before still storage. The id
        // is adopted on the still the run stored: a store still committing
        // when a re-capture lands must not name the newer bytes.
        stillStore.store(storeEmbeddedStills)
            .then((id) => { if (id) refreshStillSources() })
            .catch((e) => console.warn('[hd4] the still could not be stored', e?.message || e))
        return true
    }

    // --- Recording (program canvas + main/AUX audio → file) ---
    let recordSource = 'program' // 'program' (main bus) | 'aux' (AUX mix)
    const buildRecordStream = () => {
        const stream = programView.canvas.captureStream(30)
        try {
            const bus = recordSource === 'aux' ? audio.getAuxStream() : audio.getOutputStream()
            for (const track of bus.getAudioTracks()) stream.addTrack(track)
        } catch (e) { console.warn('[hd4] recording without audio', e?.message || e) }
        return stream
    }
    // Settings > Recover unsaved work: download each take that a reload, a
    // closed tab or a crash interrupted, newest first, and remove each one
    // once its download starts. With none stored it does nothing.
    const recoverUnsavedWork = async () => {
        let takes
        try { takes = await recoverableTakes() } catch (error) {
            console.error('[hd4] recovered takes could not be read', error)
            return false
        }
        for (const take of takes.reverse()) {
            try {
                const blob = await readTake(take)
                if (blob === null) continue // another tab owns it now
                if (blob.size) downloadBlob(blob, take.filename)
                await removeTake(take.id)
            } catch (error) { console.error('[hd4] recovered take could not be saved', error) }
        }
        return takes.length > 0
    }
    let finishingRecording = null
    function finishRecording(removeSaved = true) {
        if (finishingRecording) return finishingRecording
        finishingRecording = (async () => {
            const out = await recorder.stop()
            outputBar.setRecording(false)
            if (out?.blob.size > 0) {
                downloadBlob(out.blob, out.filename)
            } else if (out) {
                outputBar.setRecordingError('No video was recorded')
            }
            state.lastRecording = out ? { size: out.blob.size, type: out.type } : null
            if (out && (removeSaved || out.blob.size === 0) && !recorder.storageError) await removeTake(out.id)
        })().catch(() => {
            outputBar.setRecordingError('The take could not be saved. Keep this tab open.')
        }).finally(() => { finishingRecording = null })
        return finishingRecording
    }
    let recordingAction = false
    const toggleRecording = async () => {
        if (recordingAction) return
        recordingAction = true
        try {
            if (recorder.recording) { await finishRecording(); return }
            outputBar.setRecordingError()
            await audio.resume()
            if (await recorder.start(buildRecordStream(), { now: now() })) outputBar.setRecording(true)
        } catch (error) {
            outputBar.setRecordingError(`Recording could not start: ${error.message}`)
        } finally {
            recordingAction = false
        }
    }
    void pruneInterruptedTakes().catch((error) => console.error('[hd4] interrupted takes could not be pruned', error))

    // --- Audio mixer panel (channel strips + main) ---
    const mixerPanel = buildMixerPanel(byId('hd4-mixer'), {
        channelCount: CHANNEL_COUNT,
        initialFaders: state.channels.map((_, i) => audio.faderOf(i)),
        initialMainFader: audio.mainFader(),
        onFader: (i, pos) => audio.setFader(i, pos),
        onMute: (i) => mixerPanel.setMuted(i, audio.toggleMute(i)),
        onSolo: (i) => mixerPanel.setSoloed(i, audio.toggleSolo(i)),
        onMainFader: (pos) => audio.setMainFader(pos),
        onAudioSource: (i, mode, deviceId) => audio.setChannelAudioMode(i, mode, deviceId).then(refreshAudioInputs),
        onEditStrip: (i) => { audio.ensureContext(); stripEditor.open(i, audio.stripParams(i)) },
        onEditMain: () => { audio.ensureContext(); mainBusEditor.open(audio.mainParams()) },
        onMonitor: (which) => { audio.setMonitor(which) }, // audition AUX vs MAIN
        onRecordSource: (src) => { recordSource = src }, // REC captures PGM vs AUX
    })

    // --- Audio editors: per-channel strip + main bus ---
    const stripEditor = buildStripEditor(app, {
        channelCount: CHANNEL_COUNT,
        onParam: (i, key, value) => audio.setStripParam(i, key, value),
    })
    const mainBusEditor = buildMainBusEditor(app, {
        onParam: (key, value) => audio.setMainParam(key, value),
    })
    let audioInputTurn = 0
    const refreshAudioInputs = async () => {
        const turn = ++audioInputTurn
        const inputs = await listAudioInputs()
        if (turn === audioInputTurn) mixerPanel.setAudioInputs(inputs)
    }
    if (navigator.mediaDevices?.addEventListener) {
        navigator.mediaDevices.addEventListener('devicechange', refreshAudioInputs)
    }

    // --- Memory (8-slot save/recall) ---
    const memory = new MemoryStore(window.localStorage)
    // Slots saved before stills had their own storage hold the still as data
    // URL text. Move the bytes to IndexedDB, which frees localStorage.
    // Non-blocking; saves wait for it.
    migrateMemoryStills(memory).catch((e) => console.error('[hd4] could not move memory stills', e))
    const modules = {
        channels: state.channels, switcher, output, compositor: compositorState, audio, renderers: state.renderers, preview: previewBus,
        programCompositor: compositor, autoMix,
        recording: { get source() { return recordSource }, set source(src) { recordSource = src } },
    }
    state.memory = memory
    const refreshAfterRecall = () => {
        multiview.refresh() // re-reads each tile's fit toggle from its renderer
        refreshStillAvailable() // the recalled slots may name a stored still
        transitionBar.setType(switcher.type)
        transitionBar.setTime(switcher.time)
        transitionBar.setCurve(compositor.curve)
        transitionBar.setBlend(compositor.blend)
        autoBar.setMode(autoMix.mode)
        autoBar.setBars(autoMix.barsPerSwitch)
        outputBar.setVfx(output.vfx)
        previewView.setPreview(previewBus.preview)
        syncComposition()
        for (let i = 0; i < CHANNEL_COUNT; i++) {
            mixerPanel.setFader(i, audio.faderOf(i))
            mixerPanel.setMuted(i, audio.isMuted(i))
            mixerPanel.setSoloed(i, audio.isSoloed(i))
            mixerPanel.setAudioSource(i, audio.channelAudioMode(i), audio.channelAudioDeviceId(i))
        }
        mixerPanel.setMainFader(audio.mainFader())
        mixerPanel.setMonitor(audio.monitorSource())
        mixerPanel.setRecordSource(recordSource)
        if (stripEditor.isOpen) stripEditor.update(audio.stripParams(stripEditor.channel))
        if (mainBusEditor.isOpen) mainBusEditor.update(audio.mainParams())
    }
    // A channel showing a still saves a reference to it: the still goes to
    // IndexedDB first, then the slot. If either fails the slot keeps what it had.
    const writeMemory = async (slot, snapshot) => {
        // On a full localStorage there is room only once older slots' stills
        // have moved out.
        await memoryStillsMigrated()
        memoryBar.setSaveFailure(null)
        try {
            await memory.saveWithStills(slot, snapshot, storeEmbeddedStills)
        } catch (e) {
            console.error(`[hd4] memory ${slot} was not saved`, e)
            showParam('MEM', 'FAILED')
            memoryBar.setSaveFailure(slot)
            return false
        }
        memoryBar.setOccupied(memory.list())
        if (activeControl?.label === 'MEM' && activeControl.value === 'FAILED') {
            activeControl = null
            refreshOled()
        }
        return true
    }
    // Saves finish in click order, and a recall waits for a save still being
    // written, as when saves were synchronous.
    let saving = null
    const saveMemory = (slot) => {
        const snapshot = captureSnapshot(modules)
        const save = (saving || Promise.resolve()).then(() => writeMemory(slot, snapshot))
        saving = save
        save.then(() => { if (saving === save) saving = null })
        return save
    }
    const recallMemory = (slot) => {
        const recall = () => {
            const settled = applySnapshot(memory.load(slot), modules)
            refreshAfterRecall()
            // A recalled source that cannot start falls back on its channel
            // afterwards; re-sync the pickers once every source has settled.
            return settled.then(async () => {
                await refreshAudioInputs()
                refreshAfterRecall()
            })
        }
        if (saving) return saving.then(recall)
        return recall()
    }
    const memoryBar = buildMemoryBar(topbar, {
        onSave: (slot) => { saveMemory(slot) },
        onRecall: (slot) => { recallMemory(slot) },
    })
    memoryBar.setOccupied(memory.list())

    // Global single-key shortcuts and Cmd/Ctrl+V program paste are suspended
    // while any overlay panel (settings drawer, channel-strip / main-bus
    // editor, MIDI panel, Sync output dialog) is open, so keys pressed inside
    // it only reach that panel's controls.
    const overlayOpen = () =>
        settingsDrawer.isOpen || stripEditor.isOpen ||
        mainBusEditor.isOpen || midiPanel.isOpen || syncPanel.isOpen

    // --- Keyboard shortcuts ---
    attachKeyboard({
        take: (a) => switcher.take(a.channel, now()),
        transitionType: (a) => { switcher.setType(a.value); transitionBar.setType(a.value) },
        quad: () => { compositorState.toggleComposition('quad'); syncComposition() },
        pinp: () => { compositorState.toggleComposition('pinp'); syncComposition() },
        key: () => { compositorState.toggleKey(); syncComposition() },
        record: () => toggleRecording(),
        freeze: () => output.toggleFreeze(),
        fade: () => output.toggleFade(now()),
        auto: () => {
            const on = autoMix.toggle()
            if (on) autoMix.reset(beatClock.beatIndex)
            autoBar.setEnabled(on)
        },
        settings: () => settingsDrawer.toggle(),
    }, document, { isSuspended: overlayOpen })

    // --- Program paste ---
    // A Noisemaker DSL program on the clipboard becomes a channel's shader:
    // Cmd/Ctrl+V loads it into the PVW channel, to check on preview before
    // TAKE; a picker's Paste program loads it into that channel. Text that is
    // not a program, or a program that fails to compile, leaves the channel
    // on what it was showing. In the rack, HD4 takes only the pastes meant
    // for its own panel, never the host page's or another module's.
    const programPaste = createProgramPaste({
        channels: state.channels,
        renderers: state.renderers,
        parse: compile,
        report: (value) => showParam('PASTE', value),
        refresh: () => multiview.refresh(),
        clipboard: navigator.clipboard,
    })
    const detachProgramPaste = attachProgramPaste(
        (text) => { programPaste.paste(previewBus.preview - 1, text) },
        document,
        { isSuspended: overlayOpen, scope: container },
    )

    // --- USER assignable macro buttons ---
    const runUserAction = (id) => {
        if (!id) return
        if (id.startsWith('take:')) { switcher.take(Number(id.slice(5)), now()); return }
        if (id.startsWith('mem:')) { recallMemory(Number(id.slice(4))); return }
        switch (id) {
            case 'cut': case 'mix': case 'wipe': switcher.setType(id); transitionBar.setType(id); break
            case 'quad': case 'pinp': case 'split': compositorState.toggleComposition(id); syncComposition(); break
            case 'key': compositorState.toggleKey(); syncComposition(); break
            case 'freeze': output.toggleFreeze(); break
            case 'fade': output.toggleFade(now()); break
            case 'still': captureStill(); break
            case 'record': toggleRecording(); break
            case 'auto': { const on = autoMix.toggle(); if (on) autoMix.reset(beatClock.beatIndex); autoBar.setEnabled(on); break }
            default: break
        }
    }
    const USER_KEY = 'hd4.userButtons'
    let savedUser = null
    try { savedUser = JSON.parse(window.localStorage.getItem(USER_KEY) || 'null') } catch { savedUser = null }
    const userButtons = new UserButtons({ assignments: Array.isArray(savedUser) ? savedUser : undefined })
    state.userButtons = userButtons
    // USER macros render as a module on the mixer row's right flank.
    const userBar = buildUserBar(byId('hd4-mixer'), {
        count: userButtons.count,
        initial: userButtons.list(),
        onTrigger: (slot) => runUserAction(userButtons.get(slot)),
        onAssign: (slot, id) => {
            userButtons.set(slot, id)
            userBar.setAssignment(slot, userButtons.get(slot))
            window.localStorage.setItem(USER_KEY, JSON.stringify(userButtons.serialize()))
        },
    })

    // --- MIDI control (learn + map) ---
    const MIDI_KEY = 'hd4.midiMap'
    const midiMap = new MidiMap()
    try {
        const saved = JSON.parse(window.localStorage.getItem(MIDI_KEY) || 'null')
        if (Array.isArray(saved)) midiMap.restore(saved)
    } catch { /* ignore corrupt */ }
    const persistMidi = () => window.localStorage.setItem(MIDI_KEY, JSON.stringify(midiMap.serialize()))
    const applyMidiFader = (id, value) => {
        if (id === 'fader:main') { audio.setMainFader(value); mixerPanel.setMainFader(value) }
        else if (id === 'transitionTime') { const s = value * 4; switcher.setTime(s); transitionBar.setTime(s) }
        else if (id.startsWith('fader:')) { const ch = Number(id.slice(6)) - 1; audio.setFader(ch, value); mixerPanel.setFader(ch, value) }
    }
    const onMidi = (bytes) => {
        const msg = parseMidiMessage(bytes)
        if (!msg) return
        const r = midiMap.handle(msg)
        if (!r) return
        if (r.learned) { midiPanel.setLearning(null); midiPanel.refresh(midiMap.list()); persistMidi() }
        else if (r.action) runUserAction(r.action)
        else if (r.fader) applyMidiFader(r.fader, r.value)
    }
    const enableMidi = async () => {
        if (!navigator.requestMIDIAccess) { midiPanel.setStatus('unsupported'); return }
        try {
            const access = await navigator.requestMIDIAccess()
            const wire = () => { for (const input of access.inputs.values()) input.onmidimessage = (e) => onMidi(e.data) }
            wire()
            access.onstatechange = wire
            midiPanel.setStatus('enabled')
        } catch { midiPanel.setStatus('denied') }
    }
    const midiPanel = buildMidiPanel(app, {
        onEnable: () => enableMidi(),
        onLearn: (target) => { midiMap.arm(target); midiPanel.setLearning(target) },
        onClear: (target) => {
            for (const { signature, target: t } of midiMap.list()) if (t.id === target.id) midiMap.clear(signature)
            midiPanel.refresh(midiMap.list())
            persistMidi()
        },
    })
    midiPanel.refresh(midiMap.list())
    const midiBtn = document.createElement('button')
    midiBtn.type = 'button'
    midiBtn.className = 'hd4-midi-open hf-icon-btn tooltip'
    midiBtn.dataset.title = 'MIDI control (learn + map)'
    midiBtn.setAttribute('aria-label', 'MIDI control')
    const midiIcon = document.createElement('span')
    midiIcon.className = 'hf-icon'
    midiIcon.textContent = 'piano'
    midiBtn.appendChild(midiIcon)
    midiBtn.addEventListener('click', () => midiPanel.open())
    topbar.appendChild(midiBtn)

    // Finally the normalized cluster (settings + info) — appended last so it
    // anchors upper-right; tooltips activate the .tooltip data-title hints.
    topbar.appendChild(topbarCluster)
    initializeTooltips()
    initEscapeHandlerOnce()

    // Default layout: a live camera, a (still-empty) file input, and two
    // test-pattern references. Resilient — a denied camera or missing
    // device must not break boot.
    const shaderSource = (name) => {
        const p = presetByName(name)
        return createSource('shader', { dsl: p.dsl, name: p.name })
    }
    const defaultSources = [
        createSource('camera'),
        createSource('image', { url: 'img/testcard.png', name: 'Test Card' }),
        shaderSource('Color Bars'),
        shaderSource('Checkerboard'),
    ]
    await Promise.all(state.channels.map((ch, i) =>
        ch.setSource(defaultSources[i]).catch((e) => console.warn(`[hd4] default source ${i + 1}`, e?.message || e)),
    ))
    multiview.refresh()
    // The slots may name a stored still from an earlier session: offer it in
    // the pickers from boot. A later migration can only add ids (it moves old
    // saves' still text into still storage), so re-check when it settles.
    refreshStillAvailable()
    memoryStillsMigrated().then(refreshStillAvailable)
    refreshCameras() // default camera (ch1) has granted permission → labels available
    refreshAudioInputs()

    // Unlock audio on the first user gesture (autoplay policy) so the
    // default camera's audio starts flowing once the user interacts.
    const unlockAudio = () => {
        audio.resume()
        window.removeEventListener('pointerdown', unlockAudio)
        window.removeEventListener('keydown', unlockAudio)
    }
    window.addEventListener('pointerdown', unlockAudio)
    window.addEventListener('keydown', unlockAudio)

    // --- Agent controls: the app's own actions, for window.HD4Agent and the
    //     Seance relay (js/agent/). Each does what the matching control does
    //     and shows it on the panels, so an agent's change reads like a
    //     person's. Channels are numbered 1..4 here. ---
    const programSource = (dsl) => createSource('shader', { dsl, name: presetByDsl(dsl)?.name || CUSTOM_PROGRAM_NAME })
    // Apply a source to a channel and say how it went: applied, failed (the
    // channel fell back to its previous source) or superseded (another change
    // took the channel meanwhile). A program reports the images it could not bind.
    const applySource = async (n, source) => {
        const channel = state.channels[n - 1]
        let started
        try {
            started = await channel.setSource(source)
        } catch (e) {
            multiview.refresh()
            return { status: 'failed', message: e?.message || String(e) }
        }
        multiview.refresh()
        if (channel.source !== source) return { status: 'superseded' }
        return { status: 'applied', missingImages: started?.missingImages || [] }
    }
    // A program from the Seance session is checked first, like a pasted one,
    // so a program that does not compile never stops a running camera or clip.
    // The check can take a while (it loads the program's effects), so a newer
    // program from the session, or the person's own pick meanwhile, wins: the
    // older program is then dropped (superseded), never applied over it.
    const remoteTurns = state.channels.map(() => 0)
    const applyRemoteProgram = async (n, dsl) => {
        const channel = state.channels[n - 1]
        // Session text goes only to a channel that shows a program: a camera,
        // a video, an image or a still stays, the one on air included.
        if (channel.source?.type !== 'shader') return { status: 'ignored' }
        if (channel.source.dsl === dsl) return { status: 'applied' }
        const turn = ++remoteTurns[n - 1]
        const before = channel.source
        let problem
        try {
            problem = await state.renderers[n - 1].check(stripMediaUrls(dsl))
        } catch (e) {
            problem = e?.message || String(e)
        }
        if (turn !== remoteTurns[n - 1] || channel.source !== before) return { status: 'superseded' }
        const outcome = problem ? { status: 'failed', message: problem } : await applySource(n, programSource(dsl))
        if (outcome.status === 'failed') console.warn(`[seance] channel ${n} program from the session was not applied`, outcome.message)
        return outcome
    }
    // A browser may hold audio until the person interacts with the page;
    // an agent's command waits for it this long, then reports the state.
    const settleAudio = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, 5000))])
    const controls = {
        setChannelProgram: (n, dsl) => applySource(n, programSource(dsl)),
        setChannelLibrary(n, name) {
            const preset = presetByName(name)
            return applySource(n, createSource('shader', { dsl: preset.dsl, name: preset.name }))
        },
        // Only the still captured in this page: a stored still that a memory
        // slot names stays with the person.
        setChannelStill(n) {
            if (!stillStore.dataUrl) return { status: 'missing' }
            return applySource(n, createSource('image', { url: stillStore.dataUrl, name: 'Still', stillId: stillStore.stillId }))
        },
        async setChannelCamera(n, deviceId) {
            const outcome = await applySource(n, createSource('camera', { deviceId }))
            if (outcome.status === 'applied') refreshCameras() // re-enumerate for device labels
            return outcome
        },
        setChannelOptions(n, { fit, autoInclude }) {
            if (fit) state.renderers[n - 1].setFitMode(fit)
            if (autoInclude !== undefined) autoMix.setIncluded(n, autoInclude)
            multiview.refresh()
        },
        setPreview(n) { previewBus.set(n); previewView.setPreview(n) },
        take({ channel, transition }) {
            if (channel === undefined) takeToProgram(transition === 'cut' ? 'cut' : 'auto')
            else if (transition === 'cut') switcher.cut(channel)
            else switcher.take(channel, now())
        },
        setTransition({ type, time, curve, blend }) {
            if (type !== undefined) { switcher.setType(type); showParam('XFADE', String(type).toUpperCase()); transitionBar.setType(type) }
            if (time !== undefined) { switcher.setTime(time); showParam('TIME', `${time.toFixed(1)}s`); transitionBar.setTime(time) }
            if (curve !== undefined) { compositor.setCurve(curve); showParam('CURVE', String(curve).toUpperCase()); transitionBar.setCurve(curve) }
            if (blend !== undefined) { compositor.setBlend(blend); showParam('BLEND', String(blend).toUpperCase()); transitionBar.setBlend(blend) }
        },
        setAuto({ on, mode, bars, bpm, matchAudio: match }) {
            if (on !== undefined && on !== autoMix.enabled) {
                autoMix.toggle()
                if (on) autoMix.reset(beatClock.beatIndex)
                autoBar.setEnabled(on)
            }
            if (mode !== undefined) { autoMix.setMode(mode); showParam('MODE', String(mode).toUpperCase()); autoBar.setMode(mode) }
            if (bars !== undefined) { autoMix.setBarsPerSwitch(bars); showParam('BARS', String(bars)); autoBar.setBars(bars) }
            if (bpm !== undefined) {
                beatClock.setBpm(bpm)
                beatClock.resetPhase(now())
                showParam('TEMPO', `${Math.round(bpm)} BPM`)
                autoBar.setBpm(bpm)
            }
            if (match !== undefined && match !== matchAudio) {
                matchAudio = match
                if (matchAudio) beatDetect.reset()
                autoBar.setMatchAudio(matchAudio)
            }
        },
        setComposition({ mode, pinp, split }) {
            if (mode !== undefined) compositorState.setComposition(mode)
            if (pinp) compositorState.setPinp(pinp)
            if (split) compositorState.setSplit(split)
            syncComposition()
        },
        setKey(partial) {
            compositorState.setKey(partial)
            // As the KEY button does: arming with no source keys channel 1.
            if (compositorState.key.on && !compositorState.key.sourceCh) compositorState.setKey({ sourceCh: 1 })
            syncComposition()
        },
        setOutput({ freeze, fade, vfx }) {
            if (freeze !== undefined && freeze !== output.freeze) { output.toggleFreeze(); showParam('FREEZE', output.freeze ? 'ON' : 'OFF') }
            if (fade !== undefined && fade !== output.faded) { output.toggleFade(now()); showParam('FADE', output.faded ? 'ON' : 'OFF') }
            if (vfx !== undefined) { output.setVfx(vfx); showParam('VFX', String(vfx).toUpperCase()); outputBar.setVfx(vfx) }
        },
        captureStill: () => captureStill(),
        async setRecording(on) {
            if (on === recorder.recording) return
            await settleAudio(toggleRecording())
        },
        openViewport: () => openViewport(),
        async setAudioChannel(n, { fader, mute, solo, source, strip }) {
            const i = n - 1
            if (fader !== undefined) { audio.setFader(i, fader); mixerPanel.setFader(i, fader) }
            if (mute !== undefined) { audio.setMute(i, mute); mixerPanel.setMuted(i, mute) }
            if (solo !== undefined) { audio.setSolo(i, solo); mixerPanel.setSoloed(i, solo) }
            if (source !== undefined) {
                await audio.setChannelAudioMode(i, source)
                mixerPanel.setAudioSource(i, source)
            }
            if (strip) {
                audio.setStripParams(i, strip)
                if (stripEditor.isOpen && stripEditor.channel === i) stripEditor.update(audio.stripParams(i))
            }
        },
        setAudioMain({ fader, monitor, recordSource: src, bus }) {
            if (fader !== undefined) { audio.setMainFader(fader); mixerPanel.setMainFader(fader) }
            if (monitor !== undefined) { audio.setMonitor(monitor); mixerPanel.setMonitor(monitor) }
            if (src !== undefined) { recordSource = src; mixerPanel.setRecordSource(src) }
            if (bus) {
                audio.setMainParams(bus)
                if (mainBusEditor.isOpen) mainBusEditor.update(audio.mainParams())
            }
        },
        async setAudioInput(n, deviceId) {
            const i = n - 1
            await settleAudio(audio.setChannelAudioMode(i, 'device', deviceId).then(refreshAudioInputs))
            mixerPanel.setAudioSource(i, audio.channelAudioMode(i), audio.channelAudioDeviceId(i))
        },
        saveMemory: (slot) => saveMemory(slot),
        recallMemory: (slot) => recallMemory(slot),
        setSettings({ resolution, outputFadeTime, beatSensitivity, theme }) {
            if (resolution !== undefined) { settings.set('resolution', resolution); applyResolution(resolution) }
            if (outputFadeTime !== undefined) { settings.set('outputFadeTime', outputFadeTime); output.setFadeTime(outputFadeTime) }
            if (beatSensitivity !== undefined) { settings.set('beatSensitivity', beatSensitivity); beatDetect.setSensitivity(beatSensitivity) }
            if (theme !== undefined) { settings.set('theme', theme); applyTheme(theme) }
            settingsDrawer.refresh()
        },
        setUserButton(button, id) {
            userButtons.set(button - 1, id)
            userBar.setAssignment(button - 1, userButtons.get(button - 1))
            window.localStorage.setItem(USER_KEY, JSON.stringify(userButtons.serialize()))
        },
        stillCaptured: () => stillStore.hasStill,
        matchAudio: () => matchAudio,
        recordSource: () => recordSource,
        publishedText: (n) => online?.publishedText(n) ?? '',
    }
    bootstrapAgent({
        channels: state.channels,
        renderers: state.renderers,
        switcher,
        preview: previewBus,
        compositor,
        composition: compositorState,
        output,
        audio,
        memory,
        settings,
        autoMix,
        beatClock,
        userButtons,
        still: stillStore,
        recorder,
        programCanvas: programView.canvas,
        programFrames: () => programFrames,
        getOnline: () => online,
        controls,
    })

    // --- Online collaboration (Seance): the four channels' programs as one
    //     session; the agent relay rides its socket. ---
    if (seanceDialog) {
        try {
            online = await createHD4OnlineCollaboration({
                channels: state.channels,
                renderers: state.renderers,
                applyRemoteText: applyRemoteProgram,
                createAgentRelay: ({ uploadImage, onAgent }) => createSeanceAgentRelay({ appVersion: VERSION, uploadImage, onAgent }),
                dialog: seanceDialog,
                agentDialog,
                agentPrompt: (sessionUrl) => handfish.agentConnectPrompt({
                    app: 'HD4',
                    contractUrl: 'https://hd4.noisefactor.io/llms-full.txt',
                    sessionUrl,
                }),
                // Connect agent… only where an agent can be answered.
                onSessionChange: (controller) => {
                    multiview.setConnectAgentAvailable(controller.canConnectAgent())
                    multiview.setOnline(['online', 'readonly'].includes(controller.getStatus()))
                },
                location: window.location,
                history: window.history,
                clipboard: navigator.clipboard,
            })
        } catch (e) {
            console.warn('[seance] online collaboration unavailable', e?.message || e)
        }
    }

    // --- Per-frame loop ---
    let programFrames = 0 // program output frames drawn, for the agent's images
    const frame = (t) => {
        for (const ch of state.channels) ch.tick()
        online?.syncChannels()

        // Beat matching: optionally re-anchor the clock to the audio, then
        // run the beat clock and let auto-mix take channels on the beat. The
        // detected tempo is routed to the tempo-bar (audio SYNC sets BPM); the
        // tempo-bar's change event re-tempos the BeatClock in turn.
        if (matchAudio && audio.enabled) {
            const { onset, bpm } = beatDetect.push(audio.getMainEnergy(), t)
            if (onset) {
                beatClock.resetPhase(t)
                if (bpm) autoBar.setBpm(bpm)
            }
        }
        // Rack external-beat sync owns the auto-switch cadence; skip the
        // internal clock's beats then (the adapter calls syncToExternalBeat).
        if (!externalBeatMode) {
            for (const beat of beatClock.tick(t)) applyAutoBeat(beat, t)
        }

        // VIDEO FOLLOWS AUDIO: take the loudest included input (with a hold).
        if (autoMix.enabled && autoMix.mode === 'follows-audio' && audio.enabled) {
            const included = []
            for (let c = 1; c <= CHANNEL_COUNT; c++) included.push(autoMix.isIncluded(c))
            const target = pickLoudest(audio.getInputLevels(), included, FOLLOW_AUDIO_SENSE)
            if (target && target !== switcher.live && (t - lastFollowSwitch) > FOLLOW_AUDIO_HOLD_MS) {
                switcher.take(target, t)
                lastFollowSwitch = t
            }
        }
        audio.setLiveChannel(switcher.live)

        const pres = switcher.tick(t)
        const out = { ...output.tick(t), ...compositorState.snapshot() }
        compositor.draw(pres, switcher.type, out)
        programFrames++
        programOutput.publish(t)
        programView.setLive(switcher.live, switcher.transitioning)
        previewView.drawSource(state.channels[previewBus.preview - 1]?.canvas)
        outputBar.setState({ freeze: output.freeze, faded: output.faded })
        if (recorder.recording) outputBar.setRecording(true, `● ${formatElapsed(recorder.elapsed(t))}`)
        audio.tickDynamics(t)
        for (let i = 0; i < CHANNEL_COUNT; i++) mixerPanel.setMeter(i, audio.getMeter(i))
        mixerPanel.setMainMeter(audio.getMainMeter())
        mixerPanel.setAuxMeter(audio.getAuxLevel())
        _rafId = requestAnimationFrame(frame)
    }
    _rafId = requestAnimationFrame(frame)

    state.multiview = multiview
    state.ready = true

    // Automation hook — Playwright drives the app through this surface. The
    // rack adapter also reads it (programCanvas, audio, transport-sync hooks).
    const surface = {
        version: VERSION,
        state,
        led,
        refreshOled,
        channels: state.channels,
        renderers: state.renderers,
        switcher,
        preview: previewBus,
        compositor,
        output,
        composition: compositorState,
        still: stillStore,
        captureStill,
        recorder,
        programOutput,
        viewport: viewportWindow,
        syncOutput: syncOutputController,
        get online() { return online },
        get recordSource() { return recordSource },
        userButtons,
        midi: { map: midiMap, simulate: (bytes) => onMidi(bytes) },
        get lastRecording() { return state.lastRecording || null },
        audio,
        memory,
        beatClock,
        autoMix,
        settings,
        settingsDrawer,
        get ready() { return state.ready },
        sampleChannelBrightness: (i) => brightnessOf(state.channels[i]?.canvas),
        sampleChannelAvg: (i) => avgColorOf(state.channels[i]?.canvas),
        sampleProgramAvg: () => avgColorOf(programView.canvas),
        // Average color of one program quadrant (0=TL,1=TR,2=BL,3=BR) for
        // verifying the QUAD composite.
        sampleProgramQuad: (q) => {
            const c = programView.canvas
            const hw = c.width / 2
            const hh = c.height / 2
            const sx = (q % 2) * hw
            const sy = Math.floor(q / 2) * hh
            return avgColorOf(c, sx + hw * 0.25, sy + hh * 0.25, hw * 0.5, hh * 0.5)
        },
        // Average color of a fractional rect of the program (for verifying
        // PinP / SPLIT / KEY composites). Args are 0..1 of the canvas.
        sampleProgramRect: (fx, fy, fw, fh) => {
            const c = programView.canvas
            return avgColorOf(c, fx * c.width, fy * c.height, fw * c.width, fh * c.height)
        },

        // --- Rack integration surface (no effect on standalone behaviour) ---

        // The on-air program canvas — what the recorder captures and what the
        // rack exposes as the PGM video frameSource.
        programCanvas: programView.canvas,

        // Toggle external-beat sync. On: the RAF loop stops driving auto-switch
        // from the internal clock; the host transport does (via syncToExternalBeat).
        setExternalBeatMode(on) {
            externalBeatMode = !!on
            if (externalBeatMode) {
                externalBeatIndex = 0
                externalBeatOffset = 0
                beatClock.resetExternalTracking({ resetCounter: true })
            }
        },
        // Reset continuous external-beat tracking when host transport stops.
        resetExternalBeatTracking() {
            beatClock.resetExternalTracking({ resetCounter: false })
        },
        // Retempo HD4's beat grid + tempo-bar to the host BPM (rack tempo sync).
        setSyncBpm(bpm) {
            const n = Number(bpm)
            if (!Number.isFinite(n) || n <= 0) return
            beatClock.setBpm(n)
            autoBar.setBpm(n)
        },
        // Called once per frame with continuous host transport beats so fractional
        // 0..1 bar phase offsets (e.g. 0.125 = half a beat) shift AUTO downbeats
        // smoothly without mutating the shared host transport.
        syncToExternalPosition(positionBeats, { bpm } = {}) {
            if (bpm != null) this.setSyncBpm(bpm)
            const beat = beatClock.stepExternalPosition(positionBeats)
            if (beat) {
                externalBeatIndex = beatClock.externalBeatIndex
                applyAutoBeat(beat, now())
            }
        },
        // Called once per shared transport beat: optionally retempo, then run
        // one auto-switch step against a beat synthesized from a running index
        // (so AUTO follows the rack's beats/bars while honoring phase offset).
        syncToExternalBeat({ bpm } = {}) {
            if (bpm != null) this.setSyncBpm(bpm)
            const beat = beatClock.externalBeatInfo(externalBeatIndex, externalBeatOffset)
            externalBeatIndex++
            applyAutoBeat(beat, now())
        },
        // Enable AUTO and anchor it (used when slaving to a running transport).
        enableAuto(on = true) {
            autoMix.setEnabled(on)
            if (on) autoMix.reset(externalBeatMode ? externalBeatIndex : beatClock.beatIndex)
            autoBar.setEnabled(on)
        },

        // Stop the RAF loop and detach the mixer's bus from its destination.
        // The rack adapter calls this on unmount; standalone never does.
        stop() {
            if (_rafId != null) { cancelAnimationFrame(_rafId); _rafId = null }
            window.removeEventListener('pagehide', onPageHide)
            if (recorder.recording) void recorder.stop()
            detachProgramPaste()
            try { disposeOutputs() } catch (e) { console.warn('[hd4] output teardown', e?.message || e) }
            beatClock.stop()
            try { audio.dispose() } catch { /* ignore */ }
            state.ready = false
        },
    }

    // Publish the automation hook (standalone + e2e depend on it). One HD4 per
    // page; the rack mounts a single instance, so this remains the live surface.
    window.__hd4 = surface

    document.dispatchEvent(new CustomEvent('hd4:ready', { detail: { version: VERSION } }))

    // `?seance=` joins once the mixer runs: the session's programs then
    // replace the startup ones. A join that fails says why in the console and
    // leaves the mixer as it is.
    try {
        await online?.joinFromUrlIfPresent()
    } catch (e) {
        console.warn('[seance] join from URL failed', e?.message || e)
    }
    markAgentReady()

    return surface
}

async function applySourceChoice(index, choice) {
    const ch = state.channels[index]
    if (!ch) return
    if (choice.type === 'camera') {
        await ch.setSource(createSource('camera', { deviceId: choice.deviceId || '' }))
    } else if (choice.type === 'shader') {
        const p = presetByName(choice.name)
        if (p) await ch.setSource(createSource('shader', { dsl: p.dsl, name: p.name }))
    } else if (choice.type === 'video' || choice.type === 'image') {
        await ch.setSource(createSource(choice.type, { name: choice.file.name }), { file: choice.file })
    } else if (choice.type === 'still') {
        const still = state.still
        if (still?.dataUrl) {
            await ch.setSource(createSource('image', {
                url: still.dataUrl,
                name: 'Still',
                stillId: still.stillId,
            }))
        } else {
            // No still captured this session (e.g. right after a reload):
            // re-apply the stored still the memory slots name, the way a
            // recall restores one.
            const id = slotStillIds(state.memory)[0]
            const blob = id ? await getStill(id) : null
            if (blob) await ch.setSource(createSource('image', { name: 'Still', stillId: id }))
        }
    }
}

function now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()
}

/**
 * Populate the About dialog's build hash/date from the app's own
 * deployment-meta.json (written by CI on deploy). Skipped on local dev where
 * no meta exists; fails silently — the About box stays useful without it.
 */
function wireAboutBuild(dialog) {
    const isLocalDev = ['localhost', '127.0.0.1'].includes(location.hostname) || location.protocol === 'file:'
    if (isLocalDev) return
    fetch('./deployment-meta.json', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => d && dialog.setBuild({
            hash: d.git_hash?.trim().slice(0, 8) || 'LOCAL',
            deployed: d.date ? new Date(d.date * 1000) : null,
        }))
        .catch(() => {})
}

/** mm:ss from milliseconds, for the recording readout. */
function formatElapsed(ms) {
    const s = Math.floor(ms / 1000)
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** Trigger a browser download of a Blob. */
function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Downsample a canvas (WebGL or 2D), or a source region of it, into a
 * scratch and read its pixels. Region args are in source pixels.
 */
function readScratch(canvas, region = null, w = 16, h = 9) {
    if (!canvas) return null
    const s = document.createElement('canvas')
    s.width = w
    s.height = h
    const ctx = s.getContext('2d')
    if (region) {
        ctx.drawImage(canvas, region[0], region[1], region[2], region[3], 0, 0, w, h)
    } else {
        ctx.drawImage(canvas, 0, 0, w, h)
    }
    return ctx.getImageData(0, 0, w, h).data
}

function brightnessOf(canvas) {
    const data = readScratch(canvas)
    if (!data) return 0
    let sum = 0
    for (let p = 0; p < data.length; p += 4) sum += data[p] + data[p + 1] + data[p + 2]
    return sum
}

function avgColorOf(canvas, sx, sy, sw, sh) {
    const region = (sx !== undefined) ? [sx, sy, sw, sh] : null
    const data = readScratch(canvas, region)
    if (!data) return [0, 0, 0]
    let r = 0, g = 0, b = 0
    const n = data.length / 4
    for (let p = 0; p < data.length; p += 4) { r += data[p]; g += data[p + 1]; b += data[p + 2] }
    return [r / n, g / n, b / n]
}

// Standalone auto-boot. Guarded on the presence of #app so that importing this
// module elsewhere (the rack adapter pulls in bootInto) does NOT trigger a boot:
// the rack page has no #app, and the adapter calls bootInto({ container }) itself.
// On the standalone page #app is present, so this runs exactly as before.
function autoBoot() {
    if (document.getElementById('app')) boot()
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoBoot, { once: true })
} else {
    autoBoot()
}

export { state, VERSION, bootInto }
