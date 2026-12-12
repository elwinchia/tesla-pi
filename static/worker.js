importScripts("renderer_webgl.js");

// Rendering. Drawing is limited to once per animation frame.
let renderer = null;
let pendingFrame = null;
let frameCount = 0;
let fps = 60;
let frameDuration = (1000 / fps) | 1;
// Set up a VideoDecoer.
// Latency probe (page opened with ?probe=1, see latency-core.js). The page
// sends each chunk's seq and receive time; this records when the decoder gave
// the frame back and when it was drawn, and posts them in batches so the page
// does not get a message per frame. Empty and untouched when not probing.
// `gaps`: frames the Pi stamped that never reached this worker (counted from
// the sequence numbers as they arrive). `superseded`: frames that arrived and
// decoded but were replaced before an animation frame drew them.
const probe = { byTs: new Map(), done: [], superseded: 0, gaps: 0, lastSeq: -1, lastPost: 0 };
const epochNow = () => performance.timeOrigin + performance.now();
function probeFlush(force) {
  const now = epochNow();
  if (!force && now - probe.lastPost < 1000) return;
  if (!probe.done.length && !probe.superseded && !probe.gaps) return;
  probe.lastPost = now;
  self.postMessage({ kind: "latFrames", frames: probe.done, superseded: probe.superseded, gaps: probe.gaps });
  probe.done = [];
  probe.superseded = 0;
  probe.gaps = 0;
}

  const decoder = new VideoDecoder({
    output(frame) {
      if (probe.byTs.size) {
        const p = probe.byTs.get(frame.timestamp);
        if (p) p.dec = epochNow();
      }
      // Schedule the frame to be rendered.
      renderFrame(frame);
    },
    error(e) {
      // setlog takes ONE argument, so `setlog("decode", e)` threw the error away
      // and posted the bare string "decode". A decoder that rejects the stream
      // outright therefore looked identical to silence, which is how a blank
      // CarPlay band with no diagnosis reached the car (2026-09-02).
      setlog({
        kind: "decodeError",
        name: (e && e.name) || "Error",
        message: String((e && e.message) || e),
      });
    }
  });

function renderFrame(frame) {
  if (!pendingFrame) {
    // Schedule rendering in the next animation frame.
    requestAnimationFrame(renderAnimationFrame);
  } else {
    // Close the current pending frame before replacing it.
    if (probe.byTs.size) {
      const p = probe.byTs.get(pendingFrame.timestamp);
      if (p) { probe.byTs.delete(pendingFrame.timestamp); probe.superseded++; }
    }
    pendingFrame.close();
  }
  // Set or replace the pending frame.
  pendingFrame = frame;
}

function setlog(message) {
  self.postMessage(message);
}

// Cleared whenever the page puts its loading card up (every /video connection
// included), NOT once per worker. The
// worker outlives every route change, so a one-shot latch here meant the page
// hid its loading card the first time CarPlay painted and never again: leaving
// for the launcher closes /video (applyRoute -> video.stop()), coming back
// reopens it, frames decode and paint — and the card stayed on top of a live
// picture until the page was reloaded. Reported in the car 2026-09-04.
let announcedFirstFrame = false;
function renderAnimationFrame() {
  const ts = pendingFrame.timestamp;
  // Read before draw(): it closes the frame, after which these read 0.
  const w = pendingFrame.displayWidth, h = pendingFrame.displayHeight;
  renderer.draw(pendingFrame);
  if (probe.byTs.size) {
    const p = probe.byTs.get(ts);
    if (p) {
      probe.byTs.delete(ts);
      p.paint = epochNow();
      probe.done.push(p);
      probeFlush(false);
    }
    // A frame the decoder never returned must not pin the map forever.
    if (probe.byTs.size > 240) probe.byTs.clear();
  }
  pendingFrame = null;
  // The page used to hide its "Connecting…" card as soon as BYTES arrived on
  // the socket, which is not the same thing as a picture. When the decoder
  // emitted nothing the card went away and left an unpainted canvas — light
  // grey in day mode, indistinguishable from a working blank screen. Tell the
  // page when a frame is actually on the canvas.
  if (!announcedFirstFrame) {
    announcedFirstFrame = true;
    setlog({ kind: "firstFrame", width: w, height: h });
  }
}

  // Startup.
function start({canvas, data, key, lat}) {
  if (renderer === null) {
    renderer = new WebGLRenderer("webgl2", canvas);
    const config = {
        codec: "avc1.64001f",
        hardwareAcceleration: "prefer-hardware",
        optimizeForLatency: true
    };
    decoder.configure(config);
    setlog("decoder configured");
  }
  let init = {
      // CarPlay sends no `key` flag (every chunk a keyframe); the RetroArch path
      // sets it per access unit so P-frames decode as deltas.
      type: key === false ? 'delta' : 'key',
      data: data,
      timestamp: frameCount*frameDuration
    }
  if (lat) {
    if (probe.lastSeq >= 0 && lat.seq > probe.lastSeq + 1) probe.gaps += lat.seq - probe.lastSeq - 1;
    probe.lastSeq = lat.seq;
    probe.byTs.set(init.timestamp, lat);
  }
  let chunk = new EncodedVideoChunk(init);
  decoder.decode(chunk);
  frameCount++;
}
// Listen for the start request.
self.addEventListener("message", message => {
  const m = message.data;
  if (m && m.type === 'setFps') {
    if (m.fps > 0) {
      fps = m.fps;
      frameDuration = (1000 / fps) | 1;
    }
    return;
  }
  // The page is about to wait on a picture again: a fresh /video connection, or
  // its loading card went back up over a socket that is still open (a thawed
  // tab, an unplugged phone). Re-arm the announcement so the next painted frame
  // lifts it.
  // Must be handled before the fallthrough below, which treats any other
  // message as an encoded chunk.
  if (m && m.type === 'expectFrame') {
    announcedFirstFrame = false;
    probe.lastSeq = -1;   // a new /video socket: the Pi's sequence moved on meanwhile
    return;
  }
  start(m);
}, {once: false});
