// SPDX-License-Identifier: MIT
/**
 * Regression tests for unavailable remote command envelopes (js/agent/index.js
 * and js/agent/dispatcher.js): every failure envelope through the Seance relay
 * (both local-only commands returning REMOTE_UNAVAILABLE and unknown commands
 * returning NOT_FOUND_COMMAND) must wait for startup, preserve command
 * ordering, and include a remote-safe state snapshot instead of state: null.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'

// Stub only the CDN shader bundle import so the real js/agent/index.js module
// can execute directly in Node without network access.
const STUB_BUNDLE_SOURCE = 'export const compile = () => ({ ok: true }); export const getEffect = () => null; export const getAllEffects = () => []; export const VERSION = "0.0.0-test";'
if (typeof nodeModule.registerHooks === 'function') {
    nodeModule.registerHooks({
        load(url, context, nextLoad) {
            if (url.startsWith('https://shaders.noisedeck.app/')) {
                return { format: 'module', shortCircuit: true, source: STUB_BUNDLE_SOURCE }
            }
            return nextLoad(url, context)
        },
    })
} else {
    const loader = `data:text/javascript,${encodeURIComponent(`
export async function load(url, context, nextLoad) {
    if (url.startsWith('https://shaders.noisedeck.app/')) {
        return { format: 'module', shortCircuit: true, source: ${JSON.stringify(STUB_BUNDLE_SOURCE)} }
    }
    return nextLoad(url, context)
}
`)}`
    nodeModule.register(loader)
}

function installBrowserGlobals() {
    const store = new Map()
    const sockets = []
    class FakeWebSocket {
        static OPEN = 1
        static CLOSED = 3
        constructor(url) {
            this.url = url
            this.readyState = FakeWebSocket.OPEN
            this.sent = []
            this._listeners = new Map()
            sockets.push(this)
        }
        addEventListener(type, fn) {
            const list = this._listeners.get(type) || []
            list.push(fn)
            this._listeners.set(type, list)
        }
        removeEventListener(type, fn) {
            const list = this._listeners.get(type)
            if (list) this._listeners.set(type, list.filter(f => f !== fn))
        }
        send(data) {
            this.sent.push(JSON.parse(data))
        }
        receive(frame) {
            const event = { data: JSON.stringify(frame) }
            for (const fn of this._listeners.get('message') || []) fn.call(this, event)
            if (typeof this.onmessage === 'function') this.onmessage(event)
        }
    }
    globalThis.window = {
        location: { hostname: 'hd4.noisefactor.io', protocol: 'https:' },
        addEventListener() {},
        removeEventListener() {},
    }
    globalThis.document = {
        title: 'HD4',
        visibilityState: 'visible',
    }
    globalThis.sessionStorage = {
        getItem(k) { return store.has(k) ? store.get(k) : null },
        setItem(k, v) { store.set(k, String(v)) },
    }
    globalThis.WebSocket = FakeWebSocket
    return { FakeWebSocket, sockets }
}

function makeFakeCtx(sessionId) {
    const published = { 1: '', 2: '', 3: 'search synth\nsolid(color: #00ff00).write(o0)\nrender(o0)', 4: '' }
    const channels = [
        { source: { type: 'camera' }, label: 'FaceTime HD Private Name' },
        { source: { type: 'image', url: 'blob:https://hd4.noisefactor.io/private-still' }, label: 'secret-file.png' },
        { source: { type: 'shader', dsl: published[3] }, label: 'Custom' },
        { source: { type: 'shader', dsl: 'search synth\nsolid(color: #111111).write(o0)\nrender(o0)' }, label: 'Unpublished' },
    ]
    const renderers = [
        { currentDsl: '' },
        { currentDsl: '' },
        { currentDsl: published[3] },
        { currentDsl: channels[3].source.dsl },
    ]
    return {
        channels,
        renderers,
        switcher: { live: 1, preview: 2, transitioning: false, type: 'mix', time: 1.0 },
        preview: { preview: 2 },
        compositor: { curve: 'linear', blend: 'alpha' },
        composition: { composition: 'off', key: { on: false } },
        output: { freeze: false, faded: false, vfx: 'none' },
        recorder: { recording: false },
        autoMix: { enabled: false, mode: 'scan', barsPerSwitch: 4 },
        beatClock: { bpm: 120 },
        programCanvas: { width: 1280, height: 720 },
        controls: {
            publishedText: (n) => published[n] ?? '',
        },
        getOnline: () => ({
            getStatus: () => 'online',
            getSessionId: () => sessionId,
        }),
    }
}

async function waitForResponse(socket, id) {
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
        const match = socket.sent.find(frame => frame.relay === 'nf-agent/1' && frame.kind === 'response' && frame.id === id)
        if (match) return match.body
        await new Promise(resolve => setTimeout(resolve, 5))
    }
    throw new Error(`timed out waiting for response ${id}`)
}

test('Seance relay unavailable() includes a remote-safe state snapshot after startup for REMOTE_UNAVAILABLE and NOT_FOUND_COMMAND', async () => {
    const { sockets } = installBrowserGlobals()
    const { bootstrapAgent, createSeanceAgentRelay, markAgentReady } = await import('../../js/agent/index.js')
    const { registerCommand, runCommand } = await import('../../js/agent/dispatcher.js')
    const { buildSnapshot } = await import('../../js/agent/snapshot.js')

    const sessionId = 'test-session-123'
    const ctx = makeFakeCtx(sessionId)
    bootstrapAgent(ctx)

    const relay = createSeanceAgentRelay({
        appVersion: '0.1.0-test',
        uploadImage: async () => 'deadbeef',
    })
    relay.sessionCreated(sessionId)
    const socket = new relay.WebSocket('wss://seance.test/ws')
    socket.receive({
        type: 'welcome',
        session: sessionId,
        you: { user_id: 'owner-1' },
        owner: { user_id: 'owner-1' },
    })

    // Send a read-only local-only command (no watchEdits delay) and an unknown
    // command before startup finishes: both must wait for markAgentReady() and
    // attach a live remote snapshot.
    socket.receive({
        type: 'clicked-button',
        relay: 'nf-agent/1',
        kind: 'request',
        id: 'req-local-pre-ready',
        to: relay.tabId,
        connection_id: 'agent-conn-1',
        user_id: 'agent-1',
        body: { command: 'getSettings', args: {} },
    })
    socket.receive({
        type: 'clicked-button',
        relay: 'nf-agent/1',
        kind: 'request',
        id: 'req-unknown-pre-ready',
        to: relay.tabId,
        connection_id: 'agent-conn-1',
        user_id: 'agent-1',
        body: { command: 'noSuchCommand', args: {} },
    })

    // Before markAgentReady(), neither unavailable command should have replied with state: null.
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(socket.sent.some(f => f.id === 'req-local-pre-ready'), false, 'must wait for HD4Agent.ready before replying')
    assert.equal(socket.sent.some(f => f.id === 'req-unknown-pre-ready'), false, 'must wait for HD4Agent.ready before replying')

    markAgentReady()

    const expectedSnapshot = buildSnapshot(ctx, { remote: true })
    const localEnv = await waitForResponse(socket, 'req-local-pre-ready')
    assert.equal(localEnv.ok, false)
    assert.equal(localEnv.command, 'getSettings')
    assert.equal(localEnv.apiVersion, '1.0')
    assert.equal(localEnv.error.code, 'REMOTE_UNAVAILABLE')
    assert.deepEqual(localEnv.state, expectedSnapshot)
    // Verify remote privacy redaction on the failure snapshot.
    assert.equal(localEnv.state.channels[0].name, 'Camera')
    assert.equal(localEnv.state.channels[1].name, 'Image')
    assert.equal(localEnv.state.channels[3].chars, 0)
    assert.equal(localEnv.state.channels[3].running, false)

    const unknownEnv = await waitForResponse(socket, 'req-unknown-pre-ready')
    assert.equal(unknownEnv.ok, false)
    assert.equal(unknownEnv.command, 'noSuchCommand')
    assert.equal(unknownEnv.apiVersion, '1.0')
    assert.equal(unknownEnv.error.code, 'NOT_FOUND_COMMAND')
    assert.deepEqual(unknownEnv.state, expectedSnapshot)

    // Verify additional local-only commands also carry the full snapshot.
    for (const [idx, command] of ['setRecording', 'saveMemory', 'listDevices', 'captureStill'].entries()) {
        const id = `req-local-${idx}`
        socket.receive({
            type: 'clicked-button',
            relay: 'nf-agent/1',
            kind: 'request',
            id,
            to: relay.tabId,
            connection_id: 'agent-conn-1',
            user_id: 'agent-1',
            body: { command, args: {} },
        })
        const env = await waitForResponse(socket, id)
        assert.equal(env.ok, false, command)
        assert.equal(env.error.code, 'REMOTE_UNAVAILABLE', command)
        assert.deepEqual(env.state, expectedSnapshot, `${command} must include remote state snapshot`)
    }

    // Verify ordering: a read-only unavailable command queued behind an in-flight
    // async remote command runs after it and captures the mutated state snapshot.
    let releaseSlow
    const slowReady = new Promise(resolve => { releaseSlow = resolve })
    registerCommand(globalThis.window.HD4Agent, 'getState', async () => {
        await slowReady
        ctx.switcher.live = 3
        return { result: buildSnapshot(ctx, { remote: true }) }
    })
    socket.receive({
        type: 'clicked-button',
        relay: 'nf-agent/1',
        kind: 'request',
        id: 'req-slow-remote',
        to: relay.tabId,
        connection_id: 'agent-conn-1',
        user_id: 'agent-1',
        body: { command: 'getState', args: {} },
    })
    socket.receive({
        type: 'clicked-button',
        relay: 'nf-agent/1',
        kind: 'request',
        id: 'req-after-slow',
        to: relay.tabId,
        connection_id: 'agent-conn-1',
        user_id: 'agent-1',
        body: { command: 'getSettings', args: {} },
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(socket.sent.some(f => f.id === 'req-after-slow'), false, 'unavailable command must serialize behind in-flight command')
    releaseSlow()
    const slowEnv = await waitForResponse(socket, 'req-slow-remote')
    const afterEnv = await waitForResponse(socket, 'req-after-slow')
    assert.equal(slowEnv.ok, true)
    assert.equal(afterEnv.ok, false)
    assert.equal(afterEnv.error.code, 'REMOTE_UNAVAILABLE')
    assert.equal(afterEnv.state.program.live, 3)

    // Direct runCommand() for an unknown command also returns a state snapshot.
    const directUnknown = await runCommand('doesNotExist', {}, { remote: true })
    assert.equal(directUnknown.envelope.ok, false)
    assert.equal(directUnknown.envelope.error.code, 'NOT_FOUND_COMMAND')
    assert.equal(directUnknown.envelope.state.program.live, 3)
    assert.equal(directUnknown.envelope.state.channels[0].name, 'Camera')
})
